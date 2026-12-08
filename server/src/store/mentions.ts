// As menções que a pessoa ainda não viu.

import type { Channel, Id, MentionCount } from '../../../shared/src/models.js';
import type { Db } from '../db/client.js';

export class MentionStore {
  constructor(
    private readonly db: Db,
    private readonly channels: Map<Id, Channel>,
  ) {}

  /** Menções não vistas do usuário, por canal. */
  async countsFor(userId: Id): Promise<MentionCount[]> {
    const groups = await this.db.mention.groupBy({ by: ['channelId'], where: { userId }, _count: { _all: true } });
    return groups.flatMap(({ channelId, _count }) => {
      const channel = this.channels.get(channelId);
      return channel ? [{ channelId, spaceId: channel.spaceId, count: _count._all }] : [];
    });
  }

  async count(userId: Id, channelId: Id): Promise<number> {
    return this.db.mention.count({ where: { userId, channelId } });
  }

  /** Quem tem menção não vista nesta mensagem. */
  async inMessage(messageId: Id): Promise<Id[]> {
    const rows = await this.db.mention.findMany({ where: { messageId }, select: { userId: true } });
    return rows.map((r) => r.userId);
  }

  /** Quem tem menção não vista neste canal. */
  async inChannel(channelId: Id): Promise<Id[]> {
    const rows = await this.db.mention.findMany({ where: { channelId }, distinct: ['userId'], select: { userId: true } });
    return rows.map((r) => r.userId);
  }

  async clear(userId: Id, channelId: Id): Promise<void> {
    await this.db.mention.deleteMany({ where: { userId, channelId } });
  }
}
