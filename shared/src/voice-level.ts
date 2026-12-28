// O nivelador do som das transmissões (só com o volume acima de 100%) e o limitador suave que impede o ganho extra de
// estourar o som. As vozes não passam por nivelador nenhum: tocam como chegaram.
//
// O nivelador mede o nível do som e ajusta devagar o ganho para ele ficar perto de um nível comum. É lento de propósito:
// ajustar rápido demais faria o volume "respirar".

/** Constante de tempo (s) com que o nível do som é estimado. */
const LEVEL_TIME_CONSTANT_S = 1.5;
/** Velocidade para baixar o ganho (dB por segundo): mais rápida que a de subir. */
const CUT_RATE_DB_PER_S = 10;

/** Os números do nivelador: para onde leva o nível, até onde sobe e desce o ganho, e o quanto sobe por segundo. */
export interface LevelerParams {
  targetDb: number;
  floorDb: number;
  maxBoostDb: number;
  maxCutDb: number;
  boostRateDbPerS: number;
}

/** Acima de 100%, o volume de uma transmissão (o som dela costuma chegar mais baixo que a voz) passa a nivelar o som também. */
export const STREAM_LEVELER_BASE_DB = -20;

/**
 * O nivelador do som de uma transmissão (jogo, música) para um volume acima de 100%: quanto mais alto o volume, mais alto o
 * nível que ele busca e mais ganho ele pode dar. Em 100% (ou menos) não se usa: o som passa como chegou.
 */
export function streamLevelerParams(volume: number): LevelerParams {
  const extra = Math.max(0, volume - 1);
  return {
    targetDb: STREAM_LEVELER_BASE_DB + 6 * extra,
    floorDb: -55,
    maxBoostDb: 12 + 6 * extra,
    maxCutDb: -6,
    boostRateDbPerS: 6,
  };
}

export interface LevelerState {
  /** O nível do som estimado (dB); `null` até ouvir o primeiro som. */
  levelDb: number | null;
  /** O ganho atual (dB). */
  gainDb: number;
}

export const initialLeveler = (): LevelerState => ({ levelDb: null, gainDb: 0 });

/**
 * Um passo do nivelador. `rmsDb` é o nível medido agora, ANTES do ganho (para o ganho não realimentar a medida) e
 * `dt` o tempo desde o passo anterior (s). Em silêncio nada muda.
 */
export function levelerStep(state: LevelerState, rmsDb: number, dt: number, params: LevelerParams): LevelerState {
  if (!Number.isFinite(rmsDb) || rmsDb < params.floorDb || dt <= 0) return state;
  const alpha = 1 - Math.exp(-dt / LEVEL_TIME_CONSTANT_S);
  const levelDb = state.levelDb === null ? rmsDb : state.levelDb + (rmsDb - state.levelDb) * alpha;
  const wanted = Math.min(params.maxBoostDb, Math.max(params.maxCutDb, params.targetDb - levelDb));
  const rate = wanted < state.gainDb ? CUT_RATE_DB_PER_S : params.boostRateDbPerS;
  const move = Math.max(-rate * dt, Math.min(rate * dt, wanted - state.gainDb));
  return { levelDb, gainDb: state.gainDb + move };
}

/** Decibéis para ganho linear. */
export const dbToLinear = (db: number): number => 10 ** (db / 20);

/** Nível RMS de um bloco de amostras, em dB (-Infinity se for silêncio puro). */
export function rmsDb(samples: ArrayLike<number>): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i]! * samples[i]!;
  const rms = Math.sqrt(sum / Math.max(1, samples.length));
  return rms > 0 ? 20 * Math.log10(rms) : -Infinity;
}

// ── Limitador suave ──────────────────────────────────────────────────────────

/** Até onde o som passa intacto; acima disso a curva vai achatando, sem nunca passar de 1. */
const LIMIT_KNEE = 0.7;
/** Quantas vezes o sinal pode passar de 1 antes de achatar de vez (o ganho extra chega a 4×). */
export const LIMIT_HEADROOM = 4;

/** Curva do limitador: igual à entrada até 0,7 e depois achata suavemente rumo a 1 (nunca passa dele). */
export function softLimit(x: number): number {
  const a = Math.abs(x);
  if (a <= LIMIT_KNEE) return x;
  const room = 1 - LIMIT_KNEE;
  return Math.sign(x) * (LIMIT_KNEE + room * Math.tanh((a - LIMIT_KNEE) / room));
}

/**
 * A curva para um `WaveShaperNode`, que só vê entradas de -1 a 1: ela representa -4 a 4 (por isso o `LIMIT_HEADROOM`:
 * o som entra dividido por 4 e sai multiplicado por 4, e a parte que passa de 1 também é limitada).
 */
export function softLimitCurve(points = 4097): Float32Array<ArrayBuffer> {
  const curve = new Float32Array(points);
  for (let i = 0; i < points; i++) {
    const input = ((i / (points - 1)) * 2 - 1) * LIMIT_HEADROOM;
    curve[i] = softLimit(input) / LIMIT_HEADROOM;
  }
  return curve;
}

/** O volume final de uma pessoa: o que você escolheu para ela vezes o geral (1 = 100%). */
export const finalVolume = (user: { volume: number; muted: boolean }, outputVolume: number): number => (user.muted ? 0 : user.volume) * outputVolume;

/**
 * No modo leve a voz toca direto no elemento de áudio, sem o Web Audio. O elemento não passa de 100%: quem você aumentou
 * acima disso (nela ou no volume geral) continua pelo Web Audio, com o limitador.
 */
export const playsDirectly = (light: boolean, user: { volume: number; muted: boolean }, outputVolume: number): boolean =>
  light && user.volume <= 1 && outputVolume <= 1;
