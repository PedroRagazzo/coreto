// Recuperação de uma conexão de voz que caiu (a do navegador e a do bot de música usam a mesma regra).
//
// Quando a internet oscila (Wi-Fi para 4G, uma queda curta), a conexão passa por "disconnected" e só depois, às vezes
// muitos segundos depois, vira "failed". Esperar o "failed" deixa a pessoa muda esse tempo todo; e tentar uma única vez
// deixa-a muda para sempre se essa tentativa também falhar. Aqui: reinicia o ICE se a conexão continua "disconnected"
// depois de uma pequena carência (muita queda se resolve sozinha nesse prazo) e, se ela vira "failed", tenta de novo com
// esperas cada vez maiores, até desistir.

/** Quanto tempo uma conexão pode ficar "disconnected" antes de reiniciarmos o ICE. */
export const DISCONNECTED_GRACE_MS = 4_000;

/** Esperas antes de cada nova tentativa depois de um "failed": a primeira é na hora, como sempre foi. */
export const RETRY_DELAYS_MS: readonly number[] = [0, 2_000, 5_000, 10_000, 20_000];

export class IceRecovery {
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Falhas seguidas sem a conexão ter voltado. */
  private failures = 0;
  /** A última notícia da conexão foi ruim ("disconnected" ou "failed"). */
  private broken = false;

  /** `restart` reinicia o ICE da conexão (`pc.restartIce()`). */
  constructor(private readonly restart: () => void) {}

  /** Chamar a cada mudança de `connectionState`. */
  update(state: string): void {
    if (state === 'connected' || state === 'closed') this.broken = false;
    else if (state === 'disconnected' || state === 'failed') this.broken = true;
    if (state === 'connected') {
      this.cancel();
      this.failures = 0;
    } else if (state === 'disconnected') {
      this.timer ??= setTimeout(() => this.fire(), DISCONNECTED_GRACE_MS);
    } else if (state === 'failed') {
      this.cancel();
      const delay = RETRY_DELAYS_MS[this.failures++];
      if (delay === undefined) return; // já tentou o bastante
      if (delay === 0) this.restart();
      else this.timer = setTimeout(() => this.fire(), delay);
    } else if (state === 'closed') {
      this.stop();
    }
  }

  /**
   * Há motivo para tentar de novo (a internet ou o servidor voltaram): se a conexão está caída, reinicia o ICE já e zera a
   * conta, mesmo que as tentativas tivessem acabado. Devolve `false` se não havia o que reviver.
   */
  revive(): boolean {
    if (!this.broken) return false;
    this.cancel();
    this.failures = 0;
    this.restart();
    return true;
  }

  /** A conexão foi encerrada: nada mais a tentar. */
  stop(): void {
    this.cancel();
  }

  private fire(): void {
    this.timer = null;
    this.restart();
  }

  private cancel(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
