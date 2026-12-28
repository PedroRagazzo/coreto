import type { Id } from '@shared/models';

/** Volume (RMS, 0–1) acima do qual conta como fala. */
const SPEAKING_THRESHOLD = 0.02;
/** Depois do último som alto, continua "falando" por este tempo, para o anel não piscar entre palavras. */
const SPEAKING_HOLD_MS = 300;
const SPEAKING_POLL_MS = 100;

interface Meter {
  /** O volume (RMS, 0–1) agora. */
  read: () => number;
  close: () => void;
  lastLoudAt: number;
}

/**
 * O volume de quem fala, lido do próprio pacote de áudio (o emissor o escreve em cada um): não decodifica nem processa nada.
 * Sem pacote novo desde a última leitura, é silêncio.
 */
export function receiverLevel(receiver: RTCRtpReceiver): () => number {
  let last = -1;
  return () => {
    const [source] = receiver.getSynchronizationSources();
    if (!source || source.rtpTimestamp === last) return 0;
    last = source.rtpTimestamp;
    return source.audioLevel ?? 0;
  };
}

/** Mede o volume de vários fluxos de áudio e avisa quando o conjunto de quem fala muda. */
export class SpeakingDetector {
  private context: AudioContext | null = null;
  private readonly meters = new Map<Id, Meter>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private speaking = new Set<Id>();

  constructor(private readonly onChange: (speaking: Set<Id>) => void) {}

  /** Mede um fluxo pelo Web Audio, ou por uma função que já sabe o volume (mais barato; ver `receiverLevel`). */
  watch(id: Id, stream: MediaStream | (() => number)): void {
    this.unwatch(id);
    this.meters.set(id, typeof stream === 'function' ? { read: stream, close: () => {}, lastLoudAt: 0 } : this.analyse(stream));
    this.timer ??= setInterval(() => this.poll(), SPEAKING_POLL_MS);
  }

  private analyse(stream: MediaStream): Meter {
    this.context ??= new AudioContext();
    void this.context.resume();
    const source = this.context.createMediaStreamSource(stream);
    const analyser = this.context.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser); // só mede: não liga na saída, o som toca pelo <audio>
    const samples = new Float32Array(analyser.fftSize);
    return {
      read: () => {
        analyser.getFloatTimeDomainData(samples);
        let sum = 0;
        for (const sample of samples) sum += sample * sample;
        return Math.sqrt(sum / samples.length);
      },
      close: () => source.disconnect(),
      lastLoudAt: 0,
    };
  }

  unwatch(id: Id): void {
    const meter = this.meters.get(id);
    if (!meter) return;
    meter.close();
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
      if (meter.read() > SPEAKING_THRESHOLD) meter.lastLoudAt = now;
      if (now - meter.lastLoudAt < SPEAKING_HOLD_MS) speaking.add(id);
    }
    const changed = speaking.size !== this.speaking.size || [...speaking].some((id) => !this.speaking.has(id));
    this.speaking = speaking;
    if (changed) this.onChange(speaking);
  }
}
