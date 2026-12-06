import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RetryLoop, SFU_RETRY_DELAYS_MS } from '../../../shared/src/retry-loop.js';

describe('RetryLoop', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const make = (results: boolean[], wanted = () => true) => {
    const attempt = vi.fn(async () => results.shift() ?? false);
    return { attempt, loop: new RetryLoop(attempt, wanted, [100, 200, 400]) };
  };

  it('tenta depois da primeira espera, e pára quando dá certo', async () => {
    const { attempt, loop } = make([true]);
    loop.start();
    await vi.advanceTimersByTimeAsync(99);
    expect(attempt).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(attempt).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it('se falha, tenta de novo com a espera seguinte, e desiste ao acabar as esperas', async () => {
    const { attempt, loop } = make([false, false, false]);
    loop.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(attempt).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(199);
    expect(attempt).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempt).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(400);
    expect(attempt).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(attempt).toHaveBeenCalledTimes(3);
  });

  it('uma tentativa que dá erro conta como falha e a seguinte vem', async () => {
    const attempt = vi.fn().mockRejectedValueOnce(new Error('sem rede')).mockResolvedValueOnce(true);
    const loop = new RetryLoop(attempt, () => true, [100, 100]);
    loop.start();
    await vi.advanceTimersByTimeAsync(200);
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it('não tenta se já não há motivo (a chamada acabou ou ninguém mais precisa)', async () => {
    let needed = true;
    const { attempt, loop } = make([false], () => needed);
    loop.start();
    needed = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(attempt).not.toHaveBeenCalled();
  });

  it('começar de novo enquanto já espera não duplica nem adia a tentativa', async () => {
    const { attempt, loop } = make([true]);
    loop.start();
    await vi.advanceTimersByTimeAsync(60);
    loop.start();
    await vi.advanceTimersByTimeAsync(40);
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it('não começa outra tentativa enquanto uma ainda está em andamento', async () => {
    let finish: (ok: boolean) => void = () => undefined;
    const attempt = vi.fn(() => new Promise<boolean>((resolve) => (finish = resolve)));
    const loop = new RetryLoop(attempt, () => true, [100]);
    loop.start();
    await vi.advanceTimersByTimeAsync(100);
    loop.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(attempt).toHaveBeenCalledTimes(1);
    finish(true);
  });

  it('reset cancela o que estava marcado e uma nova rodada recomeça das esperas curtas', async () => {
    const { attempt, loop } = make([false, false]);
    loop.start();
    await vi.advanceTimersByTimeAsync(100); // falhou a 1ª; a 2ª está marcada para daqui a 200
    loop.reset();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(attempt).toHaveBeenCalledTimes(1);
    loop.start();
    await vi.advanceTimersByTimeAsync(100); // voltou para a espera de 100
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it('as esperas padrão crescem e cobrem uns 2 minutos', () => {
    expect([...SFU_RETRY_DELAYS_MS].sort((a, b) => a - b)).toEqual([...SFU_RETRY_DELAYS_MS]);
    const total = SFU_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0);
    expect(total).toBeGreaterThanOrEqual(120_000);
    expect(total).toBeLessThanOrEqual(240_000);
  });
});
