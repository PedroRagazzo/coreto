// Quadro de som no site: baixar, conferir e enviar os sons.

import { MAX_SOUND_BYTES } from '@shared/sounds';
import type { SoundUploadResponse } from '@shared/protocol';
import { SERVER_URL } from './socket';

export const SOUNDBOARD_VOLUME_KEY = 'coreto.soundboard.volume';

/** O volume escolhido no quadro de som, que vale também para os atalhos. */
export function readSoundboardVolume(): number {
  try {
    const volume: unknown = JSON.parse(localStorage.getItem(SOUNDBOARD_VOLUME_KEY) ?? 'null');
    if (typeof volume === 'number' && Number.isFinite(volume)) return Math.min(1, Math.max(0.1, volume));
  } catch {
    // sem armazenamento ou valor estragado: o padrão
  }
  return 0.8;
}

/** Baixa o áudio de um som (o servidor responde com `Access-Control-Allow-Origin`, para valer também com o site em outra porta). */
export async function fetchSound(id: string): Promise<ArrayBuffer> {
  const res = await fetch(`${SERVER_URL}/sounds/${id}`);
  if (!res.ok) throw new Error('Não foi possível baixar o som.');
  return res.arrayBuffer();
}

/** O maior arquivo e o áudio mais longo que dá para abrir e cortar: decodificado, cada minuto estéreo são uns 23 MB de memória. */
const MAX_SOURCE_BYTES = 50 * 1024 * 1024;
const MAX_SOURCE_MINUTES = 15;
/** Taxa em que o áudio é aberto (e em que o corte sai). */
const DECODE_RATE = 48000;

/** A duração que o navegador lê sem decodificar o arquivo todo; `NaN` quando ele não diz. */
function readDuration(file: File): Promise<number> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const audio = new Audio();
    const done = () => {
      clearTimeout(timer);
      URL.revokeObjectURL(url);
      resolve(audio.duration);
    };
    // Há celulares que só leem o arquivo depois de um toque: aí segue sem a duração.
    const timer = setTimeout(done, 3000);
    audio.preload = 'metadata';
    audio.onloadedmetadata = done;
    audio.onerror = done;
    audio.src = url;
  });
}

const notAudio = (file: File) => `"${file.name}" não é um áudio que o navegador consiga tocar (use MP3, OGG, WAV, WebM ou M4A).`;

/** Abre o áudio para desenhar a onda e cortar. Lança um `Error` com o motivo, se não der. */
export async function openSound(file: File): Promise<AudioBuffer> {
  if (file.size === 0) throw new Error(`"${file.name}" está vazio.`);
  if (file.size > MAX_SOURCE_BYTES) throw new Error(`"${file.name}" passa de ${MAX_SOURCE_BYTES / 1024 / 1024} MB. Use um arquivo menor.`);
  const duration = await readDuration(file);
  if (Number.isFinite(duration) && duration > MAX_SOURCE_MINUTES * 60) {
    throw new Error(`"${file.name}" tem mais de ${MAX_SOURCE_MINUTES} minutos. Use um áudio mais curto.`);
  }
  try {
    return await new OfflineAudioContext(1, 1, DECODE_RATE).decodeAudioData(await file.arrayBuffer());
  } catch {
    throw new Error(notAudio(file));
  }
}

/** Motivo para recusar o arquivo antes de enviar, ou `null` se ele puder ir. Confere o tamanho (não há limite de duração). */
export async function checkSoundFile(file: File): Promise<string | null> {
  if (file.size === 0) return `"${file.name}" está vazio.`;
  if (file.size > MAX_SOUND_BYTES) return `"${file.name}" passa de ${MAX_SOUND_BYTES / 1024 / 1024} MB. Use um arquivo menor.`;
  try {
    // Decodificar mostra se é áudio de verdade, sem tocar nada.
    await new OfflineAudioContext(1, 1, 44100).decodeAudioData(await file.arrayBuffer());
  } catch {
    return notAudio(file);
  }
  return null;
}

/** Envia um som para POST /sounds. */
export async function uploadSound(
  token: string,
  spaceId: string,
  file: File,
  name: string,
  emoji: string | null,
): Promise<SoundUploadResponse> {
  try {
    const res = await fetch(`${SERVER_URL}/sounds`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-space-id': encodeURIComponent(spaceId),
        'x-sound-name': encodeURIComponent(name),
        ...(emoji ? { 'x-sound-emoji': encodeURIComponent(emoji) } : {}),
      },
      body: file,
    });
    return (await res.json()) as SoundUploadResponse;
  } catch {
    return { ok: false, error: 'Não foi possível enviar o som. O servidor está rodando?' };
  }
}
