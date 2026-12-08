// As mensagens: histórico, busca, envio, edição e fixadas. Nada fica em memória.

import type { DirectConversation, Id, Message } from '../../../shared/src/models.js';
import type { NewPoll, NewRoulette } from '../../../shared/src/polls.js';
import type { MessageContext } from '../../../shared/src/protocol.js';
import { searchKey } from '../../../shared/src/search.js';
import type { Db } from '../db/client.js';
import { messageInclude, replyParentSelect, toMessage } from '../db/mappers.js';
import { visibleToMask, type MaskView } from '../mask.js';

/** Um anexo do pedido não existe, é de outra pessoa ou já está em outra mensagem. */
export class AttachmentUnavailableError extends Error {
  constructor() {
    super('Anexo indisponível. Envie o arquivo de novo.');
  }
}

/** Quem ganha e quem perde a menção de uma mensagem ao editá-la. */
export interface MentionChanges {
  channelId: Id;
  added: Id[];
  removed: Id[];
}

/** Posição de uma mensagem no histórico (o id desempata o mesmo milissegundo). */
type Cursor = { id: Id; createdAt: Date };

export class MessageStore {
  constructor(
    private readonly db: Db,
    /** Para saber se um destino é conversa direta (e anotar nela a hora da última mensagem). */
    private readonly directs: Map<Id, DirectConversation>,
  ) {}

  private targetWhere(targetId: Id) {
    return this.directs.has(targetId) ? { directId: targetId } : { channelId: targetId };
  }

  /** Antes (`older`) ou depois (`newer`) de uma posição, desempatando pelo id. */
  private static beyond(cursor: Cursor, direction: 'older' | 'newer') {
    const cmp = direction === 'older' ? 'lt' : 'gt';
    return { OR: [{ createdAt: { [cmp]: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { [cmp]: cursor.id } }] };
  }

  /** Até `take` mensagens a partir do cursor, em ordem cronológica. Sem cursor, as mais recentes. */
  private async page(targetId: Id, cursor: Cursor | null, direction: 'older' | 'newer', take: number, view: MaskView | null) {
    const order = direction === 'older' ? 'desc' : 'asc';
    const rows = await this.db.message.findMany({
      // O filtro da máscara vai na própria consulta: assim uma página incompleta continua querendo dizer "chegou ao começo".
      where: { ...this.targetWhere(targetId), ...(cursor && MessageStore.beyond(cursor, direction)), AND: [visibleToMask(view)] },
      orderBy: [{ createdAt: order }, { id: order }],
      take,
      include: messageInclude,
    });
    return this.toMessages(direction === 'older' ? rows.reverse() : rows);
  }

  /** Converte as linhas em mensagens, buscando de uma vez só as mensagens respondidas. */
  private async toMessages(rows: Parameters<typeof toMessage>[0][]): Promise<Message[]> {
    const ids = [...new Set(rows.flatMap((row) => (row.replyToId ? [row.replyToId] : [])))];
    const parents = ids.length > 0 ? await this.db.message.findMany({ where: { id: { in: ids } }, select: replyParentSelect }) : [];
    const byId = new Map(parents.map((parent) => [parent.id, parent]));
    return rows.map((row) => toMessage(row, byId));
  }

  private async cursorOf(messageId: Id): Promise<Cursor | null> {
    return this.db.message.findUnique({ where: { id: messageId }, select: { id: true, createdAt: true } });
  }

  /**
   * Mensagens de um canal ou conversa em ordem cronológica: as mais recentes,
   * as anteriores a `before` ou as seguintes a `after`.
   */
  async history(
    targetId: Id,
    { before, after }: { before?: Id; after?: Id } = {},
    limit = 50,
    view: MaskView | null = null,
  ): Promise<Message[]> {
    if (after) {
      const cursor = await this.cursorOf(after);
      return cursor ? this.page(targetId, cursor, 'newer', limit, view) : [];
    }
    const cursor = before ? await this.cursorOf(before) : null;
    if (before && !cursor) return [];
    return this.page(targetId, cursor, 'older', limit, view);
  }

  /** A mensagem com até `size` vizinhas, metade de cada lado, e se o histórico acaba antes ou depois. */
  async context(message: Message, size = 50, view: MaskView | null = null): Promise<Omit<MessageContext, 'channelId'>> {
    const cursor = { id: message.id, createdAt: new Date(message.createdAt) };
    const half = Math.floor(size / 2);
    // Uma a mais de cada lado só para saber se o histórico continua.
    const [older, newer] = await Promise.all([
      this.page(message.channelId, cursor, 'older', half + 1, view),
      this.page(message.channelId, cursor, 'newer', half + 1, view),
    ]);
    return {
      messages: [...older.slice(-half), message, ...newer.slice(0, half)],
      reachedStart: older.length <= half,
      reachedEnd: newer.length <= half,
    };
  }

  /**
   * Busca da mais recente para a mais antiga. Todas as palavras precisam
   * aparecer no texto normalizado (sem acentos, minúsculo).
   */
  async search(
    where: { channelIds?: Id[]; directId?: Id; words: string[]; authorId?: Id; has?: 'image' | 'file' | 'link'; before?: Id },
    limit = 25,
    view: MaskView | null = null,
  ): Promise<{ messages: Message[]; total: number }> {
    const filter = {
      ...(where.directId ? { directId: where.directId } : { channelId: { in: where.channelIds ?? [] } }),
      ...(where.authorId && { authorId: where.authorId }),
      // Imagem tem dimensões; arquivo, não.
      ...(where.has === 'image' && { attachments: { some: { width: { not: null }, expiredAt: null } } }),
      ...(where.has === 'file' && { attachments: { some: { width: null, expiredAt: null } } }),
      AND: [
        visibleToMask(view),
        // O Prisma passa `contains` direto para o LIKE: sem escape, "%" e "_" seriam curingas.
        ...where.words.map((word) => ({ searchText: { contains: word.replace(/[\\%_]/g, '\\$&') } })),
        ...(where.has === 'link'
          ? [{ OR: [{ searchText: { contains: 'http://' } }, { searchText: { contains: 'https://' } }] }]
          : []),
      ],
    };
    const cursor = where.before ? await this.cursorOf(where.before) : null;
    const [total, rows] = await Promise.all([
      this.db.message.count({ where: filter }),
      this.db.message.findMany({
        where: { ...filter, ...(cursor && MessageStore.beyond(cursor, 'older')) },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit,
        include: messageInclude,
      }),
    ]);
    return { total, messages: await this.toMessages(rows) };
  }

  /**
   * Horário estritamente crescente para mensagens. O banco guarda milissegundos;
   * duas mensagens no mesmo milissegundo empatariam e o desempate pelo id (UUID
   * aleatório) poderia inverter a ordem no histórico.
   */
  private nextMessageTime(): Date {
    this.lastMessageTime = Math.max(Date.now(), this.lastMessageTime + 1);
    return new Date(this.lastMessageTime);
  }
  private lastMessageTime = 0;

  /**
   * Grava a mensagem com os anexos (já enviados por `authorId` e ainda soltos)
   * e as menções de canal, tudo ou nada.
   */
  async add(
    targetId: Id,
    authorId: Id,
    content: string,
    {
      attachmentIds = [],
      mentions = [],
      replyToId = null,
      poll,
      roulette,
    }: { attachmentIds?: Id[]; mentions?: Id[]; replyToId?: Id | null; poll?: NewPoll; roulette?: NewRoulette } = {},
  ): Promise<Message> {
    const createdAt = this.nextMessageTime();
    const direct = this.directs.get(targetId);
    const row = await this.db.$transaction(async (tx) => {
      const message = await tx.message.create({
        data: {
          ...(direct ? { directId: targetId } : { channelId: targetId }),
          authorId,
          content,
          searchText: searchKey(content),
          createdAt,
          replyToId,
          ...(poll && {
            poll: {
              create: {
                multiple: poll.multiple,
                options: { create: poll.options.map((text, position) => ({ text, position })) },
              },
            },
          }),
          ...(roulette && { roulette: { create: { options: roulette.options } } }),
        },
      });
      for (const [position, id] of attachmentIds.entries()) {
        const { count } = await tx.attachment.updateMany({
          where: { id, uploaderId: authorId, messageId: null },
          data: { messageId: message.id, position },
        });
        if (count !== 1) throw new AttachmentUnavailableError();
      }
      if (mentions.length > 0) {
        await tx.mention.createMany({ data: mentions.map((userId) => ({ messageId: message.id, userId, channelId: targetId })) });
      }
      if (direct) await tx.directConversation.update({ where: { id: targetId }, data: { lastMessageAt: createdAt } });
      return tx.message.findUniqueOrThrow({ where: { id: message.id }, include: messageInclude });
    });
    if (direct) direct.lastMessageAt = createdAt.toISOString();
    return (await this.toMessages([row]))[0];
  }

  async find(messageId: Id): Promise<Message | null> {
    const row = await this.db.message.findUnique({ where: { id: messageId }, include: messageInclude });
    return row ? (await this.toMessages([row]))[0] : null;
  }

  /** Quem escreveu a mensagem `messageId`, se ela está neste canal ou conversa (só dá para responder a algo do mesmo lugar). */
  async authorIn(targetId: Id, messageId: Id): Promise<Id | null> {
    const row = await this.db.message.findFirst({ where: { id: messageId, ...this.targetWhere(targetId) }, select: { authorId: true } });
    return row?.authorId ?? null;
  }

  // ── Fixadas ────────────────────────────────────────────────────────────────

  /** As mensagens fixadas do canal ou da conversa, da fixação mais recente para a mais antiga. */
  async pinned(targetId: Id, limit: number, view: MaskView | null = null): Promise<Message[]> {
    const rows = await this.db.message.findMany({
      where: { ...this.targetWhere(targetId), pinnedAt: { not: null }, AND: [visibleToMask(view)] },
      orderBy: [{ pinnedAt: 'desc' }, { id: 'desc' }],
      take: limit,
      include: messageInclude,
    });
    return this.toMessages(rows);
  }

  /**
   * Fixa a mensagem, ou desafixa. Fixar o que já está fixado não muda nada (nem a hora). Devolve `full` se o lugar já tem
   * `max` fixadas, ou a mensagem atualizada.
   */
  async setPinned(message: Message, userId: Id, pinned: boolean, max: number): Promise<Message | 'full'> {
    if (pinned && message.pinnedAt === null) {
      const count = await this.db.message.count({ where: { ...this.targetWhere(message.channelId), pinnedAt: { not: null } } });
      if (count >= max) return 'full';
    }
    if (pinned === (message.pinnedAt !== null)) return message;
    const row = await this.db.message.update({
      where: { id: message.id },
      data: pinned ? { pinnedAt: new Date(), pinnedById: userId } : { pinnedAt: null, pinnedById: null },
      include: messageInclude,
    });
    return (await this.toMessages([row]))[0];
  }

  // ── Edição ─────────────────────────────────────────────────────────────────

  async edit(messageId: Id, content: string, mentions?: MentionChanges): Promise<Message> {
    const [row] = await this.db.$transaction([
      this.db.message.update({
        where: { id: messageId },
        data: { content, searchText: searchKey(content), editedAt: new Date() },
        include: messageInclude,
      }),
      this.db.mention.deleteMany({ where: { messageId, userId: { in: mentions?.removed ?? [] } } }),
      this.db.mention.createMany({
        data: (mentions?.added ?? []).map((userId) => ({ messageId, userId, channelId: mentions!.channelId })),
        skipDuplicates: true,
      }),
    ]);
    return (await this.toMessages([row]))[0];
  }

  /** Apaga a mensagem; anexos e menções vão junto (os arquivos dos anexos ficam com quem chamou). */
  async delete(messageId: Id): Promise<void> {
    await this.db.message.delete({ where: { id: messageId } });
  }
}
