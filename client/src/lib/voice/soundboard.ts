// Os sons do quadro de som: tocam junto com o microfone, para a chamada toda.

import type { Id } from '@shared/models';
import type { MicPipeline } from './microphone';

/** Quanto do volume de um som do quadro volta para quem o toca. */
const OWN_SOUND_LEVEL = 0.8;

/** O que o quadro de som precisa saber da chamada. */
export interface SoundBoardHost {
  /** O microfone da chamada atual; `null` fora dela. */
  mic: () => MicPipeline | null;
  inCall: () => boolean;
  deafened: () => boolean;
  /** Começou ou terminou um som: o microfone precisa abrir ou fechar. */
  changed: () => void;
}

export class SoundBoard {
  /** Quantos sons estão tocando. */
  private count = 0;
  private readonly cache = new Map<Id, AudioBuffer>();
  private readonly stops = new Set<() => void>();

  constructor(private readonly host: SoundBoardHost) {}

  get playing(): number {
    return this.count;
  }

  /**
   * Toca um som do quadro de som para a chamada toda, inclusive para você. `load` busca os bytes na primeira vez;
   * depois o som decodificado fica guardado. Resolve quando o som começa a tocar. `maxSeconds` corta os mais longos.
   */
  async play(id: Id, load: () => Promise<ArrayBuffer>, volume: number, maxSeconds?: number): Promise<void> {
    const mic = this.host.mic();
    if (!mic || !this.host.inCall()) throw new Error('Entre em um canal de voz para usar o quadro de som.');
    if (this.host.deafened()) throw new Error('Ative o som para usar o quadro de som.');
    let buffer = this.cache.get(id);
    if (!buffer) {
      buffer = await mic.decode(await load());
      // Sons longos decodificados ocupam muita memória (um minuto estéreo são uns 23 MB): o limite é pelo tamanho decodificado.
      const bytesOf = (b: AudioBuffer) => b.length * b.numberOfChannels * 4;
      let held = 0;
      for (const cached of this.cache.values()) held += bytesOf(cached);
      while (this.cache.size > 0 && held + bytesOf(buffer) > 200 * 1024 * 1024) {
        const oldest = this.cache.keys().next().value!;
        held -= bytesOf(this.cache.get(oldest)!);
        this.cache.delete(oldest);
      }
      this.cache.set(id, buffer);
    }
    if (this.host.mic() !== mic) return; // saiu da chamada enquanto o som carregava
    this.count++;
    this.host.changed();
    const stop = mic.playClip(buffer, volume, this.host.deafened() ? 0 : OWN_SOUND_LEVEL, () => {
      this.stops.delete(stop);
      this.count = Math.max(0, this.count - 1);
      if (this.host.mic() === mic) this.host.changed();
    }, maxSeconds);
    this.stops.add(stop);
  }

  /** Corta os sons que estão tocando. */
  stop(): void {
    for (const stop of [...this.stops]) stop();
  }

  /** Fim da chamada: esquece os sons guardados. */
  reset(): void {
    this.count = 0;
    this.cache.clear();
  }
}
