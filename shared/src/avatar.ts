// Foto de perfil: o site recorta o meio da imagem escolhida e manda um quadrado pequeno; o servidor só aceita isso.

/** Lado, em pixels, da foto que o site envia. */
export const AVATAR_SIZE = 256;
/** O maior lado que o servidor aceita. */
export const MAX_AVATAR_SIDE = 512;
export const MAX_AVATAR_BYTES = 256 * 1024;
/** GIF fica de fora de propósito: foto animada redesenha a tela o tempo todo. */
export const AVATAR_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/webp'];

/** O maior quadrado do meio de uma imagem de `width`×`height`. */
export function squareCrop(width: number, height: number): { x: number; y: number; side: number } {
  const side = Math.min(width, height);
  return { x: Math.floor((width - side) / 2), y: Math.floor((height - side) / 2), side };
}
