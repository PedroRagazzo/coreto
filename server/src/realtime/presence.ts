import type { DirectConversation, Id, MentionCount, PresenceStatus, UnreadCount } from '../../../shared/src/models.js';
import { TOO_FAST, type RateLimits } from '../rate-limit.js';
import type { Store } from '../store.js';
import { otherParticipant } from './direct.js';
import { isFunction, messageTarget, storageError } from './guards.js';
import { rooms, type AppSocket, type IO } from './types.js';

/** Conexões abertas por usuário: várias abas contam como uma presença só. */
const connectionCount = new Map<Id, number>();

export function registerPresence(io: IO, socket: AppSocket, store: Store, limits: RateLimits): void {
  const { userId } = socket.data;
  const user = store.users.get(userId);
  if (!user) return;

  void socket.join(rooms.user(userId));
  const count = (connectionCount.get(userId) ?? 0) + 1;
  connectionCount.set(userId, count);
  if (count === 1) setStatus(io, store, userId, 'online');

  const ready = (directs: DirectConversation[], mentions: MentionCount[], unread: UnreadCount[]) =>
    socket.emit('session:ready', {
      user,
      accountName: store.accounts.nameOf(userId) ?? user.displayName,
      spaces: store.spacesForUser(userId),
      directs,
      directUsers: directs
        .flatMap((c) => store.users.get(otherParticipant(c, userId)) ?? [])
        .map((other) => store.userAsSeenBy(userId, other)),
      mentions,
      unread,
      superAdmin: store.isSuperAdmin(userId),
      masks: store.isSuperAdmin(userId) ? store.masks.list() : [],
    });
  // Cada contador falha sozinho: sem ele a sessão funciona do mesmo jeito, só sem o número.
  const counted = <T>(what: string, promise: Promise<T[]>): Promise<T[]> =>
    promise.catch((err: unknown) => {
      console.error(`[session:ready] ${what}`, err);
      return [];
    });
  // Com a máscara, nenhum contador: o que chegou de novo não existe para a pessoa.
  const masked = store.masks.get(userId) !== null;
  void Promise.all([
    counted('conversas', store.conversations.visibleFor(userId)),
    masked ? [] : counted('menções', store.mentions.countsFor(userId)),
    masked ? [] : counted('não lidas', store.unread.counts(userId)),
  ]).then(([directs, mentions, unread]) => ready(directs, mentions, unread));

  // A pessoa leu o canal ou a conversa até agora (só vale onde ela pode ler).
  socket.on('read:mark', (req) => {
    if (!limits.readMark.take(userId)) return;
    // Com a máscara a pessoa não viu o que veio de novo: nada vira "lido", para aparecer quando a máscara acabar.
    if (store.masks.get(userId)) return;
    const target = messageTarget(store, userId, req?.channelId, 'read');
    if (target) store.unread.markRead(userId, target.id).catch((err: unknown) => console.error('[read:mark]', err));
  });

  // O apelido: o nome que os outros veem. O nome da conta (o de entrar) não muda.
  socket.on('account:rename', async (req, ack) => {
    if (!isFunction(ack)) return;
    if (typeof req?.name !== 'string') return ack({ ok: false, error: 'Digite um nome.' });
    if (!limits.rename.take(userId)) return ack(TOO_FAST);
    let result;
    try {
      result = await store.accounts.setNickname(userId, req.name);
    } catch (err) {
      return ack(storageError('account:rename', err));
    }
    if (!result.ok) return ack(result);
    announceRename(io, store, userId);
    ack({ ok: true, data: { displayName: result.displayName } });
  });

  // O recado: a frase curta embaixo do nome.
  socket.on('account:note', async (req, ack) => {
    if (!isFunction(ack)) return;
    if (typeof req?.note !== 'string') return ack({ ok: false, error: 'Escreva o recado.' });
    if (!limits.note.take(userId)) return ack(TOO_FAST);
    try {
      const note = await store.accounts.setNote(userId, req.note);
      io.to([...audienceOf(store, userId), rooms.user(userId)]).emit('user:noted', { userId, note });
      ack({ ok: true, data: { note } });
    } catch (err) {
      ack(storageError('account:note', err));
    }
  });

  socket.on('presence:set', (status) => {
    if (!limits.presence.take(userId)) return;
    if (status === 'online' || status === 'idle' || status === 'dnd') setStatus(io, store, userId, status);
  });

  socket.on('disconnect', () => {
    const remaining = (connectionCount.get(userId) ?? 1) - 1;
    if (remaining > 0) {
      connectionCount.set(userId, remaining);
      return;
    }
    connectionCount.delete(userId);
    setStatus(io, store, userId, 'offline');
  });
}

/** Avisa quem divide um espaço e quem conversa diretamente com o usuário. */
function setStatus(io: IO, store: Store, userId: Id, status: PresenceStatus): void {
  const user = store.users.get(userId);
  if (!user || user.status === status) return;
  user.status = status;
  const audience = audienceOf(store, userId);
  if (audience.length) io.to(audience).emit('presence:update', { userId, status });
}

/** As salas de quem precisa saber de uma mudança nesta conta: quem divide um espaço e quem conversa com ela. */
function audienceOf(store: Store, userId: Id): string[] {
  return [
    ...store.spacesForUser(userId).map((space) => rooms.space(space.id)),
    ...store.conversations.listFor(userId).map((c) => rooms.user(otherParticipant(c, userId))),
  ];
}

/** O apelido mudou: avisa quem divide um espaço, quem conversa com a pessoa e as outras abas dela. */
function announceRename(io: IO, store: Store, userId: Id): void {
  const displayName = store.users.get(userId)?.displayName;
  if (displayName === undefined) return;
  io.to([...audienceOf(store, userId), rooms.user(userId)]).emit('user:renamed', { userId, displayName });
}

/** A foto de perfil mudou: avisa também as outras abas da própria pessoa. */
export function announceAvatar(io: IO, store: Store, userId: Id): void {
  const avatarId = store.users.get(userId)?.avatarId ?? null;
  io.to([...audienceOf(store, userId), rooms.user(userId)]).emit('user:updated', { userId, avatarId });
}
