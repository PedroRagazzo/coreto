// Transmissão de tela pelo servidor de mídia (LiveKit): quem transmite envia uma cópia só do vídeo e
// o servidor a reparte, em vez de uma cópia por espectador como na malha P2P (voice/).
//
// Só a tela passa por aqui. A voz e a câmera continuam P2P. A sala do LiveKit é a sala de voz, e a
// identidade de cada pessoa nela é o id do usuário. Quem entra não recebe nada sozinho: só assina
// (recebe) a tela de quem está assistindo.

import type { Id } from '@shared/models';
import { preferHardwareH264 } from '@shared/h264';
import type { SfuAccess } from '@shared/protocol';
import { lightLayer, type ScreenSfuPlan } from '@shared/stream-quality';
import { AudioPresets, Room, RoomEvent, Track, VideoPreset, VideoQuality, type RemoteParticipant, type RemoteTrackPublication } from 'livekit-client';

export interface SfuEvents {
  /** Servidores ICE do Coreto (STUN/TURN): quem está atrás de um NAT restrito chega ao servidor de mídia pelo TURN. */
  rtcConfig?: RTCConfiguration;
  /** A tela de alguém começou a chegar (ou acabou, com `null`). */
  onScreen: (userId: Id, stream: MediaStream | null) => void;
  /** A conexão com o servidor de mídia acabou de vez (a reconexão automática desistiu). */
  onClosed: () => void;
  /** A conexão caiu e o LiveKit está tentando voltar; `onReconnected` avisa se conseguiu. */
  onReconnecting: () => void;
  onReconnected: () => void;
}

export interface ScreenPublishOptions {
  /** O bitrate e o tamanho da camada de cima e as camadas extras (simulcast). */
  plan: ScreenSfuPlan;
  maxFramerate: number;
  /** Nitidez mantém a resolução e deixa cair os quadros; Fluidez, o contrário. */
  priority: 'sharp' | 'smooth';
  codec: 'h264' | 'vp8';
}

/**
 * As camadas extras do simulcast como o LiveKit as pede. Ele conta o tamanho de cada uma em relação à captura, e a camada
 * de cima (a "original") sai sempre inteira: a redução dela (`plan.scale`) é aplicada depois, no emissor, e as camadas de
 * baixo já nascem contadas a partir dela. Sem tamanho conhecido ou sem camadas extras, não há simulcast.
 */
function simulcastPresets(video: MediaStreamTrack, options: ScreenPublishOptions): VideoPreset[] {
  const { width, height } = video.getSettings();
  if (!width || !height) return [];
  return options.plan.layers.map(
    (layer) => new VideoPreset(Math.round(width / (options.plan.scale * layer.scale)), Math.round(height / (options.plan.scale * layer.scale)), layer.bitrate, options.maxFramerate),
  );
}

/** O desenho das camadas de uma publicação: quantas camadas extras e quanto a de cima é reduzida (as de baixo já nascem contadas a partir dela). */
interface Layout {
  layers: number;
  scale: number;
}
const layoutOf = (options: ScreenPublishOptions): Layout => ({ layers: options.plan.layers.length, scale: options.plan.scale });

/**
 * Outra janela, de outro tamanho, pode trocar na mesma publicação (quem assiste não vê interrupção) enquanto as camadas
 * publicadas ainda servem: a janela nova não precisa de mais camadas do que as que há, e a camada de cima continua maior
 * que a do meio. Camada de sobra (janela menor) só gasta um pouco; camada faltando deixaria quem tem internet fraca sem opção.
 */
const layoutStillServes = (published: Layout, next: Layout) => next.layers <= published.layers && next.scale <= published.scale * 2;

const isScreenSource = (source: Track.Source) => source === Track.Source.ScreenShare || source === Track.Source.ScreenShareAudio;

/** A camada "Leve" desta transmissão, ou `null` se ela sai num tamanho só (ou não é o vídeo de uma tela). */
function lightQualityOf(publication: RemoteTrackPublication | undefined): VideoQuality | null {
  if (!publication || publication.source !== Track.Source.ScreenShare) return null;
  const info = publication.trackInfo;
  const layer = lightLayer(Math.max(info?.layers.length ?? 0, info?.codecs[0]?.layers.length ?? 0));
  return layer === null ? null : layer === 1 ? VideoQuality.MEDIUM : VideoQuality.LOW;
}

// ── H.264 pela placa de vídeo ────────────────────────────────────────────────
// O LiveKit não deixa escolher o perfil do H.264, e o que ele negocia sozinho (42e01f, "Constrained Baseline") o Chromium
// codifica no processador (OpenH264), mesmo com uma placa de vídeo boa: 640x360 limitado, nas medições. Os perfis Baseline,
// Main e High vão para a placa. Então, na hora em que o LiveKit cria o transceptor da tela, pedimos ao navegador que
// ofereça esses perfis primeiro (`setCodecPreferences`); o servidor escolhe o primeiro que aceita. Só a faixa da tela é
// tocada, reconhecida pelo id: a câmera do P2P usa o mesmo `addTransceiver` e não deve mudar.

/** Ids das faixas de tela publicadas em H.264. Fica registrado enquanto a tela está no ar, para valer também se o LiveKit publicar de novo ao reconectar. */
const hardwareH264Tracks = new Set<string>();
let hardwareH264Installed = false;

function installHardwareH264(): void {
  if (hardwareH264Installed || typeof RTCPeerConnection === 'undefined') return;
  hardwareH264Installed = true;
  const original = RTCPeerConnection.prototype.addTransceiver as (this: RTCPeerConnection, trackOrKind: MediaStreamTrack | string, init?: RTCRtpTransceiverInit) => RTCRtpTransceiver;
  RTCPeerConnection.prototype.addTransceiver = function (this: RTCPeerConnection, trackOrKind: MediaStreamTrack | string, init?: RTCRtpTransceiverInit) {
    const transceiver = original.call(this, trackOrKind, init);
    if (typeof trackOrKind !== 'string' && hardwareH264Tracks.has(trackOrKind.id)) {
      try {
        const ordered = preferHardwareH264(RTCRtpSender.getCapabilities?.('video')?.codecs ?? []);
        if (ordered) transceiver.setCodecPreferences(ordered);
      } catch (err) {
        // Sem a preferência, o navegador negocia como antes (pelo processador): pior, mas funciona.
        console.warn('[voz] não deu para preferir o H.264 da placa de vídeo', err);
      }
    }
    return transceiver;
  } as typeof RTCPeerConnection.prototype.addTransceiver;
}

function preferHardwareFor(video: MediaStreamTrack, codec: ScreenPublishOptions['codec']): void {
  if (codec !== 'h264') return;
  installHardwareH264();
  hardwareH264Tracks.add(video.id);
}

export class SfuSession {
  private watching: ReadonlySet<Id> = new Set();
  /** Quem assiste pediu a versão leve das telas. */
  private light = false;
  private closed = false;
  /** Só depois de conectar os avisos de queda e reconexão valem; falhar ao conectar é erro de `connect`. */
  private connected = false;
  /** Um fluxo por transmissão, que ganha e perde faixas conforme elas chegam. */
  private readonly streams = new Map<Id, MediaStream>();
  private readonly announced = new Set<Id>();
  private published: { video: MediaStreamTrack; audio: MediaStreamTrack | null; layout: Layout } | null = null;

  private constructor(
    private readonly room: Room,
    private readonly events: SfuEvents,
  ) {
    const resync = () => this.syncSubscriptions();
    room
      .on(RoomEvent.TrackPublished, resync)
      .on(RoomEvent.ParticipantConnected, resync)
      .on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
        if (!isScreenSource(track.source)) return;
        this.addTrack(participant.identity, track.mediaStreamTrack);
        // Refaz o pedido a cada vez que a imagem começa a chegar, qualquer que seja a escolha: fechando e reabrindo
        // em seguida o servidor ainda lembra do pedido antigo, e depois de uns segundos já o esqueceu.
        this.applyQuality(publication);
      })
      .on(RoomEvent.TrackUnsubscribed, (track, _publication, participant) => {
        if (!isScreenSource(track.source)) return;
        this.removeTrack(participant.identity, track.mediaStreamTrack);
      })
      .on(RoomEvent.ParticipantDisconnected, (participant) => this.dropStream(participant.identity))
      // O sinal cai antes de a mídia dar sinal de vida: se o servidor morreu, é o primeiro aviso que chega.
      .on(RoomEvent.SignalReconnecting, () => this.connected && events.onReconnecting())
      .on(RoomEvent.Reconnecting, () => this.connected && events.onReconnecting())
      .on(RoomEvent.Reconnected, () => this.connected && events.onReconnected())
      .on(RoomEvent.Disconnected, () => {
        if (this.closed || !this.connected) return;
        this.closed = true;
        this.dropAll();
        events.onClosed();
      });
  }

  /** Entra na sala; falha (para a chamada cair de volta no P2P) se o servidor de mídia não responder. */
  static async connect(access: SfuAccess, events: SfuEvents): Promise<SfuSession> {
    // `stopLocalTrackOnUnpublish: false`: a captura da tela é de quem chamou, que a para por conta própria. Sem isso, quando o
    // LiveKit desiste da conexão sozinho ele PÁRA a captura, e a tela morre junto (nem a malha P2P teria o que mandar).
    // `dynacast`: quem transmite só codifica e envia as camadas que alguém está recebendo (sem espectador pesado, a camada
    // leve nem é codificada).
    const room = new Room({ adaptiveStream: false, dynacast: true, stopLocalTrackOnUnpublish: false });
    const session = new SfuSession(room, events);
    try {
      await room.connect(access.url, access.token, {
        rtcConfig: events.rtcConfig,
        autoSubscribe: false,
        websocketTimeout: 8_000,
        peerConnectionTimeout: 10_000,
        maxRetries: 1,
      });
    } catch (err) {
      session.closed = true;
      void room.disconnect();
      throw err;
    }
    session.connected = true;
    return session;
  }

  // ── Quem transmite ───────────────────────────────────────────────────────────

  /** Envia a tela (e o som dela, se houver) para o servidor, uma cópia só, qualquer que seja o número de espectadores. */
  async publishScreen(video: MediaStreamTrack, audio: MediaStreamTrack | null, options: ScreenPublishOptions): Promise<void> {
    await this.unpublishScreen();
    const encoding = { maxBitrate: options.plan.bitrate, maxFramerate: options.maxFramerate };
    const layers = simulcastPresets(video, options);
    const { localParticipant } = this.room;
    preferHardwareFor(video, options.codec);
    await localParticipant.publishTrack(video, {
      source: Track.Source.ScreenShare,
      simulcast: layers.length > 0,
      screenShareSimulcastLayers: layers,
      videoCodec: options.codec,
      // Sem o codec de reserva: ele codificaria o vídeo duas vezes, o que é justamente o que se quer evitar.
      backupCodec: false,
      // Para telas, o LiveKit lê `screenShareEncoding` e ignora `videoEncoding`.
      screenShareEncoding: encoding,
      videoEncoding: encoding,
      degradationPreference: options.priority === 'sharp' ? 'maintain-resolution' : 'maintain-framerate',
    });
    this.published = { video, audio: null, layout: layoutOf(options) };
    if (audio) {
      await localParticipant.publishTrack(audio, {
        source: Track.Source.ScreenShareAudio,
        audioPreset: AudioPresets.musicStereo,
        forceStereo: true,
        dtx: false,
        red: false,
      });
      this.published.audio = audio;
    }
  }

  /**
   * Troca a imagem (e o som) que já está no ar por faixas novas, na mesma publicação: quem assiste não vê a transmissão
   * acabar nem recomeçar. Se o som aparece ou some (ou a troca falha), publica de novo.
   */
  async replaceScreen(video: MediaStreamTrack, audio: MediaStreamTrack | null, options: ScreenPublishOptions): Promise<void> {
    const { localParticipant } = this.room;
    const videoTrack = localParticipant.getTrackPublication(Track.Source.ScreenShare)?.track;
    const audioTrack = localParticipant.getTrackPublication(Track.Source.ScreenShareAudio)?.track;
    // Som que aparece ou some, ou camadas que já não servem para a janela nova: publica de novo.
    if (!this.published || !videoTrack || Boolean(audio) !== Boolean(audioTrack) || !layoutStillServes(this.published.layout, layoutOf(options))) {
      return this.publishScreen(video, audio, options);
    }
    try {
      // `userProvidedTrack`: as faixas são de quem chamou, que as para por conta própria.
      await videoTrack.replaceTrack(video, { userProvidedTrack: true });
      if (audio && audioTrack) await audioTrack.replaceTrack(audio, { userProvidedTrack: true });
      hardwareH264Tracks.delete(this.published.video.id);
      preferHardwareFor(video, options.codec);
      this.published = { video, audio, layout: this.published.layout };
    } catch (err) {
      console.warn('[voz] trocar a faixa falhou; publicando de novo', err);
      await this.publishScreen(video, audio, options);
    }
  }

  /** Tira a tela do ar sem parar as faixas (quem chama é dono delas). */
  async unpublishScreen(): Promise<void> {
    const published = this.published;
    if (!published) return;
    this.published = null;
    hardwareH264Tracks.delete(published.video.id);
    const { localParticipant } = this.room;
    await localParticipant.unpublishTrack(published.video, false).catch(() => undefined);
    if (published.audio) await localParticipant.unpublishTrack(published.audio, false).catch(() => undefined);
  }

  /** O emissor do vídeo da tela, para ajustar o bitrate e ler estatísticas. */
  get videoSender(): RTCRtpSender | null {
    const publication = this.room.localParticipant.getTrackPublication(Track.Source.ScreenShare);
    return publication?.track?.sender ?? null;
  }

  // ── Quem assiste ─────────────────────────────────────────────────────────────

  /** Passa a receber só as telas de `userIds` (todas de uma vez); lista vazia para de receber. */
  watch(userIds: Iterable<Id>): void {
    this.watching = new Set(userIds);
    this.syncSubscriptions();
  }

  /** Escolhe a versão das telas que chegam: a leve (metade do tamanho) ou a que a internet aguentar, até a grande. */
  setLight(light: boolean): void {
    if (this.light === light) return;
    this.light = light;
    this.room.remoteParticipants.forEach((participant) => {
      const publication = participant.getTrackPublication(Track.Source.ScreenShare);
      if (publication?.isSubscribed) this.applyQuality(publication);
    });
  }

  /** A tela de `userId` que chega por aqui tem uma versão leve para escolher? */
  hasLightVersion(userId: Id): boolean {
    const publication = this.room.remoteParticipants.get(userId)?.getTrackPublication(Track.Source.ScreenShare);
    return Boolean(publication?.isSubscribed) && lightQualityOf(publication) !== null;
  }

  private applyQuality(publication: RemoteTrackPublication): void {
    const light = lightQualityOf(publication);
    if (light === null) return;
    const wanted = this.light ? light : VideoQuality.HIGH;
    const asked = publication.videoQuality;
    publication.setVideoQuality(wanted);
    // O LiveKit não reenvia um pedido igual ao último, mas o servidor pode já tê-lo esquecido.
    if (asked === wanted) publication.emitTrackUpdate();
  }

  /** O receptor do vídeo da tela de `userId`, para ler estatísticas. */
  receiverFor(userId: Id): RTCRtpReceiver | null {
    const publication = this.room.remoteParticipants.get(userId)?.getTrackPublication(Track.Source.ScreenShare);
    return publication?.track?.receiver ?? null;
  }

  close(): void {
    this.closed = true;
    if (this.published) hardwareH264Tracks.delete(this.published.video.id);
    this.dropAll();
    // `false`: as faixas da captura são de quem chamou, que as para por conta própria.
    void this.room.disconnect(false);
  }

  private syncSubscriptions(): void {
    if (this.closed) return;
    this.room.remoteParticipants.forEach((participant: RemoteParticipant) => {
      participant.trackPublications.forEach((publication: RemoteTrackPublication) => {
        if (!isScreenSource(publication.source)) return;
        const wanted = this.watching.has(participant.identity);
        if (publication.isSubscribed !== wanted) publication.setSubscribed(wanted);
      });
    });
  }

  private addTrack(userId: Id, track: MediaStreamTrack): void {
    let stream = this.streams.get(userId);
    if (!stream) this.streams.set(userId, (stream = new MediaStream()));
    stream.addTrack(track);
    // Só anuncia com imagem: o som sozinho não abre o palco.
    if (!this.announced.has(userId) && stream.getVideoTracks().length > 0) {
      this.announced.add(userId);
      this.events.onScreen(userId, stream);
    }
  }

  private removeTrack(userId: Id, track: MediaStreamTrack): void {
    const stream = this.streams.get(userId);
    if (!stream) return;
    stream.removeTrack(track);
    if (stream.getVideoTracks().length === 0) this.dropStream(userId);
  }

  private dropStream(userId: Id): void {
    this.streams.delete(userId);
    if (this.announced.delete(userId)) this.events.onScreen(userId, null);
  }

  private dropAll(): void {
    for (const userId of [...this.streams.keys()]) this.dropStream(userId);
  }
}
