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

import { assess, type ConnectionQuality, ownLevel, type QualitySample } from '@shared/connection-quality';
import { IceRecovery } from '@shared/ice-recovery';
import type { Id } from '@shared/models';
import { RetryLoop } from '@shared/retry-loop';
import { withStereoOpus, withVoiceOpus } from '@shared/opus-sdp';
import { codecOrderFor, encoderKindOf } from '@shared/h264';
import { startBitrateKbps, withVideoStartBitrate } from '@shared/video-sdp';
import { initialLeveler, levelerStep, LIMIT_HEADROOM, rmsDb, softLimitCurve, type LevelerState } from '@shared/voice-level';
import type { Ack, IceServer, SignalPayload, VoiceJoinResult } from '@shared/protocol';
import type { ScreenPublishOptions, SfuSession } from './sfu';
import { resolutionScale, screenCaptureConstraints, screenSfuPlan, viewerBitrate, type QualityOptions, type ScreenSfuPlan } from '@shared/stream-quality';
import { clampTopScale, UploadGovernor } from '@shared/adaptive-upload';
import {
  DEFAULT_SETTINGS,
  DEFAULT_USER_VOLUME,
  microphoneConstraints,
  type UserVolume,
  type VoicePrefs,
} from './settings';
import { AppAudioFeed } from './app-audio';
import noiseSuppressorUrl from './noise-suppressor.worklet.js?worker&url';
import { desktop } from './desktop';
import type { AppSocket } from './socket';
import { PreviewCapture } from './stream-preview';

/** Volume (RMS, 0–1) acima do qual conta como fala. */
const SPEAKING_THRESHOLD = 0.02;
/** Depois do último som alto, continua "falando" por este tempo, para o anel não piscar entre palavras. */
const SPEAKING_HOLD_MS = 300;
const SPEAKING_POLL_MS = 100;
/** Quanto do volume de um som do quadro volta para quem o toca. */
const OWN_SOUND_LEVEL = 0.8;
/** De quanto em quanto tempo o nivelador mede o nível da fala de cada pessoa (ms). */
const LEVELER_POLL_MS = 100;
/** De quanto em quanto tempo se mede a qualidade da conexão com cada pessoa. */
const QUALITY_POLL_MS = 2000;
/** De quanto em quanto tempo a transmissão de tela confere se a internet dá conta do tamanho da imagem (`adaptScreen`). */
const ADAPT_POLL_MS = 3000;
/** Quanto esperar a resposta do servidor aos pedidos da chamada, para a tela não ficar em "conectando" para sempre. */
const ACK_TIMEOUT_MS = 10_000;
/** Sinais guardados enquanto o servidor está fora do ar; passando disso, os mais novos são descartados. */
const MAX_HELD_SIGNALS = 300;

interface Meter {
  source: MediaStreamAudioSourceNode;
  analyser: AnalyserNode;
  samples: Float32Array<ArrayBuffer>;
  lastLoudAt: number;
}

/** Mede o volume de vários fluxos de áudio e avisa quando o conjunto de quem fala muda. */
class SpeakingDetector {
  private context: AudioContext | null = null;
  private readonly meters = new Map<Id, Meter>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private speaking = new Set<Id>();

  constructor(private readonly onChange: (speaking: Set<Id>) => void) {}

  watch(id: Id, stream: MediaStream): void {
    this.unwatch(id);
    this.context ??= new AudioContext();
    void this.context.resume();
    const source = this.context.createMediaStreamSource(stream);
    const analyser = this.context.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser); // só mede: não liga na saída, o som toca pelo <audio>
    this.meters.set(id, { source, analyser, samples: new Float32Array(analyser.fftSize), lastLoudAt: 0 });
    this.timer ??= setInterval(() => this.poll(), SPEAKING_POLL_MS);
  }

  unwatch(id: Id): void {
    const meter = this.meters.get(id);
    if (!meter) return;
    meter.source.disconnect();
    this.meters.delete(id);
    this.poll();
  }

  stop(): void {
    for (const id of [...this.meters.keys()]) this.unwatch(id);
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    void this.context?.close();
    this.context = null;
  }

  private poll(): void {
    const now = performance.now();
    const speaking = new Set<Id>();
    for (const [id, meter] of this.meters) {
      meter.analyser.getFloatTimeDomainData(meter.samples);
      let sum = 0;
      for (const sample of meter.samples) sum += sample * sample;
      if (Math.sqrt(sum / meter.samples.length) > SPEAKING_THRESHOLD) meter.lastLoudAt = now;
      if (now - meter.lastLoudAt < SPEAKING_HOLD_MS) speaking.add(id);
    }
    const changed = speaking.size !== this.speaking.size || [...speaking].some((id) => !this.speaking.has(id));
    this.speaking = speaking;
    if (changed) this.onChange(speaking);
  }
}

/** Decibéis (0 = volume máximo) para amplitude linear, e de volta. */
const dbToLinear = (db: number) => 10 ** (db / 20);
const linearToDb = (linear: number) => (linear > 0 ? 20 * Math.log10(linear) : -Infinity);

/** O que o microfone está captando agora, para o medidor da sensibilidade. */
export interface MicLevel {
  /** Nível em dB, antes da porta (o que decide se ela abre). */
  db: number;
  /** A porta está aberta: sua voz está sendo enviada. */
  open: boolean;
}

const GATE_WORKLET_URL = `${import.meta.env.BASE_URL}mic-gate.worklet.js`;

/**
 * Microfone → ganho → (cancelamento de ruído com IA) → porta de ruído → saída fixa. Trocar de microfone só troca a
 * fonte: a faixa enviada às conexões continua a mesma, sem renegociar no meio da chamada.
 * A porta (sensibilidade de entrada) roda na thread de áudio, então continua firme
 * com a janela em segundo plano.
 */
export class MicPipeline {
  /** O RNNoise só trabalha a 48 kHz; o Chrome converte de/para a placa de som. */
  private readonly context = new AudioContext({ sampleRate: 48000 });
  private readonly gain = this.context.createGain();
  private readonly output = this.context.createMediaStreamDestination();
  private gate: AudioWorkletNode | null = null;
  private suppressor: AudioWorkletNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private raw: MediaStream | null = null;
  /** O que vai para as conexões e para o medidor de fala. */
  readonly stream = this.output.stream;

  private constructor(prefs: VoicePrefs) {
    this.gain.gain.value = prefs.inputVolume;
    void this.context.resume();
  }

  /** Prepara a cadeia de áudio; sem suporte a worklet (ou se ele falhar), o microfone fica sempre aberto. */
  static async create(prefs: VoicePrefs, onLevel?: (level: MicLevel) => void): Promise<MicPipeline> {
    const pipeline = new MicPipeline(prefs);
    try {
      await pipeline.context.audioWorklet.addModule(GATE_WORKLET_URL);
      const gate = new AudioWorkletNode(pipeline.context, 'mic-gate', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });
      gate.port.onmessage = (event: MessageEvent<{ level: number; open: boolean }>) =>
        onLevel?.({ db: linearToDb(event.data.level), open: event.data.open });
      gate.connect(pipeline.output);
      pipeline.gate = gate;
      pipeline.setSensitivity(prefs);
    } catch (err) {
      console.warn('[voz] sem porta de ruído; microfone sempre aberto', err);
    }
    await pipeline.setAiNoiseSuppression(prefs.aiNoiseSuppression);
    return pipeline;
  }

  /** Para onde o ganho manda o som: a porta de ruído, ou direto à saída se ela não carregou. */
  private get tail(): AudioNode {
    return this.gate ?? this.output;
  }

  /** Liga ou desliga o cancelamento de ruído com IA; se não carregar, o microfone segue sem ele. */
  async setAiNoiseSuppression(enabled: boolean): Promise<void> {
    if (enabled && !this.suppressor) {
      try {
        await this.context.audioWorklet.addModule(noiseSuppressorUrl);
        this.suppressor = new AudioWorkletNode(this.context, 'noise-suppressor', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1],
        });
      } catch (err) {
        console.warn('[voz] sem cancelamento de ruído com IA', err);
        enabled = false;
      }
    }
    this.gain.disconnect();
    this.suppressor?.disconnect();
    if (enabled && this.suppressor) {
      this.gain.connect(this.suppressor).connect(this.tail);
    } else {
      this.gain.connect(this.tail);
    }
  }

  use(raw: MediaStream): void {
    this.source?.disconnect();
    this.raw?.getTracks().forEach((track) => track.stop());
    this.raw = raw;
    this.source = this.context.createMediaStreamSource(raw);
    this.source.connect(this.gain);
  }

  setVolume(volume: number): void {
    this.gain.gain.setTargetAtTime(volume, this.context.currentTime, 0.05);
  }

  /** Decodifica um áudio (MP3, OGG, WAV...) para tocar aqui. */
  decode(bytes: ArrayBuffer): Promise<AudioBuffer> {
    return this.context.decodeAudioData(bytes);
  }

  /**
   * Toca o som junto com o microfone: ele entra na mesma saída que vai para a chamada, então todo mundo o ouve como se
   * viesse de você. Com `monitor`, você também o ouve (no volume `monitor`, de 0 a 1). Devolve a função que o corta.
   * `onEnded` roda quando termina ou é cortado.
   */
  playClip(buffer: AudioBuffer, volume: number, monitor: number, onEnded: () => void): () => void {
    const source = this.context.createBufferSource();
    source.buffer = buffer;
    const toCall = this.context.createGain();
    toCall.gain.value = volume;
    source.connect(toCall).connect(this.output);
    let toYou: GainNode | null = null;
    if (monitor > 0) {
      toYou = this.context.createGain();
      toYou.gain.value = volume * monitor;
      source.connect(toYou).connect(this.context.destination);
    }
    source.onended = () => {
      source.disconnect();
      toCall.disconnect();
      toYou?.disconnect();
      onEnded();
    };
    source.start();
    return () => {
      try {
        source.stop();
      } catch {
        // já terminou
      }
    };
  }

  /** Por qual saída de áudio você ouve o som que toca (onde o navegador permite; padrão: a do sistema). */
  setMonitorDevice(deviceId: string | null): void {
    const context = this.context as AudioContext & { setSinkId?: (id: string) => Promise<void> };
    void context.setSinkId?.(deviceId ?? '').catch(() => {});
  }

  /** Automático = sempre aberto; manual = só passa o que está acima do limite. */
  setSensitivity({ autoSensitivity, inputSensitivity }: Pick<VoicePrefs, 'autoSensitivity' | 'inputSensitivity'>): void {
    this.gate?.port.postMessage({ enabled: !autoSensitivity, threshold: dbToLinear(inputSensitivity) });
  }

  close(): void {
    this.source?.disconnect();
    this.suppressor?.port.postMessage('close');
    this.raw?.getTracks().forEach((track) => track.stop());
    this.stream.getTracks().forEach((track) => track.stop());
    void this.context.close();
  }
}

/**
 * A voz de alguém: o fluxo recebido passa por um ganho (o volume dessa pessoa, só
 * seu, de 0 a 200%) antes de tocar. Quem toca é `output`, que continua valendo para
 * a saída de áudio escolhida, o volume geral e o "ensurdecer".
 */
class RemoteVoice {
  readonly output = new Audio();
  /** O Chrome só entrega o áudio remoto ao Web Audio se o fluxo também estiver ligado a um elemento. */
  private readonly keepAlive = new Audio();
  private readonly source: MediaStreamAudioSourceNode;
  /** O nivelador: o ganho que iguala esta voz às outras (0 dB quando desligado). */
  private readonly leveler: GainNode;
  private readonly gain: GainNode;
  private readonly destination: MediaStreamAudioDestinationNode;
  private readonly nodes: AudioNode[];
  private readonly meter: AnalyserNode;
  private readonly samples: Float32Array<ArrayBuffer>;
  private levelState: LevelerState = initialLeveler();
  private levelTimer: ReturnType<typeof setInterval> | null = null;
  private lastLevelAt = 0;
  private user: UserVolume;
  /** A parte do volume geral acima de 100%: o elemento de áudio só vai até 1, o resto é ganho aqui. */
  private boost: number;

  /** `canLevel` é falso para o bot de música: a música tem a dinâmica dela, e o nivelador a estragaria. */
  constructor(
    private readonly context: AudioContext,
    remote: MediaStream,
    userVolume: UserVolume,
    prefs: Pick<VoicePrefs, 'outputVolume' | 'levelVoices'>,
    private readonly canLevel = true,
  ) {
    this.user = userVolume;
    this.boost = Math.max(1, prefs.outputVolume);
    this.keepAlive.muted = true;
    this.keepAlive.autoplay = true;
    this.keepAlive.srcObject = remote;
    void this.keepAlive.play().catch(() => {});
    this.source = context.createMediaStreamSource(remote);
    this.leveler = context.createGain();
    this.gain = context.createGain();
    this.gain.gain.value = this.level();
    // Limitador suave no fim: o ganho extra (nivelador, volume por pessoa, volume geral até 200%) não estoura o som.
    // Sem sobreamostragem de propósito: abaixo de 0,7 o sinal passa exatamente igual.
    const before = context.createGain();
    before.gain.value = 1 / LIMIT_HEADROOM;
    const shaper = context.createWaveShaper();
    shaper.curve = softLimitCurve();
    shaper.oversample = 'none';
    const after = context.createGain();
    after.gain.value = LIMIT_HEADROOM;
    this.destination = context.createMediaStreamDestination();
    this.source.connect(this.leveler).connect(this.gain).connect(before).connect(shaper).connect(after).connect(this.destination);
    this.nodes = [this.leveler, this.gain, before, shaper, after];
    // A medida do nível sai da fonte, antes do ganho, para o ganho não realimentar a medida.
    this.meter = context.createAnalyser();
    this.meter.fftSize = 2048;
    this.samples = new Float32Array(this.meter.fftSize);
    this.source.connect(this.meter);
    this.output.autoplay = true;
    this.output.srcObject = this.destination.stream;
    this.setLeveling(canLevel && prefs.levelVoices);
  }

  private level(): number {
    return (this.user.muted ? 0 : this.user.volume) * this.boost;
  }

  setUserVolume(user: UserVolume): void {
    this.user = user;
    this.gain.gain.setTargetAtTime(this.level(), this.context.currentTime, 0.03);
  }

  /** Saída de áudio, volume geral (até 100% no elemento; o que passa disso, até 200%, vira ganho) e nivelamento. */
  setOutput(prefs: Pick<VoicePrefs, 'outputDeviceId' | 'outputVolume' | 'levelVoices'>): void {
    applyOutput(this.output, prefs as VoicePrefs);
    this.boost = Math.max(1, prefs.outputVolume);
    this.gain.gain.setTargetAtTime(this.level(), this.context.currentTime, 0.03);
    this.setLeveling(this.canLevel && prefs.levelVoices);
  }

  private setLeveling(on: boolean): void {
    if (on && !this.levelTimer) {
      this.lastLevelAt = performance.now();
      this.levelTimer = setInterval(() => this.tickLeveler(), LEVELER_POLL_MS);
    } else if (!on && this.levelTimer) {
      clearInterval(this.levelTimer);
      this.levelTimer = null;
      this.levelState = initialLeveler();
      this.leveler.gain.setTargetAtTime(1, this.context.currentTime, 0.1);
    }
  }

  private tickLeveler(): void {
    const now = performance.now();
    // Com a aba em segundo plano o relógio atrasa; limitar o passo evita um salto de ganho quando ele volta.
    const dt = Math.min((now - this.lastLevelAt) / 1000, 0.25);
    this.lastLevelAt = now;
    this.meter.getFloatTimeDomainData(this.samples);
    this.levelState = levelerStep(this.levelState, rmsDb(this.samples), dt);
    this.leveler.gain.setTargetAtTime(dbToLinear(this.levelState.gainDb), this.context.currentTime, 0.08);
  }

  close(): void {
    if (this.levelTimer) clearInterval(this.levelTimer);
    this.levelTimer = null;
    this.source.disconnect();
    this.meter.disconnect();
    for (const node of this.nodes) node.disconnect();
    this.output.srcObject = null;
    this.keepAlive.srcObject = null;
  }
}

/** Abre o microfone escolhido; se ele não existir mais (desconectado), usa o padrão do sistema. */
export async function openMicrophone(prefs: VoicePrefs): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: microphoneConstraints(prefs), video: false });
  } catch (err) {
    const missing = err instanceof DOMException && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError');
    if (!prefs.inputDeviceId || !missing) throw err;
    return navigator.mediaDevices.getUserMedia({ audio: microphoneConstraints({ ...prefs, inputDeviceId: null }), video: false });
  }
}

async function openCamera(deviceId: string | null): Promise<MediaStream> {
  const constraints = (id: string | null) => ({ ...CAMERA_CONSTRAINTS, ...(id && { deviceId: { exact: id } }) });
  try {
    return await navigator.mediaDevices.getUserMedia({ video: constraints(deviceId), audio: false });
  } catch (err) {
    const missing = err instanceof DOMException && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError');
    if (!deviceId || !missing) throw err;
    return navigator.mediaDevices.getUserMedia({ video: constraints(null), audio: false });
  }
}

/** Saída de áudio escolhida (onde o navegador permite) e volume. */
export function applyOutput(element: HTMLMediaElement, prefs: VoicePrefs, volume = prefs.outputVolume): void {
  // O elemento só aceita 0 a 1; o que passa de 100% do volume geral é ganho do `RemoteVoice`.
  element.volume = Math.min(1, Math.max(0, volume));
  if ('setSinkId' in element) {
    void element.setSinkId(prefs.outputDeviceId ?? '').catch((err: unknown) => console.warn('[voz] setSinkId', err));
  }
}

const micChanged = (a: VoicePrefs, b: VoicePrefs) =>
  a.inputDeviceId !== b.inputDeviceId ||
  a.echoCancellation !== b.echoCancellation ||
  a.noiseSuppression !== b.noiseSuppression ||
  a.aiNoiseSuppression !== b.aiNoiseSuppression ||
  a.autoGainControl !== b.autoGainControl;

/** Qualidade da transmissão de tela, como no seletor do Discord. */
/** O que as contas do tamanho da imagem usam: as opções da tela com o upload que a internet comporta (não só o escolhido). */
type SizingOptions = QualityOptions & { priority: 'sharp' | 'smooth' };

export interface ScreenShareOptions {
  /** Altura máxima em pixels (1440 = "2K"); `null` = resolução original da tela. */
  height: 720 | 1080 | 1440 | null;
  frameRate: 15 | 30 | 60;
  /** Pede também o som (o Chrome oferece para abas e para a tela inteira no Windows). */
  audio: boolean;
  /**
   * O que sacrificar quando a internet ou o computador não dão conta: `sharp` mantém a
   * imagem nítida e deixa os quadros caírem (texto, código); `smooth` mantém a fluidez e
   * deixa a imagem perder resolução (jogos, vídeos).
   */
  priority: 'sharp' | 'smooth';
  /** Velocidade de envio (upload) da sua internet em Mbps, dividida entre quem assiste. */
  uploadMbps: 5 | 10 | 20 | 50;
  /**
   * Como o vídeo é codificado no servidor de mídia: H.264 costuma usar a placa de vídeo (60 fps estável em
   * 1080p); VP8 usa o processador. Pela malha P2P o navegador escolhe sozinho.
   */
  codec: 'h264' | 'vp8';
}

/** Este navegador sabe codificar H.264 para transmissão? */
export function supportsH264(): boolean {
  try {
    return (RTCRtpSender.getCapabilities?.('video')?.codecs ?? []).some((c) => c.mimeType.toLowerCase() === 'video/h264');
  } catch {
    return false;
  }
}


/** Câmera leve para caber na malha: cada pessoa envia uma cópia para cada outra. */
const CAMERA_CONSTRAINTS: MediaTrackConstraints = {
  width: { ideal: 640 },
  height: { ideal: 360 },
  frameRate: { ideal: 24, max: 30 },
};
const CAMERA_MAX_BITRATE = 600_000;

/** Como uma transmissão de tela está indo, no último segundo. */
export interface StreamStats {
  role: 'sending' | 'receiving';
  width: number;
  height: number;
  fps: number;
  /** Quilobits por segundo (somando os espectadores, quando você transmite). */
  kbps: number;
  lossPercent: number;
  rttMs: number | null;
  codec: string | null;
  /** Só ao transmitir: o que está limitando a qualidade (`cpu` = seu computador, `bandwidth` = sua internet). */
  limit: 'none' | 'bandwidth' | 'cpu' | 'other' | null;
  /** Só ao transmitir: para quantas pessoas o vídeo está indo. */
  viewers: number;
  /** Por onde a imagem passa: pelo servidor de mídia (uma cópia só) ou direto entre os navegadores (uma cópia por espectador). */
  via: 'sfu' | 'p2p';
  /** Só ao transmitir: quem codifica o vídeo, a placa de vídeo ou o processador (`null` se o navegador não diz). */
  encoder: 'hardware' | 'software' | null;
  /** Só ao transmitir: o teto de bitrate pedido ao codificador, para cada espectador (kbps). */
  capKbps: number | null;
  /** Só ao transmitir: quanto a rede estima que comporta até o servidor (ou até o espectador), em kbps; `null` se o navegador não diz. */
  availableKbps: number | null;
  /** Só ao transmitir: quadros por segundo que a captura da tela entrega, antes do codificador (`null` se o navegador não diz). */
  captureFps: number | null;
  /** Só ao transmitir: os quadros por segundo pedidos nas configurações. */
  targetFps: number | null;
  /** Só ao transmitir: quem a pessoa escolheu para codificar, a placa de vídeo ou o processador. */
  wantedEncoder: 'hardware' | 'software' | null;
  /** Só ao transmitir: o tamanho que a captura da tela entrega, antes do codificador (`null` se o navegador não diz). */
  captureSize: { width: number; height: number } | null;
  /** O que está sendo capturado, como o sistema informa: tela inteira, janela ou aba (`null` se não informa). */
  captureSurface: 'monitor' | 'window' | 'browser' | null;
  /** Só ao transmitir: quanto o envio reduz a imagem da captura (1 = sem redução), como está nos parâmetros do emissor. */
  scaleDown: number | null;
  /**
   * Só ao transmitir pelo servidor de mídia: os tamanhos (altura, do maior para o menor) em que a tela sai agora, e quantas
   * camadas estão em pausa porque ninguém precisa delas. `null` se a tela sai num tamanho só.
   */
  layers: { heights: number[]; paused: number } | null;
  /** Só ao transmitir: o upload que a resolução adaptável usa nas contas (Mbps) e o que foi escolhido; `null` se não está reduzido. */
  autoUpload: { mbps: number; chosenMbps: number } | null;
  /** Só ao assistir: quantas vezes a imagem congelou nos últimos 30 segundos. */
  freezes: number;
}

function codecName(report: RTCStatsReport, codecId: unknown): string | null {
  const codec = typeof codecId === 'string' ? (report.get(codecId) as { mimeType?: string } | undefined) : undefined;
  return codec?.mimeType?.replace(/^video\//, '') ?? null;
}

/** O tipo de captura que o sistema informa para a faixa (`displaySurface`). */
function surfaceOf(track: MediaStreamTrack | undefined): StreamStats['captureSurface'] {
  const surface = (track?.getSettings() as { displaySurface?: string } | undefined)?.displaySurface;
  return surface === 'monitor' || surface === 'window' || surface === 'browser' ? surface : null;
}


/** Quanto a rede estima que comporta para enviar (kbps), do par de rede em uso; `null` se o navegador não diz. */
function availableOutgoing(report: RTCStatsReport): number | null {
  let available: number | null = null;
  report.forEach((stat) => {
    if (stat.type === 'candidate-pair' && stat.nominated && stat.state === 'succeeded' && Number.isFinite(stat.availableOutgoingBitrate)) {
      available = stat.availableOutgoingBitrate / 1000;
    }
  });
  return available;
}

/** Ida e volta (ms) do par de rede em uso. */
function currentRoundTrip(report: RTCStatsReport): number | null {
  let rtt: number | null = null;
  report.forEach((stat) => {
    if (stat.type === 'candidate-pair' && stat.nominated && stat.state === 'succeeded' && Number.isFinite(stat.currentRoundTripTime)) {
      rtt = stat.currentRoundTripTime * 1000;
    }
  });
  return rtt;
}

/** A conexão em uso passa por um servidor de retransmissão (TURN)? `null` se o navegador não diz. */
function usesRelay(report: RTCStatsReport): boolean | null {
  let relayed: boolean | null = null;
  report.forEach((stat) => {
    if (stat.type !== 'candidate-pair' || !stat.nominated || stat.state !== 'succeeded') return;
    const local = report.get(stat.localCandidateId) as { candidateType?: string } | undefined;
    const remote = report.get(stat.remoteCandidateId) as { candidateType?: string } | undefined;
    if (local?.candidateType || remote?.candidateType) relayed = local?.candidateType === 'relay' || remote?.candidateType === 'relay';
  });
  return relayed;
}

/** O áudio que chega de uma conexão, somado (microfone e som da tela), e a ida e volta da rede; `null` se ainda não há. */
function audioSample(report: RTCStatsReport): QualitySample | null {
  let received = 0;
  let lost = 0;
  let jitter: number | null = null;
  let seen = false;
  let concealed = 0;
  let samples = 0;
  report.forEach((stat) => {
    if (stat.type !== 'inbound-rtp' || stat.kind !== 'audio') return;
    seen = true;
    concealed += Number(stat.concealedSamples ?? 0);
    samples += Number(stat.totalSamplesReceived ?? 0);
    received += Number(stat.packetsReceived ?? 0);
    // Pode vir negativo (pacotes duplicados): não conta como "ganho".
    lost += Math.max(0, Number(stat.packetsLost ?? 0));
    if (Number.isFinite(stat.jitter)) jitter = Math.max(jitter ?? 0, stat.jitter * 1000);
  });
  const rttMs = currentRoundTrip(report);
  const relayed = usesRelay(report);
  return seen || rttMs !== null ? { received, lost, rttMs, jitterMs: jitter, concealed, samples, ...(relayed && { relayed }) } : null;
}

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

interface Peer {
  pc: RTCPeerConnection;
  /** Reinicia o ICE quando a conexão cai (ver `shared/src/ice-recovery.ts`). */
  recovery: IceRecovery;
  /** "Perfect negotiation": em colisão de ofertas, o lado educado cede. */
  polite: boolean;
  makingOffer: boolean;
  ignoreOffer: boolean;
  voice: RemoteVoice | null;
  /** Seu microfone (e câmera/tela, se houver) já está nesta conexão. */
  sending: boolean;
  /** Ids dos fluxos de câmera e tela do outro lado (sinal `media`). */
  remoteMedia: { camera: string; screen: string } | null;
  /** Fluxos de vídeo recebidos, por id, até saber se são câmera ou tela. */
  remoteVideo: Map<string, MediaStream>;
  /** Transceptores do que você envia: tela (para quem assiste) e câmera (para todos). */
  screenVideo: RTCRtpTransceiver | null;
  screenAudio: RTCRtpTransceiver | null;
  cameraVideo: RTCRtpTransceiver | null;
  /** O codec que a vaga da tela foi preparada para preferir (placa de vídeo = h264, processador = vp8). */
  screenCodec: ScreenShareOptions['codec'] | null;
}

type Slot = 'screenVideo' | 'screenAudio' | 'cameraVideo';

/**
 * O nome do que está sendo compartilhado, para a lista da sala: no app de desktop vem do seletor
 * ("Tela 1", o título da janela); no navegador, do rótulo da faixa, quando ele diz alguma coisa.
 */
async function captureTitle(video: MediaStreamTrack): Promise<string> {
  const fromApp = await desktop?.getCaptureName?.().catch(() => null);
  if (fromApp) return fromApp;
  const label = video.label.trim();
  return label && !/^(screen|window|web-contents-media-stream|browser):/i.test(label) ? label : 'Tela compartilhada';
}

export class VoiceManager {
  private localStream: MediaStream | null = null;
  private mic: MicPipeline | null = null;
  /** Onde as vozes recebidas passam pelo volume de cada pessoa; existe só durante a chamada. */
  private playback: AudioContext | null = null;
  private prefs: VoicePrefs = DEFAULT_SETTINGS.voice;
  private iceServers: IceServer[] = [];
  private iceTransportPolicy: RTCIceTransportPolicy = 'all';
  private readonly peers = new Map<Id, Peer>();
  private deafened = false;
  private selfId: Id | null = null;
  private readonly detector: SpeakingDetector;
  /** Você está mutado (o microfone fechado)? Um som do quadro de som ainda toca assim: ele abre a saída só para ele. */
  private mutedState = false;
  /** Quantos sons do quadro de som estão tocando. */
  private soundsPlaying = 0;
  private readonly soundCache = new Map<Id, AudioBuffer>();
  private readonly soundStops = new Set<() => void>();
  /** As últimas leituras de rede de cada pessoa, para medir a qualidade da conexão. */
  private readonly qualitySamples = new Map<Id, QualitySample[]>();
  private published: Record<Id, ConnectionQuality> = {};
  private qualityTimer: ReturnType<typeof setInterval> | null = null;
  private measuring = false;
  /**
   * `transport` diz por onde a tela sai: `pending` enquanto tenta o servidor de mídia (ninguém recebe
   * pela malha nesse meio-tempo, para a imagem não chegar duas vezes), `sfu` quando já está lá, `p2p`
   * quando não há servidor de mídia ou ele falhou.
   */
  private screen: {
    stream: MediaStream;
    options: ScreenShareOptions;
    feed: AppAudioFeed | null;
    preview: PreviewCapture;
    transport: 'pending' | 'sfu' | 'p2p';
    /** O servidor de mídia caiu por um instante e a tela está na malha até ele voltar. */
    sfuInterrupted?: boolean;
    /** Ajusta o upload das contas do tamanho da imagem conforme a internet de verdade (ver `adaptScreen`). */
    adapt: UploadGovernor;
    /** Por onde a leitura da internet passou da última vez: ao mudar de caminho o ajuste recomeça. */
    adaptRoute?: 'sfu' | 'p2p';
    /** As camadas que a tela publicou no servidor de mídia por último: a de cima não encolhe até ficar do tamanho delas. */
    publishedPlan?: ScreenSfuPlan;
  } | null = null;
  private adaptTimer: ReturnType<typeof setInterval> | null = null;
  /** As telas que chegam de outras pessoas, por onde chegam, e a que cada pessoa está vendo agora. */
  private readonly remoteScreens = { sfu: new Map<Id, MediaStream>(), p2p: new Map<Id, MediaStream>() };
  private readonly shownScreens = new Map<Id, MediaStream>();
  private sfuInterruptedForViewing = false;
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
    this.iceTransportPolicy = data.iceTransportPolicy;
    this.sfuAvailable = data.sfu;
    this.selfId = selfId;
    this.setMuted(startMuted);
    // Microfone desativado manda silêncio, então você deixa de "falar" sozinho.
    this.detector.watch(selfId, stream);
    // Quem chega liga para quem já estava: adicionar o microfone dispara a primeira oferta.
    for (const peerId of data.peers) this.addLocalAudio(this.createPeer(peerId));
    this.qualityTimer = setInterval(() => void this.measureQuality(), QUALITY_POLL_MS);
  }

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
    this.iceTransportPolicy = iceTransportPolicy;
    this.sfuAvailable = sfu;
    // Quem saiu da chamada nesse meio-tempo: os avisos de saída se perderam.
    for (const peerId of [...this.peers.keys()]) if (!peers.includes(peerId)) this.closePeer(peerId);
    this.held = false;
    const queued = this.heldSignals.splice(0);
    for (const { to, signal } of queued) if (this.peers.has(to)) this.signal(to, signal);
    // Quem chegou nesse meio-tempo liga para nós (o servidor entrega os sinais guardados); as conexões que não se
    // recuperaram sozinhas refazem o caminho agora.
    for (const peer of this.peers.values()) if (peer.pc.connectionState !== 'connected') peer.pc.restartIce();
    return true;
  }

  /** Encerra tudo localmente sem avisar o servidor (ele já encerrou ou caiu). */
  teardown(): void {
    this.stopScreen();
    this.stopCamera();
    for (const peerId of [...this.peers.keys()]) this.closePeer(peerId);
    this.closeSfu();
    this.remoteScreens.sfu.clear();
    this.remoteScreens.p2p.clear();
    this.shownScreens.clear();
    this.sfuInterruptedForViewing = false;
    this.sfuAvailable = false;
    this.watchedScreens = [];
    if (this.selfId) this.detector.unwatch(this.selfId);
    this.detector.stop();
    if (this.qualityTimer) clearInterval(this.qualityTimer);
    this.qualityTimer = null;
    this.qualitySamples.clear();
    this.publishQuality({});
    this.stopSounds();
    this.mic?.close();
    this.soundsPlaying = 0;
    this.soundCache.clear();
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
  async applyPrefs(next: VoicePrefs): Promise<{ camera: MediaStream | null }> {
    const prev = this.prefs;
    this.prefs = next;
    if (this.mic) {
      if (next.inputVolume !== prev.inputVolume) this.applyMic();
      if (next.aiNoiseSuppression !== prev.aiNoiseSuppression) await this.mic.setAiNoiseSuppression(next.aiNoiseSuppression);
      if (next.autoSensitivity !== prev.autoSensitivity || next.inputSensitivity !== prev.inputSensitivity) {
        this.mic.setSensitivity(next);
      }
      if (micChanged(prev, next)) {
        // Se a chamada acabou enquanto o microfone novo abria, ele não tem onde entrar: solta as faixas.
        const mic = this.mic;
        const raw = await openMicrophone(next);
        if (this.mic === mic) mic.use(raw);
        else raw.getTracks().forEach((track) => track.stop());
      }
    }
    if (next.outputDeviceId !== prev.outputDeviceId) this.mic?.setMonitorDevice(next.outputDeviceId);
    if (next.outputDeviceId !== prev.outputDeviceId || next.outputVolume !== prev.outputVolume || next.levelVoices !== prev.levelVoices) {
      for (const peer of this.peers.values()) peer.voice?.setOutput(next);
    }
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

  setMuted(muted: boolean): void {
    this.mutedState = muted;
    this.applyMic();
  }

  /**
   * Abre ou fecha o microfone: mutado, ele fica fechado, a não ser enquanto toca um som do quadro de som (a saída abre
   * só para o som, e o microfone em si fica sem volume, então ninguém ouve você).
   */
  private applyMic(): void {
    const open = !this.mutedState || this.soundsPlaying > 0;
    this.localStream?.getAudioTracks().forEach((track) => {
      track.enabled = open;
    });
    this.mic?.setVolume(this.mutedState ? 0 : this.prefs.inputVolume);
  }

  /**
   * Toca um som do quadro de som para a chamada toda, inclusive para você. `load` busca os bytes na primeira vez;
   * depois o som decodificado fica guardado. Resolve quando o som começa a tocar.
   */
  async playSound(id: Id, load: () => Promise<ArrayBuffer>, volume: number): Promise<void> {
    const mic = this.mic;
    if (!mic || !this.localStream) throw new Error('Entre em um canal de voz para usar o quadro de som.');
    if (this.deafened) throw new Error('Ative o som para usar o quadro de som.');
    let buffer = this.soundCache.get(id);
    if (!buffer) {
      buffer = await mic.decode(await load());
      // Sons longos decodificados ocupam muita memória (um minuto estéreo são uns 23 MB): o limite é pelo tamanho decodificado.
      const bytesOf = (b: AudioBuffer) => b.length * b.numberOfChannels * 4;
      let held = 0;
      for (const cached of this.soundCache.values()) held += bytesOf(cached);
      while (this.soundCache.size > 0 && held + bytesOf(buffer) > 200 * 1024 * 1024) {
        const oldest = this.soundCache.keys().next().value!;
        held -= bytesOf(this.soundCache.get(oldest)!);
        this.soundCache.delete(oldest);
      }
      this.soundCache.set(id, buffer);
    }
    if (this.mic !== mic) return; // saiu da chamada enquanto o som carregava
    this.soundsPlaying++;
    this.applyMic();
    const stop = mic.playClip(buffer, volume, this.deafened ? 0 : OWN_SOUND_LEVEL, () => {
      this.soundStops.delete(stop);
      this.soundsPlaying = Math.max(0, this.soundsPlaying - 1);
      if (this.mic === mic) this.applyMic();
    });
    this.soundStops.add(stop);
  }

  /** Corta os sons do quadro de som que estão tocando. */
  stopSounds(): void {
    for (const stop of [...this.soundStops]) stop();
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
    const { stream, feed, audioFailed } = await this.captureScreen(options);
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
    const captured = await this.captureScreen(screen.options);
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
        .replaceScreen(video, audio ?? null, this.sfuPublishOptions(screen, video))
        .catch((err: unknown) => console.warn('[voz] trocar a tela no servidor de mídia', err));
    }
    previous.stream.getTracks().forEach((track) => track.stop());
    previous.feed?.close();
    previous.preview.stop();
    return { stream, audioFailed: captured.audioFailed, title: await captureTitle(video) };
  }

  /** Abre o seletor de tela do navegador e devolve a captura (imagem e, se pedido, som). */
  private async captureScreen(options: ScreenShareOptions): Promise<{ stream: MediaStream; feed: AppAudioFeed | null; audioFailed: boolean }> {
    const constraints: MediaTrackConstraints = screenCaptureConstraints(options.frameRate, options.height);
    let stream: MediaStream;
    let audioFailed = false;
    // No app de desktop do Windows o som vem do helper (só o do programa escolhido), não do navegador.
    let feed = options.audio && desktop?.appAudio ? new AppAudioFeed(desktop.appAudio) : null;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: constraints, audio: options.audio });
    } catch (err) {
      feed?.close();
      feed = null;
      // Alguns sistemas não liberam o som (no app de desktop, "Could not start audio source"):
      // em vez de falhar, transmite só a imagem.
      if (!options.audio || !(err instanceof DOMException) || err.name !== 'NotReadableError') throw err;
      stream = await navigator.mediaDevices.getDisplayMedia({ video: constraints, audio: false });
      audioFailed = true;
    }
    if (feed) {
      try {
        const session = stream.getAudioTracks().length === 0 ? await desktop?.appAudio?.active() : null;
        if (session == null) {
          feed.close();
          feed = null;
          audioFailed = true;
        } else {
          feed.sessionId = session;
          stream.addTrack(await feed.track());
        }
      } catch (err) {
        // A captura já abriu: sem isto ela ficaria ativa (a borda amarela do Windows) sem ninguém para parar.
        stream.getTracks().forEach((track) => track.stop());
        feed?.close();
        throw err;
      }
    }
    return { stream, feed, audioFailed };
  }

  /**
   * Tenta mandar a tela pelo servidor de mídia. Se ele não responde, a tela segue pela malha P2P,
   * como sem servidor de mídia nenhum: ninguém fica sem imagem.
   */
  private async publishViaSfu(screen: NonNullable<VoiceManager['screen']>): Promise<void> {
    const stillMine = () => this.screen === screen;
    try {
      const session = await this.connectSfu();
      const [video] = screen.stream.getVideoTracks();
      const [audio] = screen.stream.getAudioTracks();
      if (!session || !video || !stillMine()) throw new Error(session ? 'a transmissão acabou' : 'sem conexão com o servidor de mídia');
      await session.publishScreen(video, audio ?? null, this.sfuPublishOptions(screen, video));
      if (!stillMine()) {
        void session.unpublishScreen();
        return;
      }
      // A janela foi trocada enquanto publicava: a faixa publicada já parou, então publica a nova.
      const [current] = screen.stream.getVideoTracks();
      if (current && current !== video) {
        await session.replaceScreen(current, screen.stream.getAudioTracks()[0] ?? null, this.sfuPublishOptions(screen, current));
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

  /** As opções da tela para as contas do tamanho da imagem: o upload é o que a internet comporta agora, não só o escolhido. */
  private sizingOptions(screen: NonNullable<VoiceManager['screen']>): SizingOptions {
    return { ...screen.options, uploadMbps: screen.adapt.mbps };
  }

  /**
   * Como a tela sai pelo servidor de mídia (camada de cima e camadas extras), para o tamanho que a captura tem agora. Com camadas
   * já publicadas (`published`), a de cima não encolhe até ficar do tamanho da maior camada extra.
   */
  private sfuPlan(options: SizingOptions, video: MediaStreamTrack | undefined, published?: ScreenSfuPlan): ScreenSfuPlan {
    const { width = 0, height = 0 } = video?.getSettings() ?? {};
    const plan = screenSfuPlan(options, options.priority, width, height);
    return { ...plan, scale: clampTopScale(plan.scale, published ?? null) };
  }

  private sfuPublishOptions(screen: NonNullable<VoiceManager['screen']>, video: MediaStreamTrack | undefined): ScreenPublishOptions {
    const options = screen.options;
    const plan = this.sfuPlan(this.sizingOptions(screen), video);
    screen.publishedPlan = plan;
    return {
      plan,
      maxFramerate: options.frameRate,
      priority: options.priority,
      codec: options.codec === 'h264' && supportsH264() ? 'h264' : 'vp8',
    };
  }

  /** Entra (uma vez por chamada) na sala do servidor de mídia; `null` se ele não responde. */
  private connectSfu(): Promise<SfuSession | null> {
    if (this.sfuSession) return Promise.resolve(this.sfuSession);
    this.sfuConnecting ??= (async () => {
      try {
        const res = await this.socket.timeout(ACK_TIMEOUT_MS).emitWithAck('sfu:token');
        if (!res.ok) throw new Error(res.error);
        const { SfuSession } = await import('./sfu');
        const session = await SfuSession.connect(res.data, {
          rtcConfig: { iceServers: this.iceServers, iceTransportPolicy: this.iceTransportPolicy },
          onScreen: (userId, stream) => this.setRemoteScreen('sfu', userId, stream),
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
    if (this.sfuInterruptedForViewing) {
      this.sfuInterruptedForViewing = false;
      for (const userId of new Set([...this.remoteScreens.sfu.keys(), ...this.remoteScreens.p2p.keys()])) this.showBestScreen(userId);
    }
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
    this.sfuInterruptedForViewing = interrupted;
    for (const userId of new Set([...this.remoteScreens.sfu.keys(), ...this.remoteScreens.p2p.keys()])) this.showBestScreen(userId);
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

  /**
   * A tela de alguém chega pelo servidor de mídia, pela malha P2P ou pelas duas (numa troca de uma para
   * a outra). Quem vê só recebe uma: a do servidor de mídia, se existe, senão a da malha.
   */
  private setRemoteScreen(source: 'sfu' | 'p2p', userId: Id, stream: MediaStream | null): void {
    const sources = this.remoteScreens[source];
    if (stream) sources.set(userId, stream);
    else sources.delete(userId);
    this.showBestScreen(userId);
  }

  private showBestScreen(userId: Id): void {
    // Com o servidor de mídia fora do ar o que ele mostra está congelado: vale a malha, se ela tem imagem.
    const fromSfu = this.sfuInterruptedForViewing ? undefined : this.remoteScreens.sfu.get(userId);
    const best = fromSfu ?? this.remoteScreens.p2p.get(userId) ?? null;
    if ((this.shownScreens.get(userId) ?? null) === best) return;
    if (best) this.shownScreens.set(userId, best);
    else this.shownScreens.delete(userId);
    this.events.onRemoteScreen?.(userId, best);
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
    const sizing = this.screen ? this.sizingOptions(this.screen) : null;
    // Pelo servidor de mídia (ou a caminho dele), a malha P2P não manda a tela a ninguém.
    const direct = (this.screen?.transport ?? 'p2p') === 'p2p';
    const p2pViewers = direct ? this.screenViewers : new Set<Id>();
    const viewers = [...this.peers.keys()].filter((id) => p2pViewers.has(id)).length;
    // Na malha o upload se divide entre os espectadores; no servidor de mídia sai uma cópia só (com suas camadas extras).
    const plan = sizing && !direct ? this.sfuPlan(sizing, video ?? undefined, this.screen?.publishedPlan) : null;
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
      this.sendTrack(peer, 'screenVideo', watching ? video : null, this.screenCarrier, encodings);
      if (watching && options) this.preferScreenCodec(peer, options.codec);
      this.sendTrack(peer, 'screenAudio', watching ? audio : null, this.screenCarrier, []);
    }
    const sender = this.screen?.transport === 'sfu' ? this.sfuSession?.videoSender : null;
    if (sender && encodings.length && options) {
      // Com camadas extras (simulcast) a de cima é a última: as de baixo o LiveKit já deixou como devem ser.
      void this.updateEncoding(sender, encodings[0], options.priority === 'sharp' ? 'maintain-resolution' : 'maintain-framerate', 'top');
    }
  }

  /**
   * Põe a faixa no transceptor da vaga (criando-o na primeira vez, o que
   * renegocia) ou tira com `null`, sem renegociar.
   */
  private sendTrack(
    peer: Peer,
    slot: Slot,
    track: MediaStreamTrack | null,
    carrier: MediaStream,
    encodings: RTCRtpEncodingParameters[],
  ): void {
    const transceiver = peer[slot];
    if (!transceiver) {
      if (!track) return;
      peer[slot] = peer.pc.addTransceiver(track, { direction: 'sendonly', streams: [carrier], sendEncodings: encodings });
      return;
    }
    void transceiver.sender.replaceTrack(track).catch((err: unknown) => console.warn('[voz] replaceTrack', err));
    if (track && encodings.length) void this.updateEncoding(transceiver.sender, encodings[0]);
  }

  /**
   * Pela malha P2P o navegador escolhe o codec sozinho; aqui a escolha da pessoa (placa de vídeo = H.264 nos perfis que a
   * placa codifica, processador = VP8) vai na frente da lista, e a negociação a respeita. Se a vaga já existia com outra
   * escolha, renegocia para valer.
   */
  private preferScreenCodec(peer: Peer, codec: ScreenShareOptions['codec']): void {
    const transceiver = peer.screenVideo;
    if (!transceiver || peer.screenCodec === codec) return;
    const changed = peer.screenCodec !== null;
    peer.screenCodec = codec;
    try {
      const ordered = codecOrderFor(RTCRtpSender.getCapabilities?.('video')?.codecs ?? [], codec);
      if (ordered) transceiver.setCodecPreferences(ordered);
      if (changed) void (peer.pc.onnegotiationneeded as ((event: Event) => unknown) | null)?.(new Event('negotiationneeded'));
    } catch (err) {
      console.warn('[voz] não deu para preferir o codec escolhido', err);
    }
  }

  private async updateEncoding(
    sender: RTCRtpSender,
    encoding: RTCRtpEncodingParameters,
    degradationPreference?: RTCDegradationPreference,
    layer: 'first' | 'top' = 'first',
  ): Promise<void> {
    const params = sender.getParameters();
    if (!params.encodings?.length) return;
    if (degradationPreference) params.degradationPreference = degradationPreference;
    const target = params.encodings[layer === 'top' ? params.encodings.length - 1 : 0];
    target.maxBitrate = encoding.maxBitrate;
    target.maxFramerate = encoding.maxFramerate;
    if (encoding.scaleResolutionDownBy !== undefined) target.scaleResolutionDownBy = encoding.scaleResolutionDownBy;
    await sender.setParameters(params).catch((err: unknown) => console.warn('[voz] setParameters', err));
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
      lossPercent: stats.lossPercent,
      availableKbps: stats.availableKbps,
    });
    if (changed) this.applyScreenViewers();
  }

  // ── Estatísticas da transmissão ────────────────────────────────────────────

  /** Última leitura de bytes e quadros, para calcular por segundo. */
  private readonly statSamples = new Map<string, { at: number; bytes: number; frames: number }>();

  /**
   * Como a transmissão de `userId` está indo, lida das estatísticas do WebRTC: a sua (o que sai,
   * somado entre os espectadores) ou a de quem você assiste (o que chega). `null` se não há nada.
   * Os valores por segundo vêm da diferença para a leitura anterior, então chame a cada segundo.
   */
  async screenStats(userId: Id): Promise<StreamStats | null> {
    return userId === this.selfId ? this.sendingStats() : this.receivingStats(userId);
  }

  private rate(key: string, bytes: number, frames: number): { kbps: number; fps: number } {
    const at = performance.now();
    const before = this.statSamples.get(key);
    this.statSamples.set(key, { at, bytes, frames });
    if (!before || at <= before.at) return { kbps: 0, fps: 0 };
    const seconds = (at - before.at) / 1000;
    return { kbps: Math.max(0, ((bytes - before.bytes) * 8) / 1000 / seconds), fps: Math.max(0, (frames - before.frames) / seconds) };
  }

  /** Janelas de leituras de um contador que só cresce, para saber quanto ele subiu nos últimos segundos. */
  private readonly counterWindows = new Map<string, { at: number; value: number }[]>();

  private recentIncrease(key: string, value: number, windowMs = 30_000): number {
    const now = performance.now();
    const window = this.counterWindows.get(key) ?? [];
    window.push({ at: now, value });
    while (window.length > 1 && now - window[1].at >= windowMs) window.shift();
    this.counterWindows.set(key, window);
    return Math.max(0, value - window[0].value);
  }

  private async receivingStats(userId: Id): Promise<StreamStats | null> {
    // Pelo servidor de mídia a imagem não vem da conexão com a pessoa, mas da conexão com o servidor.
    const sfuReceiver = this.sfuInterruptedForViewing ? null : (this.sfuSession?.receiverFor(userId) ?? null);
    const peer = this.peers.get(userId);
    const screenId = peer?.remoteMedia?.screen;
    const track = screenId ? peer?.remoteVideo.get(screenId)?.getVideoTracks()[0] : undefined;
    const receiver = sfuReceiver ?? (track && peer?.pc.getReceivers().find((r) => r.track === track));
    if (!receiver || (!sfuReceiver && !peer)) return null;

    const report = await receiver.getStats();
    const all = sfuReceiver || !peer ? report : await peer.pc.getStats();
    let inbound: Record<string, unknown> | undefined;
    report.forEach((stat) => {
      if (stat.type === 'inbound-rtp' && stat.kind === 'video') inbound = stat;
    });
    if (!inbound) return null;
    const received = Number(inbound['packetsReceived'] ?? 0);
    const lost = Number(inbound['packetsLost'] ?? 0);
    const { kbps, fps } = this.rate(`in:${userId}`, Number(inbound['bytesReceived'] ?? 0), Number(inbound['framesDecoded'] ?? 0));
    return {
      role: 'receiving',
      width: Number(inbound['frameWidth'] ?? 0),
      height: Number(inbound['frameHeight'] ?? 0),
      fps,
      kbps,
      lossPercent: received + lost > 0 ? (lost / (received + lost)) * 100 : 0,
      rttMs: currentRoundTrip(all),
      codec: codecName(report, inbound['codecId']),
      limit: null,
      viewers: 0,
      via: sfuReceiver ? 'sfu' : 'p2p',
      encoder: null,
      capKbps: null,
      availableKbps: null,
      captureFps: null,
      targetFps: null,
      wantedEncoder: null,
      captureSize: null,
      captureSurface: null,
      scaleDown: null,
      layers: null,
      autoUpload: null,
      freezes: this.recentIncrease(`freeze:${userId}`, Number(inbound['freezeCount'] ?? 0)),
    };
  }

  /**
   * `quiet` lê sem mexer nas amostras de taxa (quadros e bits por segundo ficam em zero): é a leitura do ajuste automático, que não
   * pode encurtar a janela de medida do painel de estatísticas nem ser encurtada por ele.
   */
  private async sendingStats(quiet = false): Promise<StreamStats | null> {
    if (!this.screen) return null;
    let width = 0;
    let height = 0;
    let fps = 0;
    let kbps = 0;
    let loss = 0;
    let rtt: number | null = null;
    let codec: string | null = null;
    let encoder: StreamStats['encoder'] = null;
    let worst = 0; // índice em `limits`: o pior limite entre os espectadores
    let viewers = 0;
    let available: number | null = null; // a menor estimativa da rede entre os caminhos
    let captureFps: number | null = null; // da captura da tela (a mesma para todos os caminhos)
    let captureSize: StreamStats['captureSize'] = null;
    let scaleDown: number | null = null;
    let layers: { heights: number[]; paused: number } | null = null;
    const limits = ['none', 'other', 'bandwidth', 'cpu'] as const;

    // Pelo servidor de mídia há um emissor só; pela malha, um por espectador.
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

    for (const { key, sender } of senders) {
      const report = await sender.getStats();
      // Com simulcast há uma linha por camada (e por camada também o retorno de quem recebe); sem, uma só.
      const outbounds: Record<string, unknown>[] = [];
      const remotes: Record<string, unknown>[] = [];
      report.forEach((stat) => {
        if (stat.type === 'outbound-rtp' && stat.kind === 'video') outbounds.push(stat);
        if (stat.type === 'remote-inbound-rtp' && stat.kind === 'video') remotes.push(stat);
        // A fonte de mídia é a própria faixa da captura: o que ela entrega, antes de o codificador receber.
        if (stat.type === 'media-source' && stat.kind === 'video' && Number.isFinite(stat.framesPerSecond)) {
          captureFps = Math.max(captureFps ?? 0, Number(stat.framesPerSecond));
        }
        if (stat.type === 'media-source' && stat.kind === 'video' && Number(stat['width']) > 0 && Number(stat['height']) > 0) {
          captureSize = { width: Number(stat['width']), height: Number(stat['height']) };
        }
      });
      // A escala que está valendo no emissor (a pedida por nós, a do LiveKit ou a que o navegador pôs sozinho): a da camada de
      // cima, que é a última quando há simulcast.
      const encodingList = sender.getParameters().encodings ?? [];
      const applied = Number(encodingList[encodingList.length - 1]?.scaleResolutionDownBy ?? 1);
      if (Number.isFinite(applied)) scaleDown = Math.max(scaleDown ?? 1, applied);
      // Camadas que o servidor de mídia pausou (ninguém recebe) ficam de fora, para não somarem imagem parada.
      const live = outbounds.filter((stat) => stat['active'] !== false);
      if (outbounds.length > 1) {
        layers = {
          heights: live.map((stat) => Number(stat['frameHeight'] ?? 0)).filter((h) => h > 0).sort((a, b) => b - a),
          paused: outbounds.length - live.length,
        };
      }
      if (live.length === 0) continue;
      viewers++;
      let topOutbound = live[0];
      for (const outbound of live) {
        const rate = quiet
          ? { kbps: 0, fps: 0 }
          : this.rate(`${key}:${String(outbound['ssrc'] ?? '')}`, Number(outbound['bytesSent'] ?? 0), Number(outbound['framesEncoded'] ?? 0));
        kbps += rate.kbps;
        fps = Math.max(fps, rate.fps);
        width = Math.max(width, Number(outbound['frameWidth'] ?? 0));
        height = Math.max(height, Number(outbound['frameHeight'] ?? 0));
        if (Number(outbound['frameWidth'] ?? 0) > Number(topOutbound['frameWidth'] ?? 0)) topOutbound = outbound;
        const reason = String(outbound['qualityLimitationReason'] ?? 'none');
        worst = Math.max(worst, reason === 'none' ? 0 : reason === 'cpu' ? 3 : reason === 'bandwidth' ? 2 : 1);
        const remote = remotes.find((stat) => stat['ssrc'] === outbound['ssrc']) ?? (remotes.length === 1 ? remotes[0] : undefined);
        if (remote) {
          const sent = Number(outbound['packetsSent'] ?? 0);
          const lost = Number(remote['packetsLost'] ?? 0);
          if (sent > 0) loss = Math.max(loss, (Math.max(0, lost) / sent) * 100);
          const round = Number(remote['roundTripTime'] ?? NaN);
          if (Number.isFinite(round)) rtt = Math.max(rtt ?? 0, round * 1000);
        }
      }
      codec ??= codecName(report, topOutbound['codecId']);
      encoder ??= encoderKindOf(topOutbound);
      const estimate = availableOutgoing(report);
      if (estimate !== null) available = Math.min(available ?? estimate, estimate);
    }
    // No servidor de mídia o emissor é um só, então quem assiste vem da lista da sala.
    if (via === 'sfu' && viewers > 0) viewers = [...this.screenViewers].filter((id) => id !== this.selfId).length;
    // Pelo servidor de mídia o teto é o da camada de cima (as camadas extras saem do mesmo upload, já descontadas).
    const sizing = this.sizingOptions(this.screen);
    const capBitrate = via === 'sfu' ? this.sfuPlan(sizing, this.screen.stream.getVideoTracks()[0], this.screen.publishedPlan).bitrate : viewerBitrate(sizing, viewers, via);
    const capKbps = viewers > 0 ? capBitrate / 1000 : null;
    return {
      role: 'sending',
      width,
      height,
      fps,
      kbps,
      lossPercent: loss,
      rttMs: rtt,
      codec,
      limit: limits[worst],
      viewers,
      via,
      encoder,
      capKbps,
      availableKbps: available,
      captureFps,
      targetFps: this.screen.options.frameRate,
      wantedEncoder: this.screen.options.codec === 'h264' && supportsH264() ? 'hardware' : 'software',
      captureSize,
      captureSurface: surfaceOf(this.screen.stream.getVideoTracks()[0]),
      scaleDown,
      layers,
      autoUpload: this.screen.adapt.reduced ? { mbps: this.screen.adapt.mbps, chosenMbps: this.screen.options.uploadMbps } : null,
      freezes: 0,
    };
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
      this.sendTrack(peer, 'cameraVideo', track, this.cameraCarrier, [{ maxBitrate: CAMERA_MAX_BITRATE }]);
    }
  }

  // ── Conexões ───────────────────────────────────────────────────────────────

  private createPeer(peerId: Id): Peer {
    const pc = new RTCPeerConnection({ iceServers: this.iceServers, iceTransportPolicy: this.iceTransportPolicy });
    const peer: Peer = {
      pc,
      recovery: new IceRecovery(() => pc.restartIce()),
      // Regra fixa e igual dos dois lados: o menor id cede numa colisão.
      polite: (this.selfId ?? '') < peerId,
      makingOffer: false,
      ignoreOffer: false,
      voice: null,
      sending: false,
      remoteMedia: null,
      remoteVideo: new Map(),
      screenVideo: null,
      screenAudio: null,
      cameraVideo: null,
      screenCodec: null,
    };
    this.peers.set(peerId, peer);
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
    pc.ontrack = ({ track, streams: [remote] }) => {
      if (!remote) return;
      if (track.kind === 'video') {
        peer.remoteVideo.set(remote.id, remote);
        this.announceVideo(peerId, peer);
        return;
      }
      // Áudio que não é da tela é o microfone (o som da tela toca pelo <video> de quem assiste).
      if (remote.id !== peer.remoteMedia?.screen && this.playback) {
        peer.voice?.close();
        const voice = new RemoteVoice(this.playback, remote, this.prefs.userVolumes[peerId] ?? DEFAULT_USER_VOLUME, this.prefs, !this.events.isBot?.(peerId));
        voice.output.muted = this.deafened;
        voice.setOutput(this.prefs);
        peer.voice = voice;
        this.detector.watch(peerId, remote);
        voice.output.play().catch(() => {
          // O navegador pode bloquear autoplay; o clique em "entrar" normalmente libera.
        });
      }
    };
    // Troca de Wi-Fi para 4G e quedas curtas: reinicia o ICE sem esperar a conexão desistir sozinha.
    pc.onconnectionstatechange = () => peer.recovery.update(pc.connectionState);
    return peer;
  }

  // ── Qualidade da conexão ──────────────────────────────────────────────────

  /** Lê as estatísticas de cada conexão de voz e avisa a qualidade, quando ela muda. */
  private async measureQuality(): Promise<void> {
    const selfId = this.selfId;
    if (this.measuring || !selfId) return;
    this.measuring = true;
    try {
      const quality: Record<Id, ConnectionQuality> = {};
      for (const [peerId, peer] of [...this.peers]) {
        // O bot de música é um programa no servidor: a conexão dele não diz nada sobre a internet de ninguém.
        if (this.events.isBot?.(peerId)) continue;
        const state = peer.pc.connectionState;
        if (state === 'disconnected' || state === 'failed') {
          quality[peerId] = { level: 'poor', rttMs: null, lossPercent: null, jitterMs: null };
          continue;
        }
        if (state !== 'connected') continue;
        const sample = audioSample(await peer.pc.getStats());
        if (!sample || !this.peers.has(peerId)) continue;
        const history = this.qualitySamples.get(peerId) ?? [];
        history.push(sample);
        history.splice(0, history.length - 10);
        this.qualitySamples.set(peerId, history);
        const assessed = assess(history);
        if (assessed) quality[peerId] = assessed;
      }
      const own = ownLevel(Object.values(quality).map((q) => q.level));
      if (own) quality[selfId] = { level: own, rttMs: null, lossPercent: null, jitterMs: null };
      // Se você saiu da chamada enquanto lia as estatísticas, esta leitura já não vale.
      if (this.selfId === selfId) this.publishQuality(quality);
    } catch (err) {
      console.warn('[voz] falha ao medir a conexão', err);
    } finally {
      this.measuring = false;
    }
  }

  private publishQuality(quality: Record<Id, ConnectionQuality>): void {
    // Só avisa quando algo muda (a tela não precisa refazer-se a cada leitura igual).
    if (JSON.stringify(quality) === JSON.stringify(this.published)) return;
    this.published = quality;
    this.events.onQuality?.(quality);
  }

  /** Avisa os vídeos recebidos cuja origem (câmera ou tela) já é conhecida. */
  private announceVideo(peerId: Id, peer: Peer): void {
    const media = peer.remoteMedia;
    if (!media) return;
    for (const [id, stream] of peer.remoteVideo) {
      if (id === media.camera) this.events.onRemoteCamera?.(peerId, stream);
      else if (id === media.screen) this.setRemoteScreen('p2p', peerId, stream);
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
    return withVideoStartBitrate(sdp, startBitrateKbps(viewerBitrate(this.sizingOptions(screen), viewers, 'p2p')));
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
    this.qualitySamples.delete(peerId);
    this.setRemoteScreen('p2p', peerId, null);
    this.events.onRemoteCamera?.(peerId, null);
  }
}

export function describeMediaError(err: unknown): string {
  if (err instanceof DOMException) {
    if (err.name === 'NotAllowedError') return 'Permissão do microfone negada pelo navegador.';
    if (err.name === 'NotFoundError') return 'Nenhum microfone encontrado.';
    if (err.name === 'NotReadableError') return 'O microfone está em uso por outro programa.';
  }
  return err instanceof Error ? err.message : 'Não foi possível entrar na chamada.';
}

export function describeCameraError(err: unknown): string {
  if (err instanceof DOMException) {
    if (err.name === 'NotAllowedError') return 'Permissão da câmera negada pelo navegador.';
    if (err.name === 'NotFoundError') return 'Nenhuma câmera encontrada.';
    if (err.name === 'NotReadableError') return 'A câmera está em uso por outro programa.';
  }
  return err instanceof Error ? err.message : 'Não foi possível ligar a câmera.';
}

/** Mensagem para falhas do seletor de tela; `null` quando a pessoa só cancelou. */
export function describeScreenError(err: unknown): string | null {
  if (err instanceof DOMException) {
    if (err.name === 'NotAllowedError' || err.name === 'AbortError') return null;
    if (err.name === 'NotReadableError') return 'O navegador não conseguiu capturar essa tela.';
    if (err.name === 'NotSupportedError') return 'Este navegador não compartilha a tela.';
  }
  return err instanceof Error ? err.message : 'Não foi possível compartilhar a tela.';
}
