// Um valor que muda muitas vezes por minuto e que só interessa a alguns pontos da tela (quem está falando, a qualidade da
// conexão). No estado global, cada mudança redesenha a interface inteira; aqui, cada ponto assina só o pedaço que lê.

export interface ValueStore<T> {
  get(): T;
  set(value: T): void;
  /** Avisa a cada mudança; devolve o que cancela. */
  subscribe(listener: () => void): () => void;
}

export function valueStore<T>(initial: T): ValueStore<T> {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next) {
      if (Object.is(next, value)) return;
      value = next;
      for (const listener of [...listeners]) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
