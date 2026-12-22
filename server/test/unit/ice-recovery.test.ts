import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DISCONNECTED_GRACE_MS, IceRecovery, RETRY_DELAYS_MS } from '../../../shared/src/ice-recovery.js';

describe('IceRecovery', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const make = () => {
    const restart = vi.fn();
    return { restart, recovery: new IceRecovery(restart) };
  };

  it('reinicia o ICE se a conexão continua "disconnected" depois da carência', () => {
    const { restart, recovery } = make();
    recovery.update('disconnected');
    vi.advanceTimersByTime(DISCONNECTED_GRACE_MS - 1);
    expect(restart).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it('não faz nada se a conexão volta sozinha dentro da carência', () => {
    const { restart, recovery } = make();
    recovery.update('disconnected');
    vi.advanceTimersByTime(DISCONNECTED_GRACE_MS - 1000);
    recovery.update('connected');
    vi.advanceTimersByTime(60_000);
    expect(restart).not.toHaveBeenCalled();
  });

  it('vários "disconnected" seguidos não adiam nem repetem o reinício', () => {
    const { restart, recovery } = make();
    recovery.update('disconnected');
    vi.advanceTimersByTime(2000);
    recovery.update('disconnected');
    vi.advanceTimersByTime(DISCONNECTED_GRACE_MS - 2000);
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it('"failed" reinicia na hora, e cada nova falha espera mais', () => {
    const { restart, recovery } = make();
    recovery.update('failed');
    expect(restart).toHaveBeenCalledTimes(1);
    recovery.update('failed');
    vi.advanceTimersByTime(RETRY_DELAYS_MS[1]! - 1);
    expect(restart).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(restart).toHaveBeenCalledTimes(2);
    recovery.update('failed');
    vi.advanceTimersByTime(RETRY_DELAYS_MS[2]!);
    expect(restart).toHaveBeenCalledTimes(3);
  });

  it('desiste depois de todas as tentativas', () => {
    const { restart, recovery } = make();
    for (let i = 0; i < RETRY_DELAYS_MS.length + 3; i++) {
      recovery.update('failed');
      vi.advanceTimersByTime(60_000);
    }
    expect(restart).toHaveBeenCalledTimes(RETRY_DELAYS_MS.length);
  });

  it('a conexão que volta zera a contagem de falhas', () => {
    const { restart, recovery } = make();
    for (let i = 0; i < RETRY_DELAYS_MS.length; i++) {
      recovery.update('failed');
      vi.advanceTimersByTime(60_000);
    }
    recovery.update('connected');
    restart.mockClear();
    recovery.update('failed');
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it('"failed" cancela o reinício que esperava a carência (não reinicia duas vezes)', () => {
    const { restart, recovery } = make();
    recovery.update('disconnected');
    vi.advanceTimersByTime(1000);
    recovery.update('failed');
    expect(restart).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it('encerrada, nenhuma tentativa pendente acontece', () => {
    const { restart, recovery } = make();
    recovery.update('disconnected');
    recovery.update('closed');
    vi.advanceTimersByTime(60_000);
    expect(restart).not.toHaveBeenCalled();
  });

  it('parar a recuperação cancela a tentativa que estava esperando', () => {
    const { restart, recovery } = make();
    recovery.update('failed');
    recovery.update('failed'); // a segunda tentativa fica agendada
    recovery.stop();
    vi.advanceTimersByTime(60_000);
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it('depois de desistir, revive quando a internet volta, e volta a ter todas as tentativas', () => {
    const { restart, recovery } = make();
    for (let i = 0; i <= RETRY_DELAYS_MS.length; i++) {
      recovery.update('failed');
      vi.runAllTimers();
    }
    restart.mockClear();
    expect(recovery.revive()).toBe(true);
    expect(restart).toHaveBeenCalledTimes(1);
    recovery.update('failed');
    expect(restart).toHaveBeenCalledTimes(2);
  });

  it('não revive uma conexão que está boa', () => {
    const { restart, recovery } = make();
    expect(recovery.revive()).toBe(false);
    recovery.update('disconnected');
    recovery.update('connected');
    expect(recovery.revive()).toBe(false);
    vi.runAllTimers();
    expect(restart).not.toHaveBeenCalled();
  });
});
