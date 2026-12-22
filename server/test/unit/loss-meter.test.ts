import { describe, expect, it } from 'vitest';
import { LossMeter } from '../../../shared/src/loss-meter.js';

describe('LossMeter', () => {
  it('a primeira leitura não tem com o que comparar', () => {
    expect(new LossMeter().percent('a', 50, 100, 0)).toBe(0);
  });

  it('mede a perda do intervalo, não a média desde o começo: depois da rajada, volta a zero', () => {
    const meter = new LossMeter();
    meter.percent('a', 0, 0, 0);
    expect(meter.percent('a', 300, 1_000, 3_000)).toBeCloseTo(30, 5);
    expect(meter.percent('a', 300, 4_000, 6_000)).toBe(0);
  });

  it('uma perda forte depois de muito tempo no ar não se dilui', () => {
    const meter = new LossMeter();
    meter.percent('a', 0, 1_000_000, 0);
    expect(meter.percent('a', 200, 1_001_000, 3_000)).toBeCloseTo(20, 5);
  });

  it('lendo a cada segundo, olha os últimos segundos', () => {
    const meter = new LossMeter();
    meter.percent('a', 0, 0, 0);
    meter.percent('a', 100, 1_000, 1_000);
    meter.percent('a', 100, 2_000, 2_000);
    expect(meter.percent('a', 100, 3_000, 3_000)).toBeCloseTo((100 / 3_000) * 100, 5);
    expect(meter.percent('a', 100, 4_000, 4_000)).toBe(0);
  });

  it('cada caminho é contado à parte', () => {
    const meter = new LossMeter();
    meter.percent('a', 0, 0, 0);
    meter.percent('b', 0, 0, 0);
    expect(meter.percent('a', 10, 100, 3_000)).toBeCloseTo(10, 5);
    expect(meter.percent('b', 0, 100, 3_000)).toBe(0);
  });

  it('sem pacote novo, contador reiniciado ou pacote atrasado que chegou: zero, nunca negativo', () => {
    const meter = new LossMeter();
    meter.percent('a', 10, 100, 0);
    expect(meter.percent('a', 10, 100, 3_000)).toBe(0);
    expect(meter.percent('a', 0, 5, 6_000)).toBe(0);
    expect(meter.percent('a', -3, 105, 9_000)).toBe(0);
  });

  it('depois de uma pausa longa nas leituras, recomeça em vez de comparar com a leitura velha', () => {
    const meter = new LossMeter();
    meter.percent('a', 0, 0, 0);
    expect(meter.percent('a', 500, 1_000, 60_000)).toBe(0);
  });
});
