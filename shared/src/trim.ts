// Cortar um áudio antes de mandar para o quadro de som: o trecho escolhido, os tempos escritos, o desenho da onda e o WAV
// do corte. Tudo roda no navegador; o servidor só recebe o arquivo pronto.

export interface Selection {
  /** Em segundos desde o começo do áudio. */
  start: number;
  end: number;
}

/** O menor trecho que dá para escolher, em segundos. */
export const MIN_CUT_SECONDS = 0.1;
/** Quanto o corte demora para entrar e sair do volume cheio: sem isso ele estala. */
const FADE_SECONDS = 0.005;
const WAV_HEADER_BYTES = 44;

/** Move uma ponta do trecho, sem sair do áudio nem passar da outra ponta. */
export function moveEdge(selection: Selection, edge: keyof Selection, value: number, duration: number): Selection {
  const clamp = (min: number, max: number) => Math.min(max, Math.max(min, value));
  return edge === 'start'
    ? { start: clamp(0, Math.max(0, selection.end - MIN_CUT_SECONDS)), end: selection.end }
    : { start: selection.start, end: clamp(Math.min(duration, selection.start + MIN_CUT_SECONDS), duration) };
}

/** Se o trecho é o áudio inteiro: aí vai o arquivo original, sem converter. */
export function isWhole({ start, end }: Selection, duration: number): boolean {
  return start < 0.01 && end > duration - 0.01;
}

/** `m:ss.d`, como aparece nos campos. */
export function formatTime(seconds: number): string {
  const tenths = Math.round(seconds * 10);
  const rest = ((tenths % 600) / 10).toFixed(1).padStart(4, '0');
  return `${Math.floor(tenths / 600)}:${rest}`;
}

/** Lê um tempo digitado: `m:ss.d` ou só segundos, com ponto ou vírgula; `null` se não for um tempo. */
export function parseTime(text: string): number | null {
  const match = /^(?:(\d+):(?=\d))?(\d+(?:[.,]\d+)?|[.,]\d+)$/.exec(text.trim());
  if (!match) return null;
  const seconds = Number(match[2]!.replace(',', '.'));
  if (match[1] === undefined) return seconds;
  return seconds < 60 ? Number(match[1]) * 60 + seconds : null;
}

/** O ponto mais alto (0 a 1) de cada um dos `buckets` pedaços iguais do áudio, para desenhar a onda. */
export function peaks(channels: Float32Array[], buckets: number): number[] {
  const length = channels[0]?.length ?? 0;
  return Array.from({ length: buckets }, (_, bucket) => {
    const from = Math.floor((bucket * length) / buckets);
    const to = Math.max(from + 1, Math.floor(((bucket + 1) * length) / buckets));
    let top = 0;
    for (const channel of channels) {
      for (let i = from; i < Math.min(to, length); i++) top = Math.max(top, Math.abs(channel[i]!));
    }
    return Math.min(1, top);
  });
}

const framesIn = ({ start, end }: Selection, sampleRate: number) => Math.round(end * sampleRate) - Math.round(start * sampleRate);

/** Quanto o WAV do trecho vai pesar, em bytes. */
export function wavSize(selection: Selection, sampleRate: number, channels: number): number {
  return WAV_HEADER_BYTES + framesIn(selection, sampleRate) * Math.min(2, channels) * 2;
}

/** O trecho mais longo cujo WAV cabe em `maxBytes`, em segundos. */
export function maxCutSeconds(maxBytes: number, sampleRate: number, channels: number): number {
  return Math.floor((maxBytes - WAV_HEADER_BYTES) / (Math.min(2, channels) * 2)) / sampleRate;
}

/** O trecho num WAV de 16 bits (mono ou estéreo), com uma entrada e uma saída curtas e suaves. */
export function encodeWav(channels: Float32Array[], sampleRate: number, selection: Selection): Uint8Array<ArrayBuffer> {
  const used = channels.slice(0, 2);
  const first = Math.round(selection.start * sampleRate);
  const frames = framesIn(selection, sampleRate);
  const fade = Math.max(1, Math.min(Math.round(sampleRate * FADE_SECONDS), Math.floor(frames / 2)));
  const data = frames * used.length * 2;
  const wav = new Uint8Array(WAV_HEADER_BYTES + data);
  const view = new DataView(wav.buffer);
  const text = (at: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(at + i, value.charCodeAt(i));
  };
  text(0, 'RIFF');
  view.setUint32(4, 36 + data, true);
  text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, used.length, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * used.length * 2, true);
  view.setUint16(32, used.length * 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, data, true);

  let at = WAV_HEADER_BYTES;
  for (let i = 0; i < frames; i++) {
    const gain = Math.min(1, i / fade, (frames - 1 - i) / fade);
    for (const channel of used) {
      const sample = Math.max(-1, Math.min(1, (channel[first + i] ?? 0) * gain));
      view.setInt16(at, Math.round(sample * 32767), true);
      at += 2;
    }
  }
  return wav;
}
