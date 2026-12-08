import { initialLeveler, levelerStep, LIMIT_HEADROOM, rmsDb, softLimitCurve, type LevelerState } from '@shared/voice-level';
import type { UserVolume, VoicePrefs } from '../settings';
import { dbToLinear } from './decibels';

/** De quanto em quanto tempo o nivelador mede o nível da fala de cada pessoa (ms). */
const LEVELER_POLL_MS = 100;

/**
 * A voz de alguém: o fluxo recebido passa por um ganho (o volume dessa pessoa, só
 * seu, de 0 a 200%) antes de tocar. Quem toca é `output`, que continua valendo para
 * a saída de áudio escolhida, o volume geral e o "ensurdecer".
 */
export class RemoteVoice {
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

/** Saída de áudio escolhida (onde o navegador permite) e volume. */
export function applyOutput(element: HTMLMediaElement, prefs: VoicePrefs, volume = prefs.outputVolume): void {
  // O elemento só aceita 0 a 1; o que passa de 100% do volume geral é ganho do `RemoteVoice`.
  element.volume = Math.min(1, Math.max(0, volume));
  if ('setSinkId' in element) {
    void element.setSinkId(prefs.outputDeviceId ?? '').catch((err: unknown) => console.warn('[voz] setSinkId', err));
  }
}
