import { describe, expect, it } from 'vitest';
import { parseByteRange, playableKind, sniffMedia } from '../../../shared/src/media.js';

const bytes = (...parts: (string | number[])[]) =>
  Uint8Array.from(parts.flatMap((part) => (typeof part === 'string' ? [...part].map((c) => c.charCodeAt(0)) : part)));
const box = (brand: string) => bytes([0, 0, 0, 0x20], 'ftyp', brand, [0, 0, 0, 0], 'isomiso2');

describe('sniffMedia', () => {
  it('reconhece vídeo e áudio pelo conteúdo', () => {
    expect(sniffMedia(box('isom'))).toBe('video/mp4');
    expect(sniffMedia(box('mp42'))).toBe('video/mp4');
    expect(sniffMedia(box('qt  '))).toBe('video/quicktime');
    expect(sniffMedia(box('M4A '))).toBe('audio/mp4');
    expect(sniffMedia(bytes([0x1a, 0x45, 0xdf, 0xa3], [0x9f, 0x42, 0x82, 0x84], 'webm', [0, 0, 0, 0]))).toBe('video/webm');
    expect(sniffMedia(bytes('OggS', [0, 2, 0, 0, 0, 0, 0, 0]))).toBe('audio/ogg');
    expect(sniffMedia(bytes('RIFF', [0, 0, 0, 0], 'WAVEfmt '))).toBe('audio/wav');
    expect(sniffMedia(bytes('fLaC', [0, 0, 0, 0x22, 0, 0, 0, 0]))).toBe('audio/flac');
    expect(sniffMedia(bytes('ID3', [4, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe('audio/mpeg');
    expect(sniffMedia(bytes([0xff, 0xfb, 0x90, 0x00], [0, 0, 0, 0, 0, 0, 0, 0]))).toBe('audio/mpeg');
  });

  it('não confunde com mídia o que só tem o nome de mídia', () => {
    expect(sniffMedia(bytes('<html><script>alert(1)</script></html>'))).toBeNull();
    expect(sniffMedia(bytes('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBeNull();
    expect(sniffMedia(bytes('MZ', new Array(40).fill(0)))).toBeNull();
    expect(sniffMedia(bytes('PK', [3, 4], new Array(40).fill(0)))).toBeNull();
    // Matroska que não é WebM (o .mkv comum) fica como arquivo, e arquivo curto demais também.
    expect(sniffMedia(bytes([0x1a, 0x45, 0xdf, 0xa3], [0x9f, 0x42, 0x82, 0x88], 'matroska', [0, 0, 0, 0]))).toBeNull();
    expect(sniffMedia(bytes('OggS'))).toBeNull();
    expect(sniffMedia(new Uint8Array(0))).toBeNull();
  });
});

describe('playableKind', () => {
  it('escolhe pelo nome entre tocar como vídeo, como áudio ou só baixar', () => {
    expect(playableKind('festa.MP4')).toBe('video');
    expect(playableKind('lance.webm')).toBe('video');
    expect(playableKind('gravação.mov')).toBe('video');
    expect(playableKind('musica.mp3')).toBe('audio');
    expect(playableKind('voz.ogg')).toBe('audio');
    expect(playableKind('filme.mkv')).toBeNull();
    expect(playableKind('filme.avi')).toBeNull();
    expect(playableKind('pagina.html')).toBeNull();
    expect(playableKind('semextensao')).toBeNull();
  });
});

describe('parseByteRange', () => {
  it('lê um pedaço no começo, no meio e no fim', () => {
    expect(parseByteRange('bytes=0-99', 1000)).toEqual({ start: 0, end: 99 });
    expect(parseByteRange('bytes=500-', 1000)).toEqual({ start: 500, end: 999 });
    expect(parseByteRange('bytes=-100', 1000)).toEqual({ start: 900, end: 999 });
    // Passando do fim, vale até o fim.
    expect(parseByteRange('bytes=900-5000', 1000)).toEqual({ start: 900, end: 999 });
    expect(parseByteRange('bytes=-5000', 1000)).toEqual({ start: 0, end: 999 });
  });

  it('sem pedido de pedaço (ou com vários), responde o arquivo todo', () => {
    expect(parseByteRange(undefined, 1000)).toBeNull();
    expect(parseByteRange('', 1000)).toBeNull();
    expect(parseByteRange('bytes=0-10,20-30', 1000)).toBeNull();
    expect(parseByteRange('items=0-10', 1000)).toBeNull();
  });

  it('recusa o pedaço que está fora do arquivo', () => {
    expect(parseByteRange('bytes=1000-', 1000)).toBe('invalid');
    expect(parseByteRange('bytes=2000-3000', 1000)).toBe('invalid');
    expect(parseByteRange('bytes=50-10', 1000)).toBe('invalid');
    expect(parseByteRange('bytes=-0', 1000)).toBe('invalid');
    expect(parseByteRange('bytes=-', 1000)).toBe('invalid');
    expect(parseByteRange('bytes=0-10', 0)).toBe('invalid');
  });
});
