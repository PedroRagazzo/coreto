// Vídeo e áudio anexados às mensagens: tocam na própria conversa, sem baixar.
//
// O servidor reconhece o formato pelo CONTEÚDO do arquivo (os primeiros bytes), nunca pela extensão nem pelo tipo declarado:
// só os formatos desta lista saem como mídia (`inline`); qualquer outra coisa continua saindo como download.

import { extensionOf } from './files.js';

export type MediaType =
  | 'video/mp4'
  | 'video/quicktime'
  | 'video/webm'
  | 'audio/mp4'
  | 'audio/mpeg'
  | 'audio/ogg'
  | 'audio/wav'
  | 'audio/flac';

/** Os bytes do começo do arquivo de que `sniffMedia` precisa. */
export const MEDIA_SNIFF_BYTES = 64;

/** Reconhece vídeo ou áudio que o navegador toca pelo conteúdo do arquivo; `null` se não for um dos aceitos. */
export function sniffMedia(data: Uint8Array): MediaType | null {
  const ascii = (from: number, to: number) => String.fromCharCode(...data.subarray(from, to));
  if (data.length < 12) return null;
  if (ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12);
    if (brand === 'M4A ' || brand === 'M4B ' || brand === 'M4P ') return 'audio/mp4';
    return brand === 'qt  ' ? 'video/quicktime' : 'video/mp4';
  }
  // Matroska (EBML): só o WebM, que é o que o navegador toca (o `.mkv` comum fica como arquivo).
  if (data[0] === 0x1a && data[1] === 0x45 && data[2] === 0xdf && data[3] === 0xa3) {
    return ascii(0, Math.min(data.length, MEDIA_SNIFF_BYTES)).includes('webm') ? 'video/webm' : null;
  }
  if (ascii(0, 4) === 'OggS') return 'audio/ogg';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'audio/wav';
  if (ascii(0, 4) === 'fLaC') return 'audio/flac';
  if (ascii(0, 3) === 'ID3') return 'audio/mpeg';
  // MP3 sem etiqueta: sincronização de quadro (11 bits 1) com versão e camada válidas.
  if (data[0] === 0xff && (data[1]! & 0xe0) === 0xe0 && (data[1]! & 0x18) !== 0x08 && (data[1]! & 0x06) !== 0x00) return 'audio/mpeg';
  return null;
}

/**
 * Se o arquivo vale a tentativa de tocar na conversa, pela extensão do nome: `video` ou `audio`. É só o palpite do
 * site (o servidor é quem confere o conteúdo): se o arquivo não tocar, a conversa volta a mostrar o cartão para baixar.
 */
export function playableKind(fileName: string): 'video' | 'audio' | null {
  switch (extensionOf(fileName)) {
    case 'mp4':
    case 'm4v':
    case 'mov':
    case 'webm':
      return 'video';
    case 'mp3':
    case 'wav':
    case 'ogg':
    case 'opus':
    case 'm4a':
    case 'flac':
      return 'audio';
    default:
      return null;
  }
}

/** Um pedaço do arquivo, do byte `start` ao `end` (os dois incluídos). */
export type ByteRange = { start: number; end: number };

/**
 * O pedaço pedido por um cabeçalho `Range` de um arquivo de `size` bytes. `null`: sem pedido de pedaço (ou vários pedaços,
 * que não atendemos: responde o arquivo todo). `'invalid'`: o pedaço está fora do arquivo (416).
 */
export function parseByteRange(header: string | undefined, size: number): ByteRange | 'invalid' | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, from = '', to = ''] = match;
  if (from === '' && to === '') return 'invalid';
  if (size <= 0) return 'invalid';
  if (from === '') {
    // "os últimos N bytes"
    const last = Number(to);
    if (last === 0) return 'invalid';
    return { start: Math.max(0, size - last), end: size - 1 };
  }
  const start = Number(from);
  const end = to === '' ? size - 1 : Math.min(Number(to), size - 1);
  if (start >= size || end < start) return 'invalid';
  return { start, end };
}
