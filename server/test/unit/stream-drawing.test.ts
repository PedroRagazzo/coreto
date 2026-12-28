import { describe, expect, it } from 'vitest';
import {
  cleanDrawChunk,
  containRect,
  MAX_DRAW_POINTS,
  STROKE_FADE_MS,
  STROKE_HOLD_MS,
  StrokeBoard,
} from '../../../shared/src/stream-drawing.js';

describe('pedaço de traço que chega de um navegador', () => {
  it('aceita pontos de 0 a 1 e devolve só o que interessa', () => {
    expect(cleanDrawChunk({ userId: 'x', stroke: 3, points: [0, 1, 0.5, 0.25] })).toEqual({ stroke: 3, points: [0, 1, 0.5, 0.25] });
  });

  it('recusa o que está fora do esperado', () => {
    const bad: unknown[] = [
      null,
      'oi',
      {},
      { stroke: 1, points: [] },
      { stroke: 1, points: [0.5] },
      { stroke: 1, points: [0.5, 1.1] },
      { stroke: 1, points: [-0.1, 0] },
      { stroke: 1, points: [NaN, 0] },
      { stroke: 1, points: ['0', 0] },
      { stroke: 1.5, points: [0, 0] },
      { stroke: '1', points: [0, 0] },
      { stroke: 1, points: Array(MAX_DRAW_POINTS * 2 + 2).fill(0) },
    ];
    for (const value of bad) expect(cleanDrawChunk(value), JSON.stringify(value)).toBeNull();
  });
});

describe('onde a imagem fica dentro da caixa', () => {
  it('centraliza com faixas pretas dos lados ou em cima e embaixo', () => {
    expect(containRect({ width: 1000, height: 500 }, { width: 500, height: 500 })).toEqual({ left: 250, top: 0, width: 500, height: 500 });
    expect(containRect({ width: 500, height: 1000 }, { width: 1000, height: 500 })).toEqual({ left: 0, top: 375, width: 500, height: 250 });
  });

  it('sem imagem ainda, não ocupa nada', () => {
    expect(containRect({ width: 500, height: 500 }, { width: 0, height: 0 })).toMatchObject({ width: 0, height: 0 });
  });
});

describe('os traços por cima de uma transmissão', () => {
  it('junta os pedaços do mesmo traço e separa os de pessoas diferentes', () => {
    const board = new StrokeBoard();
    board.add('ana', { stroke: 1, points: [0, 0] }, 0);
    board.add('ana', { stroke: 1, points: [1, 1] }, 10);
    board.add('bia', { stroke: 1, points: [0.5, 0.5] }, 20);
    expect(board.visible(20)).toEqual([
      { from: 'ana', points: [0, 0, 1, 1], at: 10 },
      { from: 'bia', points: [0.5, 0.5], at: 20 },
    ]);
  });

  it('somem sozinhos, contando do último ponto', () => {
    const board = new StrokeBoard();
    board.add('ana', { stroke: 1, points: [0, 0] }, 0);
    board.add('ana', { stroke: 1, points: [1, 1] }, 3000);
    const gone = STROKE_HOLD_MS + STROKE_FADE_MS;
    expect(board.visible(gone)).toHaveLength(1);
    expect(board.visible(3000 + gone)).toEqual([]);
  });

  it('avisa a cada pedaço, e não guarda traços sem fim', () => {
    const board = new StrokeBoard();
    let calls = 0;
    const stop = board.subscribe(() => calls++);
    for (let i = 0; i < 500; i++) board.add('ana', { stroke: i, points: [0, 0] }, 0);
    stop();
    board.add('ana', { stroke: 999, points: [0, 0] }, 0);
    expect(calls).toBe(500);
    expect(board.visible(0).length).toBeLessThanOrEqual(200);
  });
});
