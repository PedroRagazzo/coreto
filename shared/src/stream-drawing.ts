// Desenhar por cima de uma transmissão: quem assiste (e quem transmite, na prévia) risca, e o traço aparece para todos os que
// estão com aquela tela aberta. Os traços somem sozinhos: nada fica guardado no servidor, nem para quem chega depois.

import type { Id } from './models.js';

/** Quantos pontos cabem num aviso (o site manda um a cada `DRAW_FLUSH_MS`). */
export const MAX_DRAW_POINTS = 64;
export const DRAW_FLUSH_MS = 50;
/** Quanto um traço fica inteiro na tela depois do último ponto, e em quanto tempo some a partir daí. */
export const STROKE_HOLD_MS = 4000;
export const STROKE_FADE_MS = 1000;

const MAX_STROKES = 200;
const MAX_STROKE_NUMBERS = 4000;

/** Um pedaço de traço. `points` é x, y, x, y..., de 0 a 1 dentro da imagem transmitida. */
export interface DrawChunk {
  /** Número do traço, para juntar os pedaços do mesmo. */
  stroke: number;
  points: number[];
}

/** Confere o que chegou de um navegador; `null` se não é um pedaço de traço. */
export function cleanDrawChunk(value: unknown): DrawChunk | null {
  if (typeof value !== 'object' || value === null) return null;
  const { stroke, points } = value as Partial<Record<string, unknown>>;
  if (typeof stroke !== 'number' || !Number.isSafeInteger(stroke) || stroke < 0 || !Array.isArray(points)) return null;
  if (points.length < 2 || points.length % 2 !== 0 || points.length > MAX_DRAW_POINTS * 2) return null;
  if (!points.every((n): n is number => typeof n === 'number' && n >= 0 && n <= 1)) return null;
  return { stroke, points };
}

/** Onde a imagem fica dentro da caixa, com as faixas pretas de fora (o `object-fit: contain` do vídeo). */
export function containRect(box: { width: number; height: number }, image: { width: number; height: number }) {
  const scale = image.width > 0 && image.height > 0 ? Math.min(box.width / image.width, box.height / image.height) : 0;
  const width = image.width * scale;
  const height = image.height * scale;
  return { left: (box.width - width) / 2, top: (box.height - height) / 2, width, height };
}

export interface Stroke {
  from: Id;
  points: number[];
  /** Quando chegou o último ponto. */
  at: number;
}

/** 1 enquanto o traço está inteiro, caindo até 0 quando some. */
export function strokeOpacity(stroke: Stroke, now: number): number {
  return Math.min(1, Math.max(0, 1 - (now - stroke.at - STROKE_HOLD_MS) / STROKE_FADE_MS));
}

/** Os traços que estão agora por cima de uma transmissão. */
export class StrokeBoard {
  private strokes = new Map<string, Stroke>();
  private readonly listeners = new Set<() => void>();

  add(from: Id, chunk: DrawChunk, now: number): void {
    this.prune(now);
    const key = `${from}:${chunk.stroke}`;
    const stroke = this.strokes.get(key);
    if (stroke) {
      if (stroke.points.length < MAX_STROKE_NUMBERS) stroke.points.push(...chunk.points);
      stroke.at = now;
    } else {
      this.strokes.set(key, { from, points: [...chunk.points], at: now });
      if (this.strokes.size > MAX_STROKES) this.strokes.delete(this.strokes.keys().next().value!);
    }
    for (const listener of [...this.listeners]) listener();
  }

  /** Os que ainda aparecem, do mais antigo para o mais novo. */
  visible(now: number): Stroke[] {
    this.prune(now);
    return [...this.strokes.values()];
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  private prune(now: number): void {
    for (const [key, stroke] of this.strokes) if (strokeOpacity(stroke, now) === 0) this.strokes.delete(key);
  }
}
