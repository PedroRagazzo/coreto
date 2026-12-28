// Cliente de voz em malha P2P: uma RTCPeerConnection por participante.
// Quem entra na sala envia a oferta para cada participante que já estava lá;
// depois disso qualquer lado pode renegociar (para mandar a tela, por exemplo),
// com o padrão "perfect negotiation" resolvendo ofertas simultâneas.
// Quem está falando é medido aqui mesmo, no áudio que chega (e no microfone):
// nada disso passa pelo servidor.
//
// Câmera e tela vão em fluxos "portadores" fixos durante a chamada; ao abrir
// cada conexão, os dois lados anunciam os ids deles (sinal `media`), e é assim
// que quem recebe sabe qual vídeo é a câmera e qual é a tela.

import { peerIceConfig } from '@shared/ice-config';
import { IceRecovery } from '@shared/ice-recovery';
import type { Id } from '@shared/models';
import type { ConnectionQuality } from '@shared/connection-quality';
import { RetryLoop } from '@shared/retry-loop';
import { withStereoOpus, withVoiceOpus } from '@shared/opus-sdp';
import { startBitrateKbps, withVideoStartBitrate } from '@shared/video-sdp';
import { playsDirectly } from '@shared/voice-level';
import type { Ack, IceServer, SignalPayload, VoiceJoinResult } from '@shared/protocol';
import { resolutionScale, viewerBitrate } from '@shared/stream-quality';
import { UploadGovernor } from '@shared/adaptive-upload';
import { activeVoicePrefs, DEFAULT_SETTINGS, DEFAULT_USER_VOLUME, type ActiveVoicePrefs } from '../settings';
import type { SfuSession } from '../sfu';
import type { AppSocket } from '../socket';
import { PreviewCapture } from '../stream-preview';
import { CAMERA_MAX_BITRATE, openCamera } from './camera';
import { micChanged, MicPipeline, openMicrophone } from './microphone';
import { preferScreenCodec, sendTrack, updateEncoding, type Peer } from './peer';
import { DirectVoice, RemoteVoice } from './playback';
import { QualityMonitor } from './quality';
import { RemoteScreens } from './remote-screens';
import { captureScreen, captureTitle, sfuPlan, sfuPublishOptions, sizingOptions, type ScreenShareOptions, type ScreenState } from './screen';
import { SoundBoard } from './soundboard';
import { receiverLevel, SpeakingDetector } from './speaking';
import { StreamStatsReader, type StreamStats } from './stream-stats';

/** De quanto em quanto tempo a transmissão de tela confere se a internet dá conta do tamanho da imagem (`adaptScreen`). */
const ADAPT_POLL_MS = 3000;
/** Quanto esperar a resposta do servidor aos pedidos da chamada, para a tela não ficar em "conectando" para sempre. */
const ACK_TIMEOUT_MS = 10_000;
/** Sinais guardados enquanto o servidor está fora do ar; passando disso, os mais novos são descartados. */
const MAX_HELD_SIGNALS = 300;

export interface VoiceEvents {
  /** Quem está falando agora (incluindo você), a cada mudança. */
  onSpeaking?: (speaking: Set<Id>) => void;
  /**
   * A qualidade da conexão com cada pessoa da chamada (e a sua, quando dá para saber), a cada mudança.
   * Vazio quando você sai da chamada.
   */
  onQuality?: (quality: Record<Id, ConnectionQuality>) => void;
  /** A tela de alguém começou a chegar (ou parou de existir, com `null`). */
  onRemoteScreen?: (userId: Id, stream: MediaStream | null) => void;
  /** A câmera de alguém começou a chegar (ou parou de existir, com `null`). */
  onRemoteCamera?: (userId: Id, stream: MediaStream | null) => void;
  /** Você parou de compartilhar pelo próprio navegador (botão "Parar de compartilhar"). */
  onScreenEnded?: () => void;
  /** Esta pessoa é um robô (o bot de música)? Com ele, a conexão pede áudio em estéreo e com mais qualidade. */
  isBot?: (userId: Id) => boolean;
}

/** Apertando para falar: quanto o microfone ainda fica aberto depois de soltar. */
const TALK_TAIL_MS = 200;

export class VoiceManager {
  private localStream: MediaStream | null = null;
  private mic: MicPipeline | null = null;
  /** Onde as vozes recebidas passam pelo volume de cada pessoa; existe só durante a chamada. */
  private playback: AudioContext | null = null;
  private prefs: ActiveVoicePrefs = activeVoicePrefs(DEFAULT_SETTINGS);
  private iceServers: IceServer[] = [];
  private fallbackIceServers: IceServer[] | undefined;
  private iceTransportPolicy: RTCIceTransportPolicy = 'all';
  private readonly peers = new Map<Id, Peer>();
  private deafened = false;
  private selfId: Id | null = null;
  private readonly detector: SpeakingDetector;
  /** Você está mutado (o microfone fechado)? Um som do quadro de som ainda toca assim: ele abre a saída só para ele. */
  private mutedState = false;
  /** Apertar para falar: ligado, o microfone só abre com `talking`. Para os outros, a pessoa não aparece mutada. */
  private pushToTalk = false;
  private talking = false;
  private talkTail: ReturnType<typeof setTimeout> | undefined;
  private readonly sounds = new SoundBoard({
    mic: () => this.mic,
    inCall: () => this.localStream !== null,
    deafened: () => this.deafened,
    changed: () => this.applyMic(),
  });
  private readonly quality = new QualityMonitor({
    selfId: () => this.selfId,
    peers: () => this.peers,
    isBot: (userId) => this.events.isBot?.(userId),
    onQuality: (quality) => this.events.onQuality?.(quality),
  });
  private screen: ScreenState | null = null;
  private adaptTimer: ReturnType<typeof setInterval> | null = null;
  private readonly remote = new RemoteScreens((userId, stream) => this.events.onRemoteScreen?.(userId, stream));
  private readonly statsReader = new StreamStatsReader();
  /** O servidor avisou, ao entrar, que há servidor de mídia para as transmissões. */
  private sfuAvailable = false;
  private sfuSession: SfuSession | null = null;
  private sfuConnecting: Promise<SfuSession | null> | null = null;
  /** Depois que o servidor de mídia cai de vez, tenta voltar a ele (um reinício leva segundos), com um token novo a cada vez. */
  private readonly sfuRecovery = new RetryLoop(
    () => this.recoverSfu(),
    () => this.sfuAvailable && !this.sfuSession && (this.screen !== null || this.watchedScreens.length > 0),
  );
  /** De quem você assiste a tela agora (segundo o servidor). */
  private watchedScreens: Id[] = [];
  private camera: MediaStream | null = null;
  /** Fluxos fixos onde câmera e tela viajam; os ids são anunciados a cada pessoa. */
  private cameraCarrier = new MediaStream();
  private screenCarrier = new MediaStream();
  /** Quem deve receber sua tela agora (quem está assistindo, segundo o servidor). */
  private screenViewers = new Set<Id>();
  /** Sinais são processados um por vez, na ordem de chegada (o candidato não pode passar à frente da oferta). */
  private signals: Promise<void> = Promise.resolve();
  /** A conexão com o servidor caiu, mas a chamada foi mantida à espera da volta (ver `hold`). */
  private held = false;
  /** O que as conexões diretas quiseram sinalizar enquanto o servidor estava fora do ar; sai quando a chamada é retomada. */
  private heldSignals: { to: Id; signal: SignalPayload }[] = [];

  constructor(
    private readonly socket: AppSocket,
    private readonly events: VoiceEvents = {},
  ) {
    this.detector = new SpeakingDetector(events.onSpeaking ?? (() => {}));
    socket.on('voice:signal', ({ from, signal }) => {
      this.signals = this.signals.then(() => this.handleSignal(from, signal));
    });
    socket.on('voice:peer-left', ({ userId }) => this.closePeer(userId));
  }

  async join(channelId: Id, startMuted: boolean, selfId: Id): Promise<void> {
    // Trocar de sala: o servidor ainda lista a pessoa na anterior, e se esta entrada falhar (microfone negado, sem
    // conexão) ela ficaria "fantasma" lá. Sair avisa o servidor; ele encerra a sessão antiga de qualquer jeito ao entrar.
    if (this.localStream) this.socket.emit('voice:leave');
    this.teardown();
    const raw = await openMicrophone(this.prefs);
    // Tudo que leva tempo fica antes de entrar na sala: depois do aviso ao servidor, quem
    // chega já pode ligar para nós, e sinais recebidos antes de estarmos prontos se perderiam.
    let mic: MicPipeline | null = null;
    let playback: AudioContext | null = null;
    let data: VoiceJoinResult;
    try {
      mic = await MicPipeline.create(this.prefs);
      mic.use(raw);
      playback = new AudioContext();
      void playback.resume();
      const res: Ack<VoiceJoinResult> = await this.socket
        .timeout(ACK_TIMEOUT_MS)
        .emitWithAck('voice:join', { channelId })
        .catch(() => {
          // Sem resposta a tempo o servidor pode ter colocado a pessoa na sala mesmo assim: avisa que ela saiu (senão ficaria um "fantasma").
          this.socket.emit('voice:leave');
          throw new Error('O servidor não respondeu. Tente entrar de novo.');
        });
      if (!res.ok) throw new Error(res.error);
      data = res.data;
    } catch (err) {
      // Qualquer falha antes de entrar solta o microfone (a luz dele não pode ficar acesa) e os contextos de áudio.
      raw.getTracks().forEach((track) => track.stop());
      mic?.close();
      void playback?.close();
      throw err;
    }
    this.mic = mic;
    mic.setMonitorDevice(this.prefs.outputDeviceId);
    this.playback = playback;
    const stream = mic.stream;
    this.localStream = stream;
    this.cameraCarrier = new MediaStream();
    this.screenCarrier = new MediaStream();
    this.iceServers = data.iceServers;
    this.fallbackIceServers = data.fallbackIceServers;
    this.iceTransportPolicy = data.iceTransportPolicy;
    this.sfuAvailable = data.sfu;
    this.selfId = selfId;
    this.setMuted(startMuted);
    // Microfone desativado manda silêncio, então você deixa de "falar" sozinho.
    this.detector.watch(selfId, stream);
    // Quem chega liga para quem já estava: adicionar o microfone dispara a primeira oferta.
    for (const peerId of data.peers) this.addLocalAudio(this.createPeer(peerId));
    this.quality.start();
    window.addEventListener('online', this.onOnline);
  }

  /**
   * O computador voltou a ter rede (Wi-Fi religado, cabo de volta): tenta de novo as conexões caídas, inclusive as que já
   * tinham desistido, e o servidor de mídia, se a chamada usa um e não está nele.
   */
  private readonly onOnline = (): void => {
    for (const peer of this.peers.values()) peer.recovery.revive();
    if (this.sfuAvailable && !this.sfuSession) {
      this.sfuRecovery.reset();
      this.sfuRecovery.start();
    }
  };

  leave(): void {
    if (!this.localStream) return;
    this.socket.emit('voice:leave');
    this.teardown();
  }

  /**
   * A conexão com o servidor caiu (rede). Mantém a chamada como está: o áudio e a tela seguem pelas conexões diretas, que não
   * dependem do servidor, e a sinalização espera a volta. Devolve `false` se não havia chamada a manter.
   */
  hold(): boolean {
    if (!this.localStream) return false;
    this.held = true;
    return true;
  }

  /**
   * A conexão com o servidor voltou: pede de volta a chamada que ele guardou. Com `false` ela já acabou lá, e quem chama
   * deve encerrar tudo aqui (`teardown`) e entrar de novo.
   */
  async resume(channelId: Id): Promise<boolean> {
    if (!this.held || !this.localStream) return false;
    const res: Ack<VoiceJoinResult> | null = await this.socket
      .timeout(ACK_TIMEOUT_MS)
      .emitWithAck('voice:resume', { channelId })
      .catch(() => null);
    // Saiu da chamada (ou o servidor recusou) enquanto esperava.
    if (!this.held || !this.localStream || !res?.ok) return false;
    const { peers, iceServers, iceTransportPolicy, sfu } = res.data;
    this.iceServers = iceServers;
    this.fallbackIceServers = res.data.fallbackIceServers;
    this.iceTransportPolicy = iceTransportPolicy;
    this.sfuAvailable = sfu;
    // Quem saiu da chamada nesse meio-tempo: os avisos de saída se perderam.
    for (const peerId of [...this.peers.keys()]) if (!peers.includes(peerId)) this.closePeer(peerId);
    this.held = false;
    const queued = this.heldSignals.splice(0);
    for (const { to, signal } of queued) if (this.peers.has(to)) this.signal(to, signal);
    // Quem chegou nesse meio-tempo liga para nós (o servidor entrega os sinais guardados); as conexões que não se
    // recuperaram sozinhas refazem o caminho agora.
    for (const peer of this.peers.values()) if (peer.pc.connectionState !== 'connected' && !peer.recovery.revive()) peer.pc.restartIce();
    return true;
  }

  /** Encerra tudo localmente sem avisar o servidor (ele já encerrou ou caiu). */
  teardown(): void {
    window.removeEventListener('online', this.onOnline);
    this.stopScreen();
    this.stopCamera();
    for (const peerId of [...this.peers.keys()]) this.closePeer(peerId);
    this.closeSfu();
    this.remote.clear();
    this.sfuAvailable = false;
    this.watchedScreens = [];
    if (this.selfId) this.detector.unwatch(this.selfId);
    this.detector.stop();
    this.quality.stop();
    this.stopSounds();
    this.mic?.close();
    this.sounds.reset();
    this.mic = null;
    void this.playback?.close();
    this.playback = null;
    this.localStream = null;
    this.selfId = null;
    this.held = false;
    this.heldSignals = [];
  }

  /**
   * Aplica as configurações de voz e vídeo. No meio da chamada: troca o
   * microfone e o ganho, a saída e o volume das vozes, e a câmera ligada.
   * Devolve a câmera nova, se ela foi trocada.
   */
  async applyPrefs(next: ActiveVoicePrefs): Promise<{ camera: MediaStream | null }> {
    const prev = this.prefs;
    this.prefs = next;
    // Antes do microfone, que pode demorar ou falhar: o modo leve mudou, ou o volume de alguém cruzou os 100%.
    for (const [peerId, peer] of this.peers) {
      if (peer.voice && (next.light !== prev.light || this.playsDirect(peerId) !== peer.voice instanceof DirectVoice)) this.playVoice(peerId, peer);
    }
    if (this.mic) {
      if (next.inputVolume !== prev.inputVolume) this.applyMic();
      if (next.aiNoiseSuppression !== prev.aiNoiseSuppression) await this.mic.setAiNoiseSuppression(next.aiNoiseSuppression);
      if (next.autoSensitivity !== prev.autoSensitivity || next.inputSensitivity !== prev.inputSensitivity) {
        this.mic.setSensitivity(next);
      }
      if (micChanged(prev, next)) {
        // Se a chamada acabou enquanto o microfone novo abria, ele não tem onde entrar: solta as faixas.
        const mic = this.mic;
        const swap = (raw: MediaStream) => {
          if (this.mic === mic) mic.use(raw);
          else raw.getTracks().forEach((track) => track.stop());
        };
        // No mesmo aparelho, o antigo é solto antes: com ele aberto, o navegador ignora o processamento novo
        // (supressão de ruído) e repete o de antes.
        const same = next.inputDeviceId === prev.inputDeviceId;
        if (same) mic.release();
        try {
          swap(await openMicrophone(next));
        } catch (err) {
          // Não abriu: volta ao que funcionava, para a pessoa não ficar muda na chamada.
          if (same && this.mic === mic) swap(await openMicrophone(prev));
          throw err;
        }
      }
    }
    if (next.outputDeviceId !== prev.outputDeviceId) this.mic?.setMonitorDevice(next.outputDeviceId);
    if (next.outputDeviceId !== prev.outputDeviceId || next.outputVolume !== prev.outputVolume) {
      for (const peer of this.peers.values()) peer.voice?.setOutput(next);
    }
    if (next.lightStreams !== prev.lightStreams) this.sfuSession?.setLight(next.lightStreams);
    if (next.userVolumes !== prev.userVolumes) {
      for (const [peerId, peer] of this.peers) peer.voice?.setUserVolume(next.userVolumes[peerId] ?? DEFAULT_USER_VOLUME);
    }
    if (this.camera && next.cameraDeviceId !== prev.cameraDeviceId) {
      const old = this.camera;
      const fresh = await openCamera(next.cameraDeviceId);
      if (this.camera !== old) {
        // A câmera foi desligada enquanto a nova abria: não a deixe ligada fora da chamada.
        fresh.getTracks().forEach((track) => track.stop());
        return { camera: null };
      }
      this.camera = fresh;
      this.applyCamera();
      old.getTracks().forEach((track) => track.stop());
      return { camera: this.camera };
    }
    return { camera: null };
  }

  /** O microfone está fechado agora? (O estado da tela só acompanha depois de desenhar.) */
  get muted(): boolean {
    return this.mutedState;
  }

  setMuted(muted: boolean): void {
    this.mutedState = muted;
    this.applyMic();
  }

  /** Liga ou desliga o modo "apertar para falar". */
  setPushToTalk(enabled: boolean): void {
    if (this.pushToTalk === enabled) return;
    this.pushToTalk = enabled;
    this.applyMic();
  }

  /** A tecla de falar foi apertada ou solta. Ao soltar, o microfone fecha um instante depois, para não comer o fim da frase. */
  setTalking(talking: boolean): void {
    clearTimeout(this.talkTail);
    if (talking === this.talking) return;
    const apply = () => {
      this.talking = talking;
      this.applyMic();
    };
    if (talking) apply();
    else this.talkTail = setTimeout(apply, TALK_TAIL_MS);
  }

  /**
   * Abre ou fecha o microfone: mutado, ele fica fechado, a não ser enquanto toca um som do quadro de som (a saída abre
   * só para o som, e o microfone em si fica sem volume, então ninguém ouve você).
   */
  private applyMic(): void {
    const closed = this.mutedState || (this.pushToTalk && !this.talking);
    const open = !closed || this.sounds.playing > 0;
    this.localStream?.getAudioTracks().forEach((track) => {
      track.enabled = open;
    });
    // Apertando para falar, abre depressa: a primeira sílaba não pode sair baixa.
    this.mic?.setVolume(closed ? 0 : this.prefs.inputVolume, this.pushToTalk ? 0.01 : undefined);
  }

  /** Toca um som do quadro de som para a chamada toda (ver `SoundBoard.play`). */
  playSound(id: Id, load: () => Promise<ArrayBuffer>, volume: number, maxSeconds?: number): Promise<void> {
    return this.sounds.play(id, load, volume, maxSeconds);
  }

  /**
   * Espera as conexões com quem está na sala abrirem (no máximo `maxMs`: alguém pode estar com a rede ruim). Resolve `false` se a
   * chamada acabou ou mudou nesse meio-tempo.
   */
  async peersReady(maxMs: number): Promise<boolean> {
    const { mic } = this;
    const deadline = Date.now() + maxMs;
    while (this.mic === mic && Date.now() < deadline && [...this.peers.values()].some((peer) => peer.pc.connectionState !== 'connected')) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return mic !== null && this.mic === mic;
  }

  /** Corta os sons do quadro de som que estão tocando. */
  stopSounds(): void {
    this.sounds.stop();
  }

  setDeafened(deafened: boolean): void {
    this.deafened = deafened;
    for (const peer of this.peers.values()) if (peer.voice) peer.voice.output.muted = deafened;
  }

  // ── Compartilhamento de tela ───────────────────────────────────────────────

  /**
   * Abre o seletor de tela do navegador. Chame direto do clique (o navegador
   * exige um gesto). Ninguém recebe nada até `setScreenViewers` dizer quem assiste.
   */
  async startScreen(options: ScreenShareOptions): Promise<{ stream: MediaStream; audioFailed: boolean; title: string }> {
    if (!this.localStream) throw new Error('Entre em um canal de voz para compartilhar a tela.');
    const { stream, feed, audioFailed } = await captureScreen(options);
    this.stopScreen();
    const [video] = stream.getVideoTracks();
    this.prepareScreenVideo(video, stream, options);
    const preview = new PreviewCapture(stream, (image) => this.socket.emit('stream:preview', { image }));
    const screen = {
      stream,
      options,
      feed,
      preview,
      transport: this.sfuAvailable ? ('pending' as const) : ('p2p' as const),
      adapt: new UploadGovernor(options.uploadMbps),
    };
    this.screen = screen;
    this.adaptTimer ??= setInterval(() => void this.adaptScreen(), ADAPT_POLL_MS);
    this.applyScreenViewers();
    if (this.sfuAvailable) void this.publishViaSfu(screen);
    return { stream, audioFailed, title: await captureTitle(video) };
  }

  /** Dica de prioridade para o codificador e o aviso de que o usuário parou pelo botão do próprio navegador. */
  private prepareScreenVideo(video: MediaStreamTrack, stream: MediaStream, options: ScreenShareOptions): void {
    // Dica para o codificador: "text" mantém a resolução e cai nos quadros; "motion" faz o contrário.
    video.contentHint = options.priority === 'sharp' ? 'text' : 'motion';
    video.addEventListener('ended', () => {
      if (this.screen?.stream === stream) this.events.onScreenEnded?.();
    });
  }

  /**
   * Troca a janela ou a tela que está sendo transmitida sem parar a transmissão: abre o seletor, e a nova imagem
   * entra no lugar da antiga. Quem assiste não renegocia nada, a imagem só muda. Se o seletor for cancelado, nada
   * muda (a promessa rejeita, como em `startScreen`). Chame direto do clique.
   */
  async switchScreen(): Promise<{ stream: MediaStream; audioFailed: boolean; title: string }> {
    const screen = this.screen;
    if (!screen) throw new Error('Não há transmissão no ar.');
    const captured = await captureScreen(screen.options);
    if (this.screen !== screen) {
      // A transmissão acabou enquanto o seletor estava aberto.
      captured.stream.getTracks().forEach((track) => track.stop());
      captured.feed?.close();
      throw new Error('A transmissão terminou.');
    }
    const previous = { stream: screen.stream, feed: screen.feed, preview: screen.preview };
    const { stream } = captured;
    const [video] = stream.getVideoTracks();
    const [audio] = stream.getAudioTracks();
    this.prepareScreenVideo(video, stream, screen.options);
    screen.stream = stream;
    screen.feed = captured.feed;
    screen.preview = new PreviewCapture(stream, (image) => this.socket.emit('stream:preview', { image }));
    // Malha P2P: troca a faixa de cada espectador (sem renegociar). Servidor de mídia: troca a faixa publicada.
    this.applyScreenViewers();
    if (screen.transport === 'sfu' && this.sfuSession) {
      await this.sfuSession
        .replaceScreen(video, audio ?? null, sfuPublishOptions(screen, video))
        .catch((err: unknown) => console.warn('[voz] trocar a tela no servidor de mídia', err));
    }
    previous.stream.getTracks().forEach((track) => track.stop());
    previous.feed?.close();
    previous.preview.stop();
    return { stream, audioFailed: captured.audioFailed, title: await captureTitle(video) };
  }

  /**
   * Tenta mandar a tela pelo servidor de mídia. Se ele não responde, a tela segue pela malha P2P,
   * como sem servidor de mídia nenhum: ninguém fica sem imagem.
   */
  private async publishViaSfu(screen: ScreenState): Promise<void> {
    const stillMine = () => this.screen === screen;
    try {
      const session = await this.connectSfu();
      const [video] = screen.stream.getVideoTracks();
      const [audio] = screen.stream.getAudioTracks();
      if (!session || !video || !stillMine()) throw new Error(session ? 'a transmissão acabou' : 'sem conexão com o servidor de mídia');
      await session.publishScreen(video, audio ?? null, sfuPublishOptions(screen, video));
      if (!stillMine()) {
        void session.unpublishScreen();
        return;
      }
      // A janela foi trocada enquanto publicava: a faixa publicada já parou, então publica a nova.
      const [current] = screen.stream.getVideoTracks();
      if (current && current !== video) {
        await session.replaceScreen(current, screen.stream.getAudioTracks()[0] ?? null, sfuPublishOptions(screen, current));
      }
      screen.transport = 'sfu';
    } catch (err) {
      if (!stillMine()) return;
      console.warn('[voz] servidor de mídia indisponível; a tela vai pela malha P2P', err);
      screen.transport = 'p2p';
      this.sfuRecovery.start();
    }
    this.applyScreenViewers();
  }

  /** Entra (uma vez por chamada) na sala do servidor de mídia; `null` se ele não responde. */
  private connectSfu(): Promise<SfuSession | null> {
    if (this.sfuSession) return Promise.resolve(this.sfuSession);
    this.sfuConnecting ??= (async () => {
      try {
        const res = await this.socket.timeout(ACK_TIMEOUT_MS).emitWithAck('sfu:token');
        if (!res.ok) throw new Error(res.error);
        const { SfuSession } = await import('../sfu');
        const session = await SfuSession.connect(res.data, {
          rtcConfig: { iceServers: this.iceServers, iceTransportPolicy: this.iceTransportPolicy },
          onScreen: (userId, stream) => this.remote.set('sfu', userId, stream),
          onClosed: () => this.sfuClosed(session),
          onReconnecting: () => this.sfuInterrupted(session, true),
          onReconnected: () => this.sfuInterrupted(session, false),
        });
        if (!this.sfuAvailable) {
          session.close(); // saiu da chamada enquanto conectava
          return null;
        }
        this.sfuSession = session;
        this.sfuRecovery.reset();
        session.setLight(this.prefs.lightStreams);
        session.watch(this.watchedScreens);
        return session;
      } catch (err) {
        console.warn('[voz] não foi possível entrar no servidor de mídia', err);
        return null;
      } finally {
        this.sfuConnecting = null;
      }
    })();
    return this.sfuConnecting;
  }

  /** A conexão com o servidor de mídia caiu de vez: a tela, se estava lá, volta para a malha P2P. */
  private sfuClosed(session: SfuSession): void {
    if (this.sfuSession !== session) return;
    this.sfuSession = null;
    if (this.screen?.transport === 'sfu' || this.screen?.sfuInterrupted) {
      this.screen.transport = 'p2p';
      this.screen.sfuInterrupted = false;
      this.applyScreenViewers();
    }
    // A sessão acabou: o que ela mostrava já saiu (`dropAll`), e o aviso de "interrompido" não vale para a próxima.
    if (this.remote.sfuInterrupted) this.remote.setSfuInterrupted(false);
    this.sfuRecovery.reset();
    this.sfuRecovery.start();
  }

  /** Uma tentativa de voltar ao servidor de mídia: entra de novo (token novo) e, se há tela sua na malha, a republica. */
  private async recoverSfu(): Promise<boolean> {
    const session = await this.connectSfu();
    if (!session) return false;
    const screen = this.screen;
    if (screen && screen.transport === 'p2p') await this.publishViaSfu(screen);
    return true;
  }

  /**
   * O servidor de mídia ficou fora do ar por um instante (e o LiveKit tenta voltar): enquanto isso a tela
   * segue pela malha P2P para ninguém ficar com a imagem congelada, e volta para o servidor quando ele volta.
   */
  private sfuInterrupted(session: SfuSession, interrupted: boolean): void {
    if (this.sfuSession !== session) return;
    this.remote.setSfuInterrupted(interrupted);
    const screen = this.screen;
    if (!screen) return;
    if (interrupted && screen.transport === 'sfu') {
      screen.transport = 'p2p';
      screen.sfuInterrupted = true;
      this.applyScreenViewers();
    } else if (!interrupted && screen.sfuInterrupted) {
      screen.transport = 'sfu';
      screen.sfuInterrupted = false;
      this.applyScreenViewers();
    }
  }

  private closeSfu(): void {
    const session = this.sfuSession;
    this.sfuSession = null;
    this.sfuConnecting = null;
    this.sfuRecovery.reset();
    session?.close();
  }

  /** Avisa de quem você assiste a tela (lista vazia = ninguém); é daí que vem a imagem do servidor de mídia. */
  setWatching(userIds: Id[]): void {
    this.watchedScreens = userIds;
    if (!this.sfuAvailable) return;
    if (this.sfuSession) this.sfuSession.watch(userIds);
    else if (userIds.length > 0) void this.connectSfu();
  }

  stopScreen(): void {
    if (!this.screen) return;
    this.screen.stream.getTracks().forEach((track) => track.stop());
    this.screen.feed?.close();
    this.screen.preview.stop();
    this.screen = null;
    if (this.adaptTimer) clearInterval(this.adaptTimer);
    this.adaptTimer = null;
    void this.sfuSession?.unpublishScreen();
    this.applyScreenViewers();
  }

  /** Atualiza quem recebe sua tela; chame sempre que a lista da sala mudar. */
  setScreenViewers(viewers: Iterable<Id>): void {
    this.screenViewers = new Set(viewers);
    this.applyScreenViewers();
  }

  /**
   * Manda a tela para quem assiste e nada para os outros. O transceptor de cada
   * pessoa é criado uma vez (uma renegociação) e depois só troca de faixa, sem
   * renegociar: parar e voltar a assistir é instantâneo.
   */
  private applyScreenViewers(): void {
    const video = this.screen?.stream.getVideoTracks()[0] ?? null;
    const audio = this.screen?.stream.getAudioTracks()[0] ?? null;
    const options = this.screen?.options;
    // As contas partem do upload que a internet de verdade comporta agora (o escolhido, ou menos se ela não dá conta).
    const sizing = this.screen ? sizingOptions(this.screen) : null;
    // Pelo servidor de mídia (ou a caminho dele), a malha P2P não manda a tela a ninguém.
    const direct = (this.screen?.transport ?? 'p2p') === 'p2p';
    const p2pViewers = direct ? this.screenViewers : new Set<Id>();
    const viewers = [...this.peers.keys()].filter((id) => p2pViewers.has(id)).length;
    // Na malha o upload se divide entre os espectadores; no servidor de mídia sai uma cópia só (com suas camadas extras).
    const plan = sizing && !direct ? sfuPlan(sizing, video ?? undefined, this.screen?.publishedPlan) : null;
    const bitrate = sizing ? (plan ? plan.bitrate : viewerBitrate(sizing, viewers, 'p2p')) : 0;
    const encodings: RTCRtpEncodingParameters[] =
      options && video
        ? [
            {
              maxBitrate: bitrate,
              maxFramerate: options.frameRate,
              scaleResolutionDownBy: plan ? plan.scale : resolutionScale(video.getSettings().height ?? 0, bitrate, options.frameRate, options.priority),
            },
          ]
        : [];
    for (const [peerId, peer] of this.peers) {
      const watching = this.screen !== null && p2pViewers.has(peerId);
      sendTrack(peer, 'screenVideo', watching ? video : null, this.screenCarrier, encodings);
      if (watching && options) preferScreenCodec(peer, options.codec);
      sendTrack(peer, 'screenAudio', watching ? audio : null, this.screenCarrier, []);
    }
    const sender = this.screen?.transport === 'sfu' ? this.sfuSession?.videoSender : null;
    if (sender && encodings.length && options) {
      // Com camadas extras (simulcast) a de cima é a última: as de baixo o LiveKit já deixou como devem ser.
      void updateEncoding(sender, encodings[0], options.priority === 'sharp' ? 'maintain-resolution' : 'maintain-framerate', 'top');
    }
  }

  /**
   * Resolução adaptável: de tempos em tempos olha como a tela está saindo e, se a internet de quem transmite não dá conta do que a
   * conta do upload escolhido pede, encolhe a imagem em vez de deixá-la cheia de blocos (e volta aos poucos quando melhora).
   * Ao mudar de caminho (malha ↔ servidor de mídia) a leitura recomeça: a estimativa de rede é outra.
   */
  private async adaptScreen(): Promise<void> {
    const screen = this.screen;
    if (!screen || screen.transport === 'pending') return;
    if (screen.adaptRoute !== screen.transport) {
      screen.adaptRoute = screen.transport;
      screen.adapt.restart();
      return;
    }
    const stats = await this.sendingStats(true).catch(() => null);
    if (!stats || this.screen !== screen) return;
    const changed = screen.adapt.observe({
      sending: stats.viewers > 0,
      limitedByBandwidth: stats.limit === 'bandwidth',
      limitedByCpu: stats.limit === 'cpu',
      lossPercent: stats.lossPercent,
      availableKbps: stats.availableKbps,
    });
    if (changed) this.applyScreenViewers();
  }

  // ── Estatísticas da transmissão ────────────────────────────────────────────

  /** A tela de `userId` que você assiste tem uma versão leve? Só pelo servidor de mídia; na malha há uma imagem só. */
  hasLightStream(userId: Id): boolean {
    return !this.remote.sfuInterrupted && (this.sfuSession?.hasLightVersion(userId) ?? false);
  }

  /**
   * Como a transmissão de `userId` está indo, lida das estatísticas do WebRTC: a sua (o que sai,
   * somado entre os espectadores) ou a de quem você assiste (o que chega). `null` se não há nada.
   * Os valores por segundo vêm da diferença para a leitura anterior, então chame a cada segundo.
   */
  async screenStats(userId: Id): Promise<StreamStats | null> {
    if (userId === this.selfId) return this.sendingStats();
    // Pelo servidor de mídia a imagem não vem da conexão com a pessoa, mas da conexão com o servidor.
    const sfuReceiver = this.remote.sfuInterrupted ? null : (this.sfuSession?.receiverFor(userId) ?? null);
    return this.statsReader.receiving(userId, sfuReceiver, this.peers.get(userId));
  }

  /** Como a sua tela está saindo; com `quiet`, sem mexer nas taxas do painel (ver `StreamStatsReader.sending`). */
  private async sendingStats(quiet = false): Promise<StreamStats | null> {
    if (!this.screen) return null;
    const via = this.screen.transport === 'sfu' ? 'sfu' : 'p2p';
    const senders: { key: string; sender: RTCRtpSender }[] = [];
    if (via === 'sfu') {
      const sender = this.sfuSession?.videoSender;
      if (sender) senders.push({ key: 'out:sfu', sender });
    } else {
      for (const [peerId, peer] of this.peers) {
        const sender = peer.screenVideo?.sender;
        if (sender?.track && this.screenViewers.has(peerId)) senders.push({ key: `out:${peerId}`, sender });
      }
    }
    const sfuViewers = () => [...this.screenViewers].filter((id) => id !== this.selfId).length;
    return this.statsReader.sending({ via, senders, screen: () => this.screen, sfuViewers }, quiet);
  }

  // ── Câmera ─────────────────────────────────────────────────────────────────

  /** Liga a câmera e manda o vídeo para todos da chamada. */
  async startCamera(): Promise<MediaStream> {
    if (!this.localStream) throw new Error('Entre em um canal de voz para ligar a câmera.');
    const stream = await openCamera(this.prefs.cameraDeviceId);
    this.stopCamera();
    this.camera = stream;
    this.applyCamera();
    return stream;
  }

  stopCamera(): void {
    if (!this.camera) return;
    this.camera.getTracks().forEach((track) => track.stop());
    this.camera = null;
    this.applyCamera();
  }

  private applyCamera(): void {
    const track = this.camera?.getVideoTracks()[0] ?? null;
    for (const peer of this.peers.values()) {
      sendTrack(peer, 'cameraVideo', track, this.cameraCarrier, [{ maxBitrate: CAMERA_MAX_BITRATE }]);
    }
  }

  // ── Conexões ───────────────────────────────────────────────────────────────

  private peerConfig(failures = 0): RTCConfiguration {
    return peerIceConfig({
      servers: this.iceServers,
      fallback: this.fallbackIceServers,
      policy: this.iceTransportPolicy,
      relayOnly: this.prefs.relayOnly,
      failures,
    });
  }

  /** Refaz o caminho até alguém, com os servidores que valem agora (a reserva, se a principal já falhou). */
  private restartPeer(pc: RTCPeerConnection, failures = 0): void {
    try {
      pc.setConfiguration(this.peerConfig(failures));
    } catch (err) {
      console.warn('[voz] setConfiguration', err);
    }
    pc.restartIce();
  }

  private createPeer(peerId: Id): Peer {
    const pc = new RTCPeerConnection(this.peerConfig());
    const peer: Peer = {
      pc,
      recovery: new IceRecovery((failures) => this.restartPeer(pc, failures)),
      // Regra fixa e igual dos dois lados: o menor id cede numa colisão.
      polite: (this.selfId ?? '') < peerId,
      makingOffer: false,
      ignoreOffer: false,
      voice: null,
      voiceSource: null,
      sending: false,
      remoteMedia: null,
      remoteVideo: new Map(),
      screenVideo: null,
      screenAudio: null,
      cameraVideo: null,
      screenCodec: null,
    };
    this.peers.set(peerId, peer);
    if (this.fallbackIceServers) peer.recovery.watch();
    // Antes de qualquer oferta: o outro lado precisa saber qual vídeo é qual.
    this.signal(peerId, { kind: 'media', camera: this.cameraCarrier.id, screen: this.screenCarrier.id });

    pc.onnegotiationneeded = async () => {
      try {
        peer.makingOffer = true;
        await this.describeLocally(peerId, pc);
        this.sendDescription(peerId, pc);
      } catch (err) {
        console.warn('[voz] falha ao negociar com', peerId, err);
      } finally {
        peer.makingOffer = false;
      }
    };
    pc.onicecandidate = ({ candidate }) => {
      if (candidate) this.signal(peerId, { kind: 'candidate', candidate: candidate.toJSON() });
    };
    pc.ontrack = ({ track, receiver, streams: [remote] }) => {
      if (!remote) return;
      if (track.kind === 'video') {
        peer.remoteVideo.set(remote.id, remote);
        this.announceVideo(peerId, peer);
        return;
      }
      // Áudio que não é da tela é o microfone (o som da tela toca pelo <video> de quem assiste).
      if (remote.id !== peer.remoteMedia?.screen && this.playback) {
        peer.voiceSource = { stream: remote, receiver };
        this.playVoice(peerId, peer);
      }
    };
    // Troca de Wi-Fi para 4G e quedas curtas: reinicia o ICE sem esperar a conexão desistir sozinha.
    pc.onconnectionstatechange = () => peer.recovery.update(pc.connectionState);
    return peer;
  }

  /** Toca a voz de alguém: direto no modo leve, pelo Web Audio no normal ou quando o volume passa de 100%. */
  private playVoice(peerId: Id, peer: Peer): void {
    const { playback } = this;
    if (!playback || !peer.voiceSource) return;
    const { stream, receiver } = peer.voiceSource;
    const user = this.prefs.userVolumes[peerId] ?? DEFAULT_USER_VOLUME;
    peer.voice?.close();
    const voice = this.playsDirect(peerId) ? new DirectVoice(stream, user, this.prefs) : new RemoteVoice(playback, stream, user, this.prefs);
    voice.output.muted = this.deafened;
    voice.setOutput(this.prefs);
    peer.voice = voice;
    // O bot de música não escreve o volume nos pacotes dele: esse é sempre medido no som.
    this.detector.watch(peerId, this.prefs.light && !this.events.isBot?.(peerId) ? receiverLevel(receiver) : stream);
    // Sem ninguém passando pelo Web Audio, ele nem precisa rodar.
    const idle = [...this.peers.values()].every((p) => !(p.voice instanceof RemoteVoice));
    void (idle ? playback.suspend() : playback.resume()).catch(() => {});
    voice.output.play().catch(() => {
      // O navegador pode bloquear autoplay; o clique em "entrar" normalmente libera.
    });
  }

  private playsDirect(peerId: Id): boolean {
    return playsDirectly(this.prefs.light, this.prefs.userVolumes[peerId] ?? DEFAULT_USER_VOLUME, this.prefs.outputVolume);
  }

  /** Avisa os vídeos recebidos cuja origem (câmera ou tela) já é conhecida. */
  private announceVideo(peerId: Id, peer: Peer): void {
    const media = peer.remoteMedia;
    if (!media) return;
    for (const [id, stream] of peer.remoteVideo) {
      if (id === media.camera) this.events.onRemoteCamera?.(peerId, stream);
      else if (id === media.screen) this.remote.set('p2p', peerId, stream);
    }
  }

  /**
   * O mesmo que `pc.setLocalDescription()` (oferta ou resposta, conforme o estado). Com o bot de música, o SDP
   * pede Opus em estéreo e a 128 kbps: sem isso o navegador decodifica a música em mono. Com as pessoas, também em
   * estéreo (os sons do quadro de som vão junto com o microfone), a 64 kbps em vez dos 32 kbps do padrão.
   */
  private async describeLocally(peerId: Id, pc: RTCPeerConnection): Promise<void> {
    const description = pc.signalingState === 'have-remote-offer' ? await pc.createAnswer() : await pc.createOffer();
    const sdp = description.sdp ?? '';
    const tuned = this.events.isBot?.(peerId) ? withStereoOpus(sdp) : withVoiceOpus(sdp);
    await pc.setLocalDescription({ type: description.type, sdp: this.withVideoStart(tuned) });
  }

  /**
   * Enquanto você transmite a tela pela malha P2P, o vídeo começa a estimar a banda mais alto (`x-google-start-bitrate`).
   * Sem isso o WebRTC parte de ~300 kbps e a imagem leva uns 18 s para chegar no tamanho cheio, borrada até lá. Se a rede
   * não aguenta, a estimativa cai sozinha. Fora dessa situação o SDP segue como está.
   */
  private withVideoStart(sdp: string): string {
    const screen = this.screen;
    if (!screen || screen.transport !== 'p2p') return sdp;
    const viewers = Math.max(1, [...this.peers.keys()].filter((id) => this.screenViewers.has(id)).length);
    return withVideoStartBitrate(sdp, startBitrateKbps(viewerBitrate(sizingOptions(screen), viewers, 'p2p')));
  }

  private addLocalAudio(peer: Peer): void {
    const stream = this.localStream;
    stream?.getAudioTracks().forEach((track) => peer.pc.addTrack(track, stream));
    peer.sending = true;
  }

  private async handleSignal(from: Id, signal: SignalPayload): Promise<void> {
    if (!this.localStream) return;
    const peer = this.peers.get(from) ?? this.createPeer(from);
    const { pc } = peer;
    try {
      if (signal.kind === 'media') {
        peer.remoteMedia = { camera: signal.camera, screen: signal.screen };
        this.announceVideo(from, peer);
      } else if (signal.kind === 'description') {
        const { description } = signal;
        const collision = description.type === 'offer' && (peer.makingOffer || pc.signalingState !== 'stable');
        peer.ignoreOffer = !peer.polite && collision;
        if (peer.ignoreOffer) return;
        // Quem transmite lê a banda inicial do vídeo da descrição que RECEBE (a de quem assiste), então ela também leva o valor.
        await pc.setRemoteDescription({ type: description.type, sdp: this.withVideoStart(description.sdp ?? '') }); // em colisão, desfaz a oferta local sozinho
        if (description.type === 'offer') {
          // Quem recebe a primeira oferta só adiciona o microfone agora, reaproveitando o
          // transceptor que a oferta criou (antes disso, criaria outro e renegociaria à toa).
          const first = !peer.sending;
          if (first) this.addLocalAudio(peer);
          await this.describeLocally(from, pc);
          this.sendDescription(from, pc);
          if (first) {
            this.applyScreenViewers();
            this.applyCamera();
          }
        }
      } else {
        try {
          await pc.addIceCandidate(signal.candidate);
        } catch (err) {
          if (!peer.ignoreOffer) throw err;
        }
      }
    } catch (err) {
      console.warn('[voz] falha ao processar sinalização de', from, err);
    }
  }

  private sendDescription(peerId: Id, pc: RTCPeerConnection): void {
    const description = pc.localDescription;
    if (description?.type !== 'offer' && description?.type !== 'answer') return;
    this.signal(peerId, { kind: 'description', description: { type: description.type, sdp: description.sdp } });
  }

  private signal(to: Id, signal: SignalPayload): void {
    // Sem o servidor, a sinalização espera (ele descartaria o que chegasse antes de a chamada ser retomada).
    if (this.held) {
      if (this.heldSignals.length < MAX_HELD_SIGNALS) this.heldSignals.push({ to, signal });
      return;
    }
    this.socket.emit('voice:signal', { to, signal });
  }

  private closePeer(peerId: Id): void {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    peer.recovery.stop();
    peer.pc.close();
    peer.voice?.close();
    this.detector.unwatch(peerId);
    this.peers.delete(peerId);
    this.quality.forget(peerId);
    this.remote.set('p2p', peerId, null);
    this.events.onRemoteCamera?.(peerId, null);
  }
}
