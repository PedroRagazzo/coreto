import { describe, expect, it } from 'vitest';
import { sniffAudio } from '../../../shared/src/sounds.js';
import {
  encodeWav,
  formatTime,
  isWhole,
  maxCutSeconds,
  MIN_CUT_SECONDS,
  moveEdge,
  parseTime,
  peaks,
  wavSize,
} from '../../../shared/src/trim.js';

/** As amostras de 16 bits de um WAV (o cabeçalho tem 44 bytes). */
const samples = (wav: Uint8Array) => {
  const view = new DataView(wav.buffer, wav.byteOffset + 44, wav.byteLength - 44);
  return Array.from({ length: view.byteLength / 2 }, (_, i) => view.getInt16(i * 2, true));
};

describe('moveEdge', () => {
  const sel = { start: 2, end: 8 };

  it('move o começo e o fim', () => {
    expect(moveEdge(sel, 'start', 3.5, 10)).toEqual({ start: 3.5, end: 8 });
    expect(moveEdge(sel, 'end', 9, 10)).toEqual({ start: 2, end: 9 });
  });

  it('não sai do áudio', () => {
    expect(moveEdge(sel, 'start', -4, 10).start).toBe(0);
    expect(moveEdge(sel, 'end', 99, 10).end).toBe(10);
  });

  it('um lado não passa do outro: sobra o trecho mínimo', () => {
    expect(moveEdge(sel, 'start', 20, 10).start).toBeCloseTo(8 - MIN_CUT_SECONDS);
    expect(moveEdge(sel, 'end', 0, 10).end).toBeCloseTo(2 + MIN_CUT_SECONDS);
  });
});

describe('isWhole', () => {
  it('é o áudio todo quando as pontas não saíram do lugar (com folga de alguns milésimos)', () => {
    expect(isWhole({ start: 0, end: 10 }, 10)).toBe(true);
    expect(isWhole({ start: 0.004, end: 9.998 }, 10)).toBe(true);
    expect(isWhole({ start: 0.1, end: 10 }, 10)).toBe(false);
    expect(isWhole({ start: 0, end: 9.9 }, 10)).toBe(false);
  });
});

describe('tempo escrito', () => {
  it('mostra minutos, segundos e décimos', () => {
    expect(formatTime(0)).toBe('0:00.0');
    expect(formatTime(3.25)).toBe('0:03.3');
    expect(formatTime(83.4)).toBe('1:23.4');
    expect(formatTime(59.96)).toBe('1:00.0');
  });

  it('entende o que a pessoa digita', () => {
    expect(parseTime('1:23.4')).toBeCloseTo(83.4);
    expect(parseTime('1:23,4')).toBeCloseTo(83.4);
    expect(parseTime(' 7 ')).toBe(7);
    expect(parseTime('83.4')).toBeCloseTo(83.4);
    expect(parseTime(',5')).toBe(0.5);
  });

  it('recusa o que não é tempo', () => {
    for (const text of ['', 'abc', '-1', '1:2:3', '1:', ':5', '1:75', '1e3']) expect(parseTime(text)).toBeNull();
  });
});

describe('peaks', () => {
  it('pega o ponto mais alto de cada pedaço, em qualquer canal', () => {
    const left = Float32Array.from([0.1, -0.5, 0, 0, 0.2, 0.2]);
    const right = Float32Array.from([0, 0, 0.9, 0, 0, -1]);
    expect(peaks([left, right], 3).map((v) => Math.round(v * 10) / 10)).toEqual([0.5, 0.9, 1]);
  });

  it('aceita mais pedaços do que amostras', () => {
    expect(peaks([Float32Array.from([1])], 3)).toHaveLength(3);
  });
});

describe('encodeWav', () => {
  const rate = 1000;
  // 3 s: silêncio, depois 1 s a meia altura, depois silêncio.
  const mono = new Float32Array(3000);
  mono.fill(0.5, 1000, 2000);

  it('guarda só o trecho escolhido, num WAV que o servidor reconhece', () => {
    const wav = encodeWav([mono], rate, { start: 1, end: 2 });
    expect(sniffAudio(wav)).toBe('audio/wav');
    expect(wav.byteLength).toBe(44 + 1000 * 2);
    expect(wav.byteLength).toBe(wavSize({ start: 1, end: 2 }, rate, 1));
    const view = new DataView(wav.buffer, wav.byteOffset, 44);
    expect([view.getUint16(22, true), view.getUint32(24, true), view.getUint16(34, true)]).toEqual([1, rate, 16]);
    expect(view.getUint32(40, true)).toBe(2000);
    expect(samples(wav)[500]).toBe(Math.round(0.5 * 32767));
  });

  it('entra e sai suave, para o corte não estalar', () => {
    const data = samples(encodeWav([mono], rate, { start: 1, end: 2 }));
    expect(data[0]).toBe(0);
    expect(data.at(-1)).toBe(0);
    expect(data[2]!).toBeLessThan(data[500]!);
  });

  it('intercala os dois canais e deixa de fora o que passar de dois', () => {
    const left = new Float32Array(100).fill(0.5);
    const right = new Float32Array(100).fill(-0.5);
    const wav = encodeWav([left, right, left], rate, { start: 0, end: 0.1 });
    expect(wav.byteLength).toBe(44 + 100 * 2 * 2);
    expect(samples(wav).slice(100, 102)).toEqual([Math.round(0.5 * 32767), Math.round(-0.5 * 32767)]);
  });

  it('segura o que passa do máximo em vez de dar a volta', () => {
    const loud = new Float32Array(100).fill(1.7);
    expect(samples(encodeWav([loud], rate, { start: 0, end: 0.1 }))[50]).toBe(32767);
  });
});

describe('maxCutSeconds', () => {
  it('é o trecho mais longo que cabe no tamanho máximo', () => {
    const seconds = maxCutSeconds(10 * 1024 * 1024, 48000, 2);
    expect(Math.floor(seconds)).toBe(54);
    expect(wavSize({ start: 0, end: seconds }, 48000, 2)).toBeLessThanOrEqual(10 * 1024 * 1024);
  });
});
