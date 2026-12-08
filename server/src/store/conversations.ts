// As conversas diretas. Elas ficam na memória do `Store` (`store.directs`); aqui está o que se faz com elas.

import type { DirectConversation, Id } from '../../../shared/src/models.js';
import type { Db } from '../db/client.js';
import { toDirect } from '../db/mappers.js';
import { visibleToMask, type MaskView } from '../mask.js';

export class ConversationStore {
  constructor(
    private readonly db: Db,
    private readonly directs: Map<Id, DirectConversation>,
    /** Com o que a conta está olhando: `null` sem máscara. */
    private readonly viewOf: (userId: Id) => MaskView | null,
  ) {}

  /** Devolve a conversa entre duas pessoas, criando-a na primeira vez. */
  async between(a: Id, b: Id): Promise<DirectConversation> {
    const cached = [...this.directs.values()].find(
      ({ participantIds: [x, y] }) => (x === a && y === b) || (x === b && y === a),
    );
    if (cached) return cached;

    // O menor id fica em userAId: a restrição única impede o par duplicado.
    const [userAId, userBId] = [a, b].sort();
    const row = await this.db.directConversation.upsert({
      where: { userAId_userBId: { userAId, userBId } },
      create: { userAId, userBId },
      update: {},
    });
    const conversation = this.directs.get(row.id) ?? toDirect(row);
    this.directs.set(conversation.id, conversation);
    return conversation;
  }

  /** A conversa, se ela existir e o usuário participar dela. */
  find(userId: Id, conversationId: Id): DirectConversation | null {
    const conversation = this.directs.get(conversationId);
    return conversation?.participantIds.includes(userId) ? conversation : null;
  }

  /** Conversas com pelo menos uma mensagem, da mais recente para a mais antiga. */
  listFor(userId: Id): DirectConversation[] {
    return [...this.directs.values()]
      .filter((c) => c.lastMessageAt !== null && c.participantIds.includes(userId))
      .sort((a, b) => b.lastMessageAt!.localeCompare(a.lastMessageAt!));
  }

  /**
   * A conversa como a pessoa a vê: com a máscara, a data é a da última mensagem visível (a hora de uma mensagem escondida
   * não aparece), ou `null` se não há nenhuma.
   */
  async asSeenBy(userId: Id, conversation: DirectConversation): Promise<DirectConversation> {
    const view = this.viewOf(userId);
    if (!view || !conversation.lastMessageAt || Date.parse(conversation.lastMessageAt) < view.since.getTime()) return conversation;
    const last = await this.db.message.findFirst({
      where: { directId: conversation.id, ...visibleToMask(view) },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    return { ...conversation, lastMessageAt: last?.createdAt.toISOString() ?? null };
  }

  /** As conversas diretas de quem pede. Com a máscara, só as que têm algo que a pessoa pode ver, nessa ordem. */
  async visibleFor(userId: Id): Promise<DirectConversation[]> {
    const all = this.listFor(userId);
    if (!this.viewOf(userId)) return all;
    const seen = await Promise.all(all.map((conversation) => this.asSeenBy(userId, conversation)));
    return seen.filter((c) => c.lastMessageAt !== null).sort((a, b) => b.lastMessageAt!.localeCompare(a.lastMessageAt!));
  }
}
