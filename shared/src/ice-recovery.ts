// Recuperação de uma conexão de voz que caiu (a do navegador e a do bot de música usam a mesma regra).
//
// Quando a internet oscila (Wi-Fi para 4G, uma queda curta), a conexão passa por "disconnected" e só depois, às vezes
// muitos segundos depois, vira "failed". Esperar o "failed" deixa a pessoa muda esse tempo todo; e tentar uma única vez
// deixa-a muda para sempre se essa tentativa também falhar. Aqui: reinicia o ICE se a conexão continua "disconnected"
// depois de uma pequena carência (muita queda se resolve sozinha nesse prazo) e, se ela vira "failed", tenta de novo com
// esperas cada vez maiores, até desistir.

import { FALLBACK_AFTER_FAILURES } from './ice-config.js';

/** Quanto tempo uma conexão pode ficar "disconnected" antes de reiniciarmos o ICE. */
export const DISCONNECTED_GRACE_MS = 4_000;

/** Esperas antes de cada nova tentativa depois de um "failed": a primeira é na hora, como sempre foi. */
export const RETRY_DELAYS_MS: readonly number[] = [0, 2_000, 5_000, 10_000, 20_000];

/** Com uma retransmissão de reserva à disposição, quanto esperar a conexão se firmar antes de passar para ela. */
export const CONNECT_TIMEOUT_MS = 15_000;

export class IceRecovery {
  private deadline: ReturnType<typeof setTimeout> | null = null;
  /** Há reserva: vale pôr prazo também na tentativa que vem depois de um "failed". */
  private hasFallback = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Falhas seguidas sem a conexão ter voltado. */
  private failures = 0;
  /** A última notícia da conexão foi ruim ("disconnected" ou "failed"). */
  private broken = false;

  /** `restart` reinicia o ICE da conexão (`pc.restartIce()`) e recebe quantas falhas seguidas houve. */
  constructor(private readonly restart: (failures: number) => void) {}

  /**
   * Põe prazo para a conexão se firmar. Sem nenhum candidato (só retransmissão, e ela fora do ar) a conexão fica em "new"
   * e nunca vira "failed"; no prazo, ela é reiniciada como quem já falhou o bastante para usar a reserva.
   */
  watch(): void {
    this.hasFallback = true;
    this.disarm();
    this.deadline = setTimeout(() => {
      this.deadline = null;
      this.failures = Math.max(this.failures, FALLBACK_AFTER_FAILURES);
      this.restart(this.failures);
    }, CONNECT_TIMEOUT_MS);
  }

  /** Chamar a cada mudança de `connectionState`. */
  update(state: string): void {
    if (state === 'connected' || state === 'closed') this.broken = false;
    else if (state === 'disconnected' || state === 'failed') this.broken = true;
    if (state === 'connected') {
      this.disarm();
      this.cancel();
      this.failures = 0;
    } else if (state === 'disconnected') {
      this.timer ??= setTimeout(() => this.fire(), DISCONNECTED_GRACE_MS);
    } else if (state === 'failed') {
      this.cancel();
      const delay = RETRY_DELAYS_MS[this.failures++];
      if (delay === undefined) return; // já tentou o bastante
      if (this.hasFallback && this.failures === 1) this.watch();
      if (delay === 0) this.restart(this.failures);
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
    this.restart(0);
    return true;
  }

  /** A conexão foi encerrada: nada mais a tentar. */
  stop(): void {
    this.disarm();
    this.cancel();
  }

  private fire(): void {
    this.timer = null;
    this.restart(this.failures);
  }

  private disarm(): void {
    if (this.deadline) clearTimeout(this.deadline);
    this.deadline = null;
  }

  private cancel(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
