// Resolução adaptável da transmissão de tela. O tamanho da imagem sai de uma conta (stream-quality.ts) que parte do upload que
// a pessoa escolheu (5, 10, 20 ou 50 Mbps), mas a internet de verdade muda: quem escolheu 20 pode ter 4, e cair no meio da
// transmissão. O `UploadGovernor` olha como a transmissão está indo e ajusta esse upload para baixo quando a internet não dá
// conta (a imagem encolhe em vez de virar blocos) e para cima, aos poucos, quando ela melhora. Nunca passa do que a pessoa escolheu.

import type { ScreenSfuPlan } from './stream-quality.js';

/** O que uma leitura da transmissão (a cada ~3 s) diz sobre a internet de quem transmite. */
export interface UploadSample {
  /** Alguém está recebendo a imagem? Sem espectador não há o que medir. */
  sending: boolean;
  /** O navegador diz que a internet (e não o computador) limita a qualidade. */
  limitedByBandwidth: boolean;
  /** O navegador diz que é o computador que limita a qualidade. */
  limitedByCpu: boolean;
  /** Perda de pacotes no envio, em %. */
  lossPercent: number;
  /** Quanto a rede estima comportar até o destino, em kbps (`null` se o navegador não diz). */
  availableKbps: number | null;
}

/** Leituras iniciais ignoradas: a estimativa de rede do WebRTC começa baixa e sobe aos poucos, e isso não é internet fraca. */
const WARMUP_TICKS = 5;
/** Leituras ruins seguidas para reduzir (≈ 6 s): uma só é um soluço. */
const DOWN_TICKS = 2;
/** Leituras boas seguidas para tentar subir (≈ 20 s), e até quanto isso cresce quando subir faz o problema voltar. */
const UP_TICKS = 7;
const MAX_UP_TICKS = 56;
const UP_STEP = 1.25;
/** Perda a partir da qual a leitura é ruim, e abaixo da qual é boa (entre as duas, não conta para nada). */
const BAD_LOSS_PERCENT = 5;
const GOOD_LOSS_PERCENT = 1;
/** A transmissão usa 70% do upload e a estimativa da rede é do total que cabe: com folga para a voz, o upload equivale a 1,2× ela. */
const ESTIMATE_TO_UPLOAD = 1.2;
/** Folga na comparação com a estimativa de rede, para o arredondamento não fazer o mesmo valor parecer "acima". */
const FIT_TOLERANCE = 1.02;
/** Abaixo disto a imagem já é só blocos, e o piso do bitrate (MIN_VIEWER_BITRATE) segura o resto. */
const MIN_UPLOAD_MBPS = 1;

export class UploadGovernor {
  private current: number;
  private ticks = 0;
  private bad = 0;
  private good = 0;
  private upTicks = UP_TICKS;
  private raisedSinceDrop = false;

  constructor(private readonly chosenMbps: number) {
    this.current = chosenMbps;
  }

  /** O upload a usar nas contas do tamanho da imagem. */
  get mbps(): number {
    return this.current;
  }

  /** O upload está abaixo do que a pessoa escolheu? */
  get reduced(): boolean {
    return this.current < this.chosenMbps - 1e-9;
  }

  /** A transmissão mudou de caminho (malha ↔ servidor de mídia): volta ao escolhido e ao aquecimento. */
  restart(): void {
    this.current = this.chosenMbps;
    this.ticks = 0;
    this.bad = 0;
    this.good = 0;
    this.upTicks = UP_TICKS;
    this.raisedSinceDrop = false;
  }

  /** Uma leitura. Devolve `true` se o upload a usar mudou (aí é hora de refazer as contas e reaplicar o tamanho). */
  observe(sample: UploadSample): boolean {
    this.ticks++;
    if (this.ticks <= WARMUP_TICKS) return false;
    if (!sample.sending) {
      this.bad = 0;
      this.good = 0;
      return false;
    }
    // O aviso de internet limitada só vale enquanto o upload das contas ainda passa do que a estimativa de rede comporta: o navegador
    // demora a soltar o aviso depois que a imagem já encolheu, e reduzir por ele de novo levaria tudo ao piso.
    const exceedsEstimate = sample.availableKbps === null || this.current > (sample.availableKbps / 1000) * ESTIMATE_TO_UPLOAD * FIT_TOLERANCE;
    const bad = (sample.limitedByBandwidth && exceedsEstimate) || sample.lossPercent > BAD_LOSS_PERCENT;
    // Com o computador no limite a leitura não é boa: subir aumentaria a imagem e o trabalho do codificador. Também não é ruim:
    // o upload não é o problema, e o próprio navegador já reduz quadros ou tamanho (`degradationPreference`).
    const good = !sample.limitedByBandwidth && !sample.limitedByCpu && sample.lossPercent < GOOD_LOSS_PERCENT;
    this.bad = bad ? this.bad + 1 : 0;
    this.good = good ? this.good + 1 : 0;

    if (this.bad >= DOWN_TICKS) {
      this.bad = 0;
      this.good = 0;
      // Se subir fez o problema voltar, espera mais antes de tentar de novo.
      if (this.raisedSinceDrop) this.upTicks = Math.min(this.upTicks * 2, MAX_UP_TICKS);
      this.raisedSinceDrop = false;
      const factor = sample.limitedByBandwidth ? (sample.availableKbps === null ? 0.75 : 0.85) : 0.8;
      const byFactor = this.current * factor;
      const target = sample.availableKbps === null ? byFactor : Math.min(byFactor, (sample.availableKbps / 1000) * ESTIMATE_TO_UPLOAD);
      return this.set(target);
    }
    if (this.good >= this.upTicks && this.reduced) {
      this.good = 0;
      this.raisedSinceDrop = true;
      const changed = this.set(this.current * UP_STEP);
      if (!this.reduced) {
        this.upTicks = UP_TICKS;
        this.raisedSinceDrop = false;
      }
      return changed;
    }
    return false;
  }

  private set(mbps: number): boolean {
    const next = Math.min(this.chosenMbps, Math.max(MIN_UPLOAD_MBPS, mbps));
    if (Math.abs(next - this.current) < 1e-9) return false;
    this.current = next;
    return true;
  }
}

/** A camada de cima da imagem nunca encolhe até ficar do tamanho da maior camada extra: ela precisa ser pelo menos 25% maior. */
const TOP_OVER_EXTRA = 1.25;

/**
 * Com camadas extras (simulcast) já publicadas, quanto a camada de cima pode ser reduzida sem ficar do tamanho de uma delas
 * (aí o servidor de mídia não teria o que escolher). Passando disso, quem aperta é o próprio navegador, que pausa a camada de cima
 * quando a internet não dá. Sem camadas extras publicadas, não há limite. Só limita o aumento: nunca devolve menos que a escala
 * pedida nem muda uma escala que já era menor que o limite.
 */
export function clampTopScale(scale: number, published: ScreenSfuPlan | null): number {
  if (!published || published.layers.length === 0) return scale;
  const biggestExtra = Math.min(...published.layers.map((layer) => layer.scale));
  const limit = Math.max(published.scale, (published.scale * biggestExtra) / TOP_OVER_EXTRA);
  return Math.min(scale, limit);
}
