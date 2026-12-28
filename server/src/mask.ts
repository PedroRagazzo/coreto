// Máscara de conta: quem está com ela vê o Coreto parado. As regras de o que ela deixa de ver ficam todas aqui:
// - ao vivo, `reachesMasked` filtra o que o servidor distribui pelas salas (ver realtime/mask.ts);
// - no que a pessoa pede (histórico, busca, fixadas), `visibleToMask` e `hiddenFromMask`;
// - o retrato do espaço e a entrada nas salas de voz conferem `store.masks` (ver store.ts e realtime/voice.ts).
// O banco guarda o prazo (User.maskedSince/maskedUntil); em memória, `Masks` avisa quando ele vence.

import type { AccountMask } from '../../shared/src/mask.js';
import type { Id } from '../../shared/src/models.js';

export interface Mask {
  since: Date;
  until: Date;
}

/** O maior atraso que o `setTimeout` do Node aceita (uns 24 dias); prazos maiores são esperados em partes. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export class Masks {
  private readonly active = new Map<Id, Mask>();
  private readonly timers = new Map<Id, NodeJS.Timeout>();
  /** Chamado quando uma máscara vence sozinha. */
  onExpire: (userId: Id) => void = () => {};

  /** A máscara em vigor da conta, ou `null`. */
  get(userId: Id): Mask | null {
    const mask = this.active.get(userId);
    return mask && mask.until.getTime() > Date.now() ? mask : null;
  }

  set(userId: Id, mask: Mask): void {
    this.delete(userId);
    if (mask.until.getTime() <= Date.now()) return;
    this.active.set(userId, mask);
    this.schedule(userId);
  }

  delete(userId: Id): void {
    clearTimeout(this.timers.get(userId));
    this.timers.delete(userId);
    this.active.delete(userId);
  }

  activeIds(): Id[] {
    return [...this.active.keys()].filter((id) => this.get(id) !== null);
  }

  list(): AccountMask[] {
    return this.activeIds().map((userId) => {
      const { since, until } = this.active.get(userId)!;
      return { userId, since: since.toISOString(), until: until.toISOString() };
    });
  }

  private schedule(userId: Id): void {
    const left = this.active.get(userId)!.until.getTime() - Date.now();
    const timer = setTimeout(() => {
      if (this.get(userId)) return this.schedule(userId);
      this.delete(userId);
      this.onExpire(userId);
    }, Math.min(Math.max(left, 0), MAX_TIMER_MS));
    // Uma máscara pendente não segura o processo aberto na hora de desligar.
    timer.unref?.();
    this.timers.set(userId, timer);
  }
}

/** Eventos que nunca chegam a quem está com a máscara: mostram gente, chamada ou conversa acontecendo. */
const ALWAYS_HIDDEN = new Set([
  'voice:update',
  'voice:peer-left',
  'voice:signal',
  'music:state',
  'stream:drawing',
  'typing',
  'member:joined',
  'unread:bump',
  'dm:upsert',
  'message:reactions',
  'message:pinned',
  'message:deleted',
  'poll:updated',
  'roulette:spun',
]);

/**
 * Um evento distribuído pelas salas chega a quem está com a máscara? O que é dela mesma passa; a resposta aos próprios
 * gestos (a própria reação, o próprio voto) vai direto para ela, fora das salas.
 */
export function reachesMasked(event: string, payload: unknown, viewerId: Id): boolean {
  const data = (payload ?? {}) as { userId?: unknown; authorId?: unknown; count?: unknown };
  if (event === 'presence:update' || event === 'user:updated' || event === 'user:renamed' || event === 'user:noted') return data.userId === viewerId;
  if (event === 'message:new' || event === 'message:updated') return data.authorId === viewerId;
  if (event === 'mentions:update') return data.count === 0;
  return !ALWAYS_HIDDEN.has(event);
}

/** Quem está olhando com a máscara e desde quando: o que filtra as mensagens que ela pede. */
export interface MaskView {
  viewerId: Id;
  since: Date;
}

export function hiddenFromMask(view: MaskView | null, message: { authorId: Id; createdAt: string }): boolean {
  return view !== null && message.authorId !== view.viewerId && Date.parse(message.createdAt) >= view.since.getTime();
}

/** A mesma regra de `hiddenFromMask`, como condição da consulta de mensagens. */
export function visibleToMask(view: MaskView | null) {
  return view ? { OR: [{ createdAt: { lt: view.since } }, { authorId: view.viewerId }] } : {};
}
