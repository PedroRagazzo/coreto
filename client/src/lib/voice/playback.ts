import { finalVolume, LIMIT_HEADROOM, softLimitCurve } from '@shared/voice-level';
import type { UserVolume, VoicePrefs } from '../settings';

/**
 * A voz de alguém: o fluxo recebido passa por um ganho (o volume dessa pessoa, só
 * seu, de 0 a 200%) antes de tocar. Quem toca é `output`, que continua valendo para
 * a saída de áudio escolhida, o volume geral e o "ensurdecer". Fora o volume, a voz toca como chegou.
 */
export class RemoteVoice {
  readonly output = new Audio();
  /** O Chrome só entrega o áudio remoto ao Web Audio se o fluxo também estiver ligado a um elemento. */
  private readonly keepAlive = new Audio();
  private readonly source: MediaStreamAudioSourceNode;
  private readonly gain: GainNode;
  private readonly destination: MediaStreamAudioDestinationNode;
  /** Começo e fim do limitador, que só entra no caminho quando há ganho extra. */
  private readonly limiterIn: GainNode;
  private readonly limiterOut: GainNode;
  private limiting: boolean | null = null;
  private user: UserVolume;
  /** A parte do volume geral acima de 100%: o elemento de áudio só vai até 1, o resto é ganho aqui. */
  private boost: number;

  constructor(
    private readonly context: AudioContext,
    remote: MediaStream,
    userVolume: UserVolume,
    prefs: Pick<VoicePrefs, 'outputVolume'>,
  ) {
    this.user = userVolume;
    this.boost = Math.max(1, prefs.outputVolume);
    this.keepAlive.muted = true;
    this.keepAlive.autoplay = true;
    this.keepAlive.srcObject = remote;
    void this.keepAlive.play().catch(() => {});
    this.source = context.createMediaStreamSource(remote);
    this.gain = context.createGain();
    this.gain.gain.value = this.level();
    // Limitador suave: o ganho extra (volume por pessoa e volume geral, até 200% cada) não estoura o som.
    this.limiterIn = context.createGain();
    this.limiterIn.gain.value = 1 / LIMIT_HEADROOM;
    const shaper = context.createWaveShaper();
    shaper.curve = softLimitCurve();
    shaper.oversample = 'none';
    this.limiterOut = context.createGain();
    this.limiterOut.gain.value = LIMIT_HEADROOM;
    this.limiterIn.connect(shaper).connect(this.limiterOut);
    this.destination = context.createMediaStreamDestination();
    this.source.connect(this.gain);
    this.route();
    this.output.autoplay = true;
    this.output.srcObject = this.destination.stream;
  }

  private level(): number {
    return (this.user.muted ? 0 : this.user.volume) * this.boost;
  }

  /** Até 100% a voz vai direto para a saída, sem nada no meio; acima disso, passa pelo limitador. */
  private route(): void {
    const limit = this.level() > 1;
    if (limit === this.limiting) return;
    this.limiting = limit;
    this.gain.disconnect();
    this.limiterOut.disconnect();
    if (limit) {
      this.gain.connect(this.limiterIn);
      this.limiterOut.connect(this.destination);
    } else {
      this.gain.connect(this.destination);
    }
  }

  private applyLevel(): void {
    this.route();
    this.gain.gain.setTargetAtTime(this.level(), this.context.currentTime, 0.03);
  }

  setUserVolume(user: UserVolume): void {
    this.user = user;
    this.applyLevel();
  }

  /** Saída de áudio, volume geral (até 100% no elemento; o que passa disso, até 200%, vira ganho). */
  setOutput(prefs: Pick<VoicePrefs, 'outputDeviceId' | 'outputVolume'>): void {
    applyOutput(this.output, prefs as VoicePrefs);
    this.boost = Math.max(1, prefs.outputVolume);
    this.applyLevel();
  }

  close(): void {
    this.source.disconnect();
    this.gain.disconnect();
    this.limiterIn.disconnect();
    this.limiterOut.disconnect();
    this.output.srcObject = null;
    this.keepAlive.srcObject = null;
  }
}

/**
 * A voz de alguém no modo leve: o elemento toca o fluxo recebido direto, sem passar pelo Web Audio (que custa processador por
 * pessoa, falando ou não). Só abaixa o volume; acima de 100% quem toca é o `RemoteVoice`.
 */
export class DirectVoice {
  readonly output = new Audio();

  constructor(
    remote: MediaStream,
    private user: UserVolume,
    private prefs: VoicePrefs,
  ) {
    this.output.autoplay = true;
    this.output.srcObject = remote;
  }

  setUserVolume(user: UserVolume): void {
    this.user = user;
    this.output.volume = this.level();
  }

  setOutput(prefs: VoicePrefs): void {
    this.prefs = prefs;
    applyOutput(this.output, prefs, this.level());
  }

  close(): void {
    this.output.srcObject = null;
  }

  private level(): number {
    return Math.min(1, finalVolume(this.user, this.prefs.outputVolume));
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
