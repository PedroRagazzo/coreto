import { AVATAR_SIZE, squareCrop } from '@shared/avatar';
import type { Id } from '@shared/models';
import type { AvatarResponse } from '@shared/protocol';
import { SERVER_URL } from './socket';

export const avatarUrl = (avatarId: Id) => `${SERVER_URL}/avatars/${avatarId}`;

/** O quadrado do meio da imagem escolhida, pequeno: é só isto que sai do aparelho. `null` se não for uma imagem. */
async function squarePhoto(file: File): Promise<Blob | null> {
  // Já respeita a rotação gravada nas fotos de celular.
  const image = await createImageBitmap(file).catch(() => null);
  if (!image) return null;
  const { x, y, side } = squareCrop(image.width, image.height);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = Math.min(AVATAR_SIZE, side);
  const context = canvas.getContext('2d')!;
  context.imageSmoothingQuality = 'high';
  context.drawImage(image, x, y, side, side, 0, 0, canvas.width, canvas.height);
  image.close();
  // Navegador que não grava WebP devolve PNG, que o servidor também aceita.
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/webp', 0.9));
}

/** Troca a foto de perfil (ou a tira, com `null`). Devolve o que deu errado, ou `null`. */
export async function saveAvatar(token: string, file: File | null): Promise<string | null> {
  const photo = file ? await squarePhoto(file) : null;
  if (file && !photo) return 'Não deu para abrir essa imagem. Escolha um PNG, JPEG ou WebP.';
  try {
    const res = await fetch(`${SERVER_URL}/avatar`, {
      method: photo ? 'POST' : 'DELETE',
      headers: { authorization: `Bearer ${token}`, ...(photo && { 'content-type': photo.type }) },
      body: photo,
    });
    const body = (await res.json()) as AvatarResponse;
    // A foto nova chega a todo mundo (inclusive aqui) pelo evento `user:updated`.
    return body.ok ? null : body.error;
  } catch {
    return 'Não foi possível falar com o servidor. Tente de novo.';
  }
}
