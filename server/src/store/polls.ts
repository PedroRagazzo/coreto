// Enquetes e roletas.

import type { Id, Poll, Roulette } from '../../../shared/src/models.js';
import type { Db } from '../db/client.js';
import { pollOptionInclude, toPoll, toRoulette } from '../db/mappers.js';

export class PollStore {
  constructor(private readonly db: Db) {}

  async of(messageId: Id): Promise<Poll | null> {
    const row = await this.db.poll.findUnique({ where: { messageId }, include: { options: pollOptionInclude } });
    return row ? toPoll(row) : null;
  }

  /**
   * Vota na opção, ou tira o voto se já era dele. Numa enquete de uma resposta só, votar noutra opção troca o voto.
   * Devolve a enquete atualizada, ou o motivo de não ter votado (`closed`: já encerrada; `unknown`: a opção não é desta enquete).
   */
  async toggleVote(messageId: Id, optionId: Id, userId: Id): Promise<Poll | 'closed' | 'unknown'> {
    const changed = await this.db.$transaction(async (tx) => {
      // Trava a enquete: dois votos do mesmo usuário (duas abas) entram um de cada vez e não deixam duas respostas numa enquete de uma só.
      await tx.$queryRaw`SELECT 1 FROM "Poll" WHERE "messageId" = ${messageId} FOR UPDATE`;
      const poll = await tx.poll.findUnique({ where: { messageId }, include: { options: { select: { id: true } } } });
      if (!poll || !poll.options.some((o) => o.id === optionId)) return 'unknown' as const;
      if (poll.closedAt) return 'closed' as const;
      const ids = poll.options.map((o) => o.id);
      const key = { optionId_userId: { optionId, userId } };
      if (await tx.pollVote.findUnique({ where: key })) {
        await tx.pollVote.delete({ where: key });
      } else {
        if (!poll.multiple) await tx.pollVote.deleteMany({ where: { userId, optionId: { in: ids } } });
        await tx.pollVote.create({ data: { optionId, userId } });
      }
      return 'ok' as const;
    });
    if (changed !== 'ok') return changed;
    return (await this.of(messageId))!;
  }

  /** Encerra a enquete (de novo não faz diferença). Devolve a enquete atualizada, ou `null` se ela não existe. */
  async close(messageId: Id): Promise<Poll | null> {
    const { count } = await this.db.poll.updateMany({ where: { messageId, closedAt: null }, data: { closedAt: new Date() } });
    if (count === 0 && !(await this.db.poll.findUnique({ where: { messageId }, select: { messageId: true } }))) return null;
    return this.of(messageId);
  }

  /**
   * Grava o resultado da roleta, uma vez só: `pick(n)` escolhe uma posição entre `n` opções. Se alguém já girou (ou girou
   * ao mesmo tempo), não muda nada e devolve `already`. `unknown`: a mensagem não é uma roleta.
   */
  async spinRoulette(messageId: Id, userId: Id, pick: (count: number) => number): Promise<Roulette | 'already' | 'unknown'> {
    const row = await this.db.roulette.findUnique({ where: { messageId } });
    if (!row) return 'unknown';
    if (row.resultIndex !== null) return 'already';
    const { count } = await this.db.roulette.updateMany({
      where: { messageId, resultIndex: null },
      data: { resultIndex: pick(row.options.length), spunAt: new Date(), spunById: userId },
    });
    if (count === 0) return 'already';
    return toRoulette(await this.db.roulette.findUniqueOrThrow({ where: { messageId } }));
  }
}
