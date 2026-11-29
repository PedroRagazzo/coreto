// A máscara de uma conta: por um tempo, ela vê o Coreto parado (ninguém online, salas de voz vazias, nenhuma mensagem
// nova), enquanto para todo o resto nada muda. Só o administrador geral liga e desliga; ver server/src/mask.ts.

import type { Id } from './models.js';

/** Prazo máximo: uma máscara nunca fica esquecida para sempre. */
export const MAX_MASK_DAYS = 90;

export interface AccountMask {
  userId: Id;
  /** Desde quando vale (ISO): mensagens dos outros a partir daqui não aparecem para a conta. */
  since: string;
  /** Quando acaba sozinha (ISO). */
  until: string;
}

/** Confere o prazo pedido para uma máscara. */
export function checkMaskUntil(raw: unknown, now: number): { ok: true; until: Date } | { ok: false; error: string } {
  const time = typeof raw === 'string' ? Date.parse(raw) : Number.NaN;
  if (!Number.isFinite(time)) return { ok: false, error: 'Escolha até quando a máscara vale.' };
  if (time <= now) return { ok: false, error: 'Escolha uma data no futuro.' };
  if (time > now + MAX_MASK_DAYS * 24 * 60 * 60_000) return { ok: false, error: `A máscara vale no máximo ${MAX_MASK_DAYS} dias.` };
  return { ok: true, until: new Date(time) };
}
