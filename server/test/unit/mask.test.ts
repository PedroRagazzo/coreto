import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkMaskUntil, MAX_MASK_DAYS } from '../../../shared/src/mask.js';
import { hiddenFromMask, Masks, reachesMasked, visibleToMask } from '../../src/mask.js';

const DAY = 24 * 60 * 60_000;
const NOW = Date.parse('2026-11-29T12:00:00.000Z');
const at = (offset: number) => new Date(NOW + offset);

describe('checkMaskUntil', () => {
  it('aceita uma data no futuro', () => {
    expect(checkMaskUntil('2026-12-06T12:00:00.000Z', NOW)).toEqual({ ok: true, until: new Date('2026-12-06T12:00:00.000Z') });
  });

  it('recusa o que não é data, o passado e prazos longos demais', () => {
    expect(checkMaskUntil('amanhã', NOW).ok).toBe(false);
    expect(checkMaskUntil(123, NOW).ok).toBe(false);
    expect(checkMaskUntil(at(-1000).toISOString(), NOW).ok).toBe(false);
    expect(checkMaskUntil(at(MAX_MASK_DAYS * DAY + 60_000).toISOString(), NOW).ok).toBe(false);
    expect(checkMaskUntil(at(MAX_MASK_DAYS * DAY - 60_000).toISOString(), NOW).ok).toBe(true);
  });
});

describe('Masks', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it('vale até o prazo e depois some sozinha, avisando', () => {
    const masks = new Masks();
    const expired = vi.fn();
    masks.onExpire = expired;
    masks.set('ana', { since: at(0), until: at(DAY) });
    expect(masks.get('ana')).toEqual({ since: at(0), until: at(DAY) });
    expect(masks.get('bruno')).toBeNull();

    vi.advanceTimersByTime(DAY - 1);
    expect(expired).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(expired).toHaveBeenCalledWith('ana');
    expect(masks.get('ana')).toBeNull();
    expect(masks.list()).toEqual([]);
  });

  it('um prazo maior que o limite do relógio do Node (24 dias) não vence antes da hora', () => {
    const masks = new Masks();
    const expired = vi.fn();
    masks.onExpire = expired;
    masks.set('ana', { since: at(0), until: at(60 * DAY) });
    vi.advanceTimersByTime(59 * DAY);
    expect(expired).not.toHaveBeenCalled();
    expect(masks.get('ana')).not.toBeNull();
    vi.advanceTimersByTime(DAY);
    expect(expired).toHaveBeenCalledTimes(1);
  });

  it('mudar ou tirar a máscara cancela o prazo antigo', () => {
    const masks = new Masks();
    const expired = vi.fn();
    masks.onExpire = expired;
    masks.set('ana', { since: at(0), until: at(DAY) });
    masks.set('ana', { since: at(0), until: at(3 * DAY) });
    vi.advanceTimersByTime(2 * DAY);
    expect(expired).not.toHaveBeenCalled();
    masks.delete('ana');
    vi.advanceTimersByTime(5 * DAY);
    expect(expired).not.toHaveBeenCalled();
    expect(masks.get('ana')).toBeNull();
  });

  it('lista as máscaras ativas para o administrador', () => {
    const masks = new Masks();
    masks.set('ana', { since: at(0), until: at(DAY) });
    expect(masks.list()).toEqual([{ userId: 'ana', since: at(0).toISOString(), until: at(DAY).toISOString() }]);
    expect(masks.activeIds()).toEqual(['ana']);
  });

  it('uma máscara já vencida nem entra', () => {
    const masks = new Masks();
    masks.set('ana', { since: at(-2 * DAY), until: at(-DAY) });
    expect(masks.get('ana')).toBeNull();
    expect(masks.activeIds()).toEqual([]);
  });
});

describe('reachesMasked: o que chega ao vivo a quem está com a máscara', () => {
  const me = 'eu';

  it('não chega quem está online, quem está em chamada, nem aviso de digitação', () => {
    expect(reachesMasked('presence:update', { userId: 'outro', status: 'online' }, me)).toBe(false);
    expect(reachesMasked('user:noted', { userId: 'outro', note: 'oi' }, me)).toBe(false);
    expect(reachesMasked('user:noted', { userId: me, note: 'oi' }, me)).toBe(true);
    for (const event of ['voice:update', 'voice:peer-left', 'voice:signal', 'music:state', 'typing', 'member:joined']) {
      expect(reachesMasked(event, { userId: 'outro' }, me), event).toBe(false);
    }
  });

  it('não chega nada do chat dos outros', () => {
    expect(reachesMasked('message:new', { authorId: 'outro' }, me)).toBe(false);
    expect(reachesMasked('message:updated', { authorId: 'outro' }, me)).toBe(false);
    expect(reachesMasked('mentions:update', { count: 2 }, me)).toBe(false);
    for (const event of ['unread:bump', 'dm:upsert', 'message:reactions', 'message:pinned', 'poll:updated', 'roulette:spun', 'message:deleted']) {
      expect(reachesMasked(event, {}, me), event).toBe(false);
    }
  });

  it('o que é da própria pessoa continua chegando', () => {
    expect(reachesMasked('presence:update', { userId: me, status: 'idle' }, me)).toBe(true);
    expect(reachesMasked('message:new', { authorId: me }, me)).toBe(true);
    expect(reachesMasked('message:updated', { authorId: me }, me)).toBe(true);
    expect(reachesMasked('mentions:update', { count: 0 }, me)).toBe(true);
  });

  it('avisos que não mostram ninguém passam normalmente', () => {
    for (const event of ['space:updated', 'channel:created', 'channel:deleted', 'voice:ended', 'account:deleted', 'member:updated']) {
      expect(reachesMasked(event, {}, me), event).toBe(true);
    }
  });
});

describe('mensagens escondidas', () => {
  const view = { viewerId: 'eu', since: at(0) };

  it('esconde o que os outros escreveram desde que a máscara começou', () => {
    expect(hiddenFromMask(view, { authorId: 'outro', createdAt: at(1000).toISOString() })).toBe(true);
    expect(hiddenFromMask(view, { authorId: 'outro', createdAt: at(0).toISOString() })).toBe(true);
    expect(hiddenFromMask(view, { authorId: 'outro', createdAt: at(-1000).toISOString() })).toBe(false);
    expect(hiddenFromMask(view, { authorId: 'eu', createdAt: at(1000).toISOString() })).toBe(false);
    expect(hiddenFromMask(null, { authorId: 'outro', createdAt: at(1000).toISOString() })).toBe(false);
  });

  it('a mesma regra vira filtro da consulta ao banco', () => {
    expect(visibleToMask(view)).toEqual({ OR: [{ createdAt: { lt: at(0) } }, { authorId: 'eu' }] });
    expect(visibleToMask(null)).toEqual({});
  });
});
