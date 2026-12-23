import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONNECT_TIMEOUT_MS, DISCONNECTED_GRACE_MS, IceRecovery, RETRY_DELAYS_MS } from '../../../shared/src/ice-recovery.js';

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

  it('diz quantas falhas seguidas houve, e zera ao reviver', () => {
    const { restart, recovery } = make();
    recovery.update('failed');
    recovery.update('failed');
    vi.runAllTimers();
    expect(restart.mock.calls).toEqual([[1], [2]]);
    recovery.revive();
    expect(restart).toHaveBeenLastCalledWith(0);
  });

  it('conexão que não se firma no prazo passa direto para a reserva, uma vez', () => {
    const { restart, recovery } = make();
    recovery.watch();
    vi.advanceTimersByTime(CONNECT_TIMEOUT_MS - 1);
    expect(restart).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect(restart.mock.calls).toEqual([[2]]);
  });

  it('o prazo é desarmado quando conecta ou encerra', () => {
    const { restart, recovery } = make();
    recovery.watch();
    recovery.update('connected');
    recovery.watch();
    recovery.stop();
    vi.advanceTimersByTime(CONNECT_TIMEOUT_MS * 2);
    expect(restart).not.toHaveBeenCalled();
  });

  it('com reserva, se a tentativa depois de um "failed" não der em nada, passa para ela', () => {
    const { restart, recovery } = make();
    recovery.watch();
    recovery.update('connected');
    recovery.update('failed');
    vi.advanceTimersByTime(CONNECT_TIMEOUT_MS);
    expect(restart.mock.calls).toEqual([[1], [2]]);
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
