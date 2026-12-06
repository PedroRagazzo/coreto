// Tentativas repetidas, com esperas cada vez maiores, de algo que pode demorar a voltar (hoje: o servidor de mídia).
//
// Quando o servidor de mídia (LiveKit) cai de vez, a transmissão passa para a malha P2P. Sem tentar de novo, ela ficaria
// ali até o fim da chamada, mesmo com o servidor de volta em segundos (um reinício, um deploy). Aqui: tenta de novo com
// esperas crescentes, só enquanto ainda há motivo (alguém transmitindo ou assistindo), e desiste depois de algumas vezes.

/** Esperas antes de cada tentativa: cobre uns 2 minutos, o tempo de um reinício do servidor. */
export const SFU_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 10_000, 20_000, 40_000, 60_000];

export class RetryLoop {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private attempts = 0;
  private running = false;

  /**
   * `attempt` tenta uma vez e diz se deu certo; `wanted` diz se ainda vale a pena tentar (vence a cada espera, para parar
   * sozinho quando a chamada acaba ou ninguém mais precisa).
   */
  constructor(
    private readonly attempt: () => Promise<boolean>,
    private readonly wanted: () => boolean,
    private readonly delays: readonly number[] = SFU_RETRY_DELAYS_MS,
  ) {}

  /** Começa (ou continua, se já está tentando) a contar as esperas. */
  start(): void {
    if (this.timer || this.running) return;
    this.schedule();
  }

  /** Zera a conta e cancela o que estava marcado: para uma nova rodada de tentativas ou quando acaba a chamada. */
  reset(): void {
    this.stop();
    this.attempts = 0;
  }

  /** Cancela a espera atual sem zerar a conta. */
  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(): void {
    const delay = this.delays[this.attempts];
    if (delay === undefined || !this.wanted()) return; // já tentou o bastante, ou não precisa mais
    this.attempts++;
    this.timer = setTimeout(() => void this.fire(), delay);
  }

  private async fire(): Promise<void> {
    this.timer = null;
    if (!this.wanted()) return;
    this.running = true;
    let ok = false;
    try {
      ok = await this.attempt();
    } catch {
      ok = false;
    } finally {
      this.running = false;
    }
    if (ok) this.attempts = 0;
    else this.schedule();
  }
}
