// As reações às mensagens.

import type { Id, Reaction } from '../../../shared/src/models.js';
import type { Db } from '../db/client.js';
import { toReactions } from '../db/mappers.js';

export class ReactionStore {
  constructor(private readonly db: Db) {}

  /** As reações de uma mensagem, agrupadas por emoji. */
  async of(messageId: Id): Promise<Reaction[]> {
    return toReactions(await this.db.reaction.findMany({ where: { messageId }, orderBy: { createdAt: 'asc' }, select: { emoji: true, userId: true } }));
  }

  /**
   * Reage com o emoji, ou tira a reação se já existia. Um emoji novo não entra se a mensagem já tem `maxKinds`
   * emojis diferentes (`full`).
   */
  async toggle(messageId: Id, userId: Id, emoji: string, maxKinds: number): Promise<'added' | 'removed' | 'full'> {
    return this.db.$transaction(async (tx) => {
      const key = { messageId_userId_emoji: { messageId, userId, emoji } };
      if (await tx.reaction.findUnique({ where: key })) {
        await tx.reaction.delete({ where: key });
        return 'removed';
      }
      const known = await tx.reaction.findFirst({ where: { messageId, emoji }, select: { emoji: true } });
      if (!known) {
        const kinds = await tx.reaction.findMany({ where: { messageId }, distinct: ['emoji'], select: { emoji: true } });
        if (kinds.length >= maxKinds) return 'full';
      }
      await tx.reaction.create({ data: { messageId, userId, emoji } });
      return 'added';
    });
  }
}
