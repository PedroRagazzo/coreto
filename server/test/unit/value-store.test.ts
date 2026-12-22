import { describe, expect, it, vi } from 'vitest';
import { valueStore } from '../../../shared/src/value-store.js';

describe('valueStore', () => {
  it('guarda o valor e avisa quem assinou a cada mudança', () => {
    const store = valueStore(1);
    const listener = vi.fn();
    store.subscribe(listener);
    store.set(2);
    expect(store.get()).toBe(2);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('o mesmo valor não avisa, e quem cancelou a assinatura também não é avisado', () => {
    const store = valueStore('a');
    const listener = vi.fn();
    const stop = store.subscribe(listener);
    store.set('a');
    stop();
    store.set('b');
    expect(listener).not.toHaveBeenCalled();
  });
});
