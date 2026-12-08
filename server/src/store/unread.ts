// Mensagens não lidas: até onde cada pessoa leu e quem precisa de aviso.

import type { Channel, Id, UnreadCount } from '../../../shared/src/models.js';
import { hasPermission, Permission } from '../../../shared/src/permissions.js';
import type { Db } from '../db/client.js';
import type { Store } from '../store.js';

export class UnreadStore {
  constructor(
    private readonly db: Db,
    /** Quem enxerga o quê é com ele. */
    private readonly store: Store,
  ) {}

  /** Canais de texto que a pessoa enxerga, nos espaços dela, e as conversas diretas de que participa. */
  private readablePlaces(userId: Id): { channels: Channel[]; directIds: Id[] } {
    const spaceIds = new Set(this.store.spacesForUser(userId).map((space) => space.id));
    const channels = [...this.store.channels.values()].filter(
      (channel) =>
        channel.kind === 'text' &&
        spaceIds.has(channel.spaceId) &&
        hasPermission(this.store.permissionsFor(userId, channel), Permission.VIEW_CHANNEL),
    );
    const directIds = [...this.store.directs.values()].filter((c) => c.participantIds.includes(userId)).map((c) => c.id);
    return { channels, directIds };
  }

  /**
   * Quantas mensagens de outras pessoas há depois do ponto em que a pessoa leu cada lugar. Um lugar que ela
   * ainda nunca marcou como lido (canal criado depois, conversa nova) conta a partir de quando ela entrou no
   * espaço ou de quando a conversa começou; os lugares que já existiam na migração começam com tudo lido.
   */
  async counts(userId: Id): Promise<UnreadCount[]> {
    const { channels, directIds } = this.readablePlaces(userId);
    const channelIds = channels.map((c) => c.id);
    if (channelIds.length + directIds.length === 0) return [];
    const spaceOf = new Map<Id, Id | null>([...channels.map((c): [Id, Id | null] => [c.id, c.spaceId]), ...directIds.map((id): [Id, null] => [id, null])]);
    const rows = await this.db.$queryRaw<{ id: string; count: number }[]>`
      SELECT p.id, COUNT(*)::int AS count
      FROM (
        SELECT c."id" AS id, mem."joinedAt" AS since
        FROM "Channel" c
        JOIN "Member" mem ON mem."spaceId" = c."spaceId" AND mem."userId" = ${userId}
        WHERE c."id" = ANY(${channelIds}::text[])
        UNION ALL
        SELECT d."id" AS id, d."createdAt" AS since
        FROM "DirectConversation" d
        WHERE d."id" = ANY(${directIds}::text[])
      ) p
      LEFT JOIN "ReadState" r ON r."userId" = ${userId} AND r."channelId" = p.id
      -- Sem COALESCE no JOIN: com ele o banco não usa os índices de Message e varre a tabela toda a cada conexão.
      JOIN "Message" m ON m."channelId" = p.id OR m."directId" = p.id
      WHERE m."createdAt" > COALESCE(r."lastReadAt", p.since)
        AND m."authorId" <> ${userId}
      GROUP BY p.id`;
    return rows.map(({ id, count }) => ({ channelId: id, spaceId: spaceOf.get(id) ?? null, count }));
  }

  /** A pessoa leu o lugar até agora. */
  async markRead(userId: Id, channelId: Id): Promise<void> {
    const lastReadAt = new Date();
    await this.db.readState.upsert({
      where: { userId_channelId: { userId, channelId } },
      create: { userId, channelId, lastReadAt },
      update: { lastReadAt },
    });
  }

  /** Quem recebe um aviso de não lida quando `authorId` escreve neste canal (quem o enxerga) ou conversa. */
  recipients(targetId: Id, authorId: Id): Id[] {
    const direct = this.store.directs.get(targetId);
    if (direct) return direct.participantIds.filter((id) => id !== authorId);
    const channel = this.store.channels.get(targetId);
    if (!channel) return [];
    return this.store
      .membersOf(channel.spaceId)
      .filter((member) => member.userId !== authorId)
      .filter((member) => !this.store.users.get(member.userId)?.isBot)
      .filter((member) => hasPermission(this.store.permissionsFor(member.userId, channel), Permission.VIEW_CHANNEL))
      .map((member) => member.userId);
  }
}
