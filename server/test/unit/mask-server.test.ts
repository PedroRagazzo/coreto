// A máscara de conta no servidor de verdade (sockets, presença e salas de voz), com um banco de mentira em memória:
// roda em qualquer computador. O que depende de consultas ao banco (histórico, busca, não lidas) é testado em
// test/integration/mask.test.ts, com o PostgreSQL.

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { io as connectSocket } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_EVERYONE_PERMISSIONS } from '../../../shared/src/permissions.js';
import type { ServerToClientEvents, VoiceJoinResult } from '../../../shared/src/protocol.js';
import { startServer, type RunningServer } from '../../src/app.js';
import { hashToken, type Db } from '../../src/db/client.js';
import type { MusicBot } from '../../src/music/bot.js';
import { Store } from '../../src/store.js';
import { iceConfigFromEnv } from '../../src/turn.js';
import { expectNoEvent, nextEvent, ok, type TestSocket } from '../support/harness.js';

const DAY = 24 * 60 * 60_000;
const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString();
const tokenOf = (id: string) => `token-de-teste-${id}`;

interface UserRow {
  id: string;
  displayName: string;
  loginName: string;
  avatarColor: string;
  isBot: boolean;
  maskedSince: Date | null;
  maskedUntil: Date | null;
}

/** Só o que o servidor lê do banco nestes testes. */
function fakeDb() {
  const ids = ['admin', 'ana', 'bruno'];
  const users: UserRow[] = ids.map((id) => ({ id, displayName: id, loginName: id, avatarColor: '#2bb39a', isBot: false, maskedSince: null, maskedUntil: null }));
  const all = <T>(rows: T[]) => ({ findMany: async () => rows });
  const channel = (id: string, kind: 'TEXT' | 'VOICE', name: string) => ({
    id, kind, name, spaceId: 's', categoryId: null, position: 0, topic: null, keepFiles: false, overwrites: [],
  });
  const db = {
    user: {
      findMany: async () => users,
      update: async ({ where, data }: { where: { id: string }; data: Partial<UserRow> }) => Object.assign(users.find((u) => u.id === where.id)!, data),
    },
    avatar: all([]),
    space: all([{ id: 's', name: 'Turma', ownerId: 'admin', iconUrl: null }]),
    role: all([{ id: 's', spaceId: 's', name: '@everyone', color: null, position: 0, permissions: BigInt(DEFAULT_EVERYONE_PERMISSIONS), hoist: false }]),
    category: all([]),
    channel: all([channel('texto', 'TEXT', 'geral'), channel('voz', 'VOICE', 'Geral')]),
    member: all(ids.map((userId) => ({ spaceId: 's', userId, nickname: null, tag: null, tagColor: null, joinedAt: new Date(), roles: [] }))),
    // Ana e Bruno já conversaram; a última mensagem é de depois de qualquer máscara ligada nestes testes.
    directConversation: all([{ id: 'dm', userAId: 'ana', userBId: 'bruno', lastMessageAt: new Date(Date.now() + 60_000) }]),
    session: {
      findUnique: async ({ where }: { where: { tokenHash: string } }) => {
        const userId = ids.find((id) => hashToken(tokenOf(id)) === where.tokenHash);
        return userId ? { userId } : null;
      },
    },
    mention: { groupBy: async () => [], deleteMany: vi.fn(async () => ({ count: 0 })) },
    readState: { upsert: vi.fn(async () => ({})) },
    message: { findMany: async () => [], findFirst: async () => null, count: async () => 0 },
    $queryRaw: async () => [],
  };
  return { db: db as unknown as Db, users, markRead: db.readState.upsert, clearMentions: db.mention.deleteMany };
}

type Ready = Parameters<ServerToClientEvents['session:ready']>[0];

describe('máscara de conta no servidor', () => {
  let server: RunningServer;
  let store: Store;
  let database: ReturnType<typeof fakeDb>;
  let uploadDir: string;
  const sockets: TestSocket[] = [];
  const bot = {
    playFromPanel: vi.fn(async () => ({ ok: true as const, message: 'tocando' })),
    controlFromPanel: vi.fn(async () => ({ ok: true as const })),
    onMessage: vi.fn(),
    sessionStarted: vi.fn(),
    sessionEnded: vi.fn(),
    shutdown: () => {},
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    database = fakeDb();
    uploadDir = await mkdtemp(join(tmpdir(), 'coreto-mask-'));
    store = await Store.load(database.db);
    store.setSuperAdmins(['admin']);
    server = await startServer(store, {
      port: 0,
      clientOrigins: [],
      uploadDir,
      ice: iceConfigFromEnv({}),
      sfu: { url: 'ws://sfu.test', ready: () => true, token: () => 'acesso' } as never,
      embeds: { preview: async () => null, image: async () => null },
      music: async () => bot as unknown as MusicBot,
    });
  });
  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.disconnect();
    await server.close();
    await rm(uploadDir, { recursive: true, force: true });
  });

  async function connect(id: string): Promise<{ socket: TestSocket; ready: Ready }> {
    const socket: TestSocket = connectSocket(`http://localhost:${server.port}`, {
      auth: { token: tokenOf(id) }, transports: ['websocket'], reconnection: false, forceNew: true,
    });
    sockets.push(socket);
    const ready = await new Promise<Ready>((resolve, reject) => {
      socket.once('session:ready', resolve);
      socket.once('connect_error', reject);
    });
    return { socket, ready };
  }

  const enterSpace = async (socket: TestSocket) => ok(await socket.emitWithAck('space:join', 's'));
  const joinVoice = async (socket: TestSocket): Promise<VoiceJoinResult> => ok(await socket.emitWithAck('voice:join', { channelId: 'voz' }));
  const mask = async (admin: TestSocket, userId: string, until: string | null) => admin.emitWithAck('account:mask', { userId, until });
  /** Guarda tudo o que chega de um evento, para conferir depois que nada vazou. */
  function record<E extends 'voice:update'>(socket: TestSocket, event: E) {
    const seen: Parameters<ServerToClientEvents[E]>[0][] = [];
    socket.on(event, ((payload: Parameters<ServerToClientEvents[E]>[0]) => seen.push(payload)) as never);
    return seen;
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

  /** Ana com a máscara, já reconectada, e Bruno na chamada. */
  async function maskedAna() {
    const admin = await connect('admin');
    const bruno = await connect('bruno');
    await enterSpace(bruno.socket);
    await joinVoice(bruno.socket);
    ok(await mask(admin.socket, 'ana', inDays(7)));
    const ana = await connect('ana');
    const snapshot = await enterSpace(ana.socket);
    return { admin, ana, bruno, snapshot };
  }

  it('só o administrador geral liga a máscara, e nunca em si mesmo', async () => {
    const admin = await connect('admin');
    const bruno = await connect('bruno');
    expect((await mask(bruno.socket, 'ana', inDays(1))).ok).toBe(false);
    expect((await mask(admin.socket, 'admin', inDays(1))).ok).toBe(false);
    expect((await mask(admin.socket, 'ninguem', inDays(1))).ok).toBe(false);
    expect((await mask(admin.socket, 'ana', inDays(-1))).ok).toBe(false);
    expect(store.masks.list()).toEqual([]);
  });

  it('guarda no banco, avisa os administradores e manda a conta recarregar', async () => {
    const admin = await connect('admin');
    const ana = await connect('ana');
    const reload = nextEvent(ana.socket, 'session:reload' as never);
    const told = nextEvent(admin.socket, 'account:masks' as never);

    const masks = ok(await mask(admin.socket, 'ana', inDays(7)));
    await reload;
    expect(masks).toMatchObject([{ userId: 'ana' }]);
    expect(await told).toMatchObject({ masks: [{ userId: 'ana' }] });
    const row = database.users.find((u) => u.id === 'ana')!;
    expect(row.maskedSince).toBeInstanceOf(Date);
    expect(row.maskedUntil!.getTime()).toBeGreaterThan(Date.now() + 6 * DAY);

    // Mudar o prazo não muda desde quando as mensagens estão escondidas.
    const since = row.maskedSince;
    ok(await mask(admin.socket, 'ana', inDays(2)));
    expect(row.maskedSince).toEqual(since);

    // Só o administrador geral fica sabendo quem está com a máscara.
    expect((await connect('admin')).ready.masks).toMatchObject([{ userId: 'ana' }]);
    expect((await connect('bruno')).ready.masks).toEqual([]);
    expect((await connect('ana')).ready.masks).toEqual([]);
  });

  it('a máscara continua depois que o servidor reinicia', async () => {
    const admin = await connect('admin');
    ok(await mask(admin.socket, 'ana', inDays(7)));
    const reloaded = await Store.load(database.db);
    expect(reloaded.masks.get('ana')).not.toBeNull();
    expect(reloaded.masks.get('bruno')).toBeNull();
  });

  it('com a máscara, ninguém aparece online e as chamadas aparecem vazias', async () => {
    const { ana, bruno, snapshot } = await maskedAna();
    expect(snapshot.voice).toEqual([]);
    expect(snapshot.users.filter((u) => u.status !== 'offline').map((u) => u.id)).toEqual(['ana']);

    // Os outros continuam vendo tudo.
    const normal = await enterSpace(bruno.socket);
    expect(normal.voice.map((p) => p.userId)).toEqual(['bruno']);
    expect(normal.users.find((u) => u.id === 'bruno')!.status).toBe('online');
  });

  it('com a máscara, nada de novo chega ao vivo', async () => {
    const { admin, ana, bruno } = await maskedAna();
    await enterSpace(admin.socket);
    const quiet = Promise.all(
      (['presence:update', 'typing', 'message:new', 'voice:update', 'unread:bump'] as const).map((event) => expectNoEvent(ana.socket, event)),
    );
    const seen = nextEvent(admin.socket, 'message:new');
    bruno.socket.emit('presence:set', 'idle');
    bruno.socket.emit('typing:start', { channelId: 'texto' });
    bruno.socket.emit('voice:state', { muted: true, deafened: false });
    server.io.to('channel:texto').emit('message:new', { id: 'm', channelId: 'texto', authorId: 'bruno' } as never);
    server.io.to('user:ana').emit('unread:bump', { channelId: 'texto', spaceId: 's' });
    await seen;
    await quiet;
  });

  it('com a máscara, abrir uma conversa direta não revela quem está online nem quando chegou o que ela não vê', async () => {
    const { ana, bruno } = await maskedAna();
    const opened = ok(await ana.socket.emitWithAck('dm:open', { userId: 'bruno' }));
    expect(opened.users).toMatchObject([
      { id: 'ana', status: 'online' },
      { id: 'bruno', status: 'offline' },
    ]);
    expect(opened.conversation).toMatchObject({ id: 'dm', lastMessageAt: null });

    // Para o outro lado, nada muda.
    const other = ok(await bruno.socket.emitWithAck('dm:open', { userId: 'ana' }));
    expect(other.users.map((u) => u.status)).toEqual(['online', 'online']);
    expect(other.conversation.lastMessageAt).not.toBeNull();
  });

  it('quem está com a máscara entra numa chamada sozinho, e ninguém fica sabendo', async () => {
    const { admin, ana, bruno } = await maskedAna();
    await enterSpace(admin.socket);
    const anaSees = record(ana.socket, 'voice:update');
    const brunoSees = record(bruno.socket, 'voice:update');
    const adminSees = record(admin.socket, 'voice:update');
    const quiet = Promise.all([expectNoEvent(bruno.socket, 'voice:signal'), expectNoEvent(bruno.socket, 'voice:peer-left')]);

    const joined = await joinVoice(ana.socket);
    expect(joined).toMatchObject({ peers: [], sfu: false });
    ana.socket.emit('voice:state', { muted: true, deafened: false });
    ana.socket.emit('voice:signal', { to: 'bruno', signal: { kind: 'candidate', candidate: {} } });
    expect((await ana.socket.emitWithAck('stream:watch', { userId: 'bruno' })).ok).toBe(false);
    expect((await ana.socket.emitWithAck('sfu:token')).ok).toBe(false);
    expect((await ana.socket.emitWithAck('stream:preview:get', { userId: 'bruno' })).ok).toBe(false);
    await settle();

    expect(anaSees.at(-1)).toMatchObject({ channelId: 'voz', participants: [{ userId: 'ana', muted: true }] });
    expect(anaSees.every((u) => u.participants.every((p) => p.userId === 'ana'))).toBe(true);
    for (const update of [...brunoSees, ...adminSees]) expect(update.participants.map((p) => p.userId)).not.toContain('ana');
    expect(bot.sessionStarted).toHaveBeenCalledTimes(1); // só o Bruno

    // Quem entra depois também não a encontra.
    expect((await joinVoice(admin.socket)).peers).toEqual(['bruno']);
    const mute = expectNoEvent(ana.socket, 'voice:signal');
    admin.socket.emit('voice:signal', { to: 'ana', signal: { kind: 'candidate', candidate: {} } });
    await mute;

    ana.socket.emit('voice:leave');
    await settle();
    expect(anaSees.at(-1)).toEqual({ channelId: 'voz', participants: [] });
    await quiet;
  });

  it('o que a pessoa abre com a máscara não conta como lido: tirando, ela ainda vê o que perdeu', async () => {
    const { ana, bruno } = await maskedAna();
    ana.socket.emit('read:mark', { channelId: 'texto' });
    ana.socket.emit('mentions:ack', { channelId: 'texto' });
    bruno.socket.emit('read:mark', { channelId: 'texto' });
    await settle();
    expect(database.markRead).toHaveBeenCalledTimes(1); // só o Bruno
    expect(database.clearMentions).not.toHaveBeenCalled();
  });

  it('com a máscara, o robô de música não atende', async () => {
    const { ana } = await maskedAna();
    await joinVoice(ana.socket);
    expect((await ana.socket.emitWithAck('music:play', { input: 'uma música' })).ok).toBe(false);
    expect((await ana.socket.emitWithAck('music:control', { action: 'skip' })).ok).toBe(false);
    expect(bot.playFromPanel).not.toHaveBeenCalled();
    expect(bot.controlFromPanel).not.toHaveBeenCalled();
  });

  it('tirar a máscara devolve tudo', async () => {
    const { admin, ana } = await maskedAna();
    await joinVoice(ana.socket);
    const reload = nextEvent(ana.socket, 'session:reload' as never);
    expect(ok(await mask(admin.socket, 'ana', null))).toEqual([]);
    await reload;
    ana.socket.disconnect();
    expect(database.users.find((u) => u.id === 'ana')).toMatchObject({ maskedSince: null, maskedUntil: null });

    const again = await connect('ana');
    const snapshot = await enterSpace(again.socket);
    expect(snapshot.voice.map((p) => p.userId)).toEqual(['bruno']);
    expect(snapshot.users.find((u) => u.id === 'bruno')!.status).toBe('online');
    expect((await joinVoice(again.socket)).peers).toEqual(['bruno']);
  });

  it('quando o prazo acaba, a conta recarrega sozinha', async () => {
    const admin = await connect('admin');
    ok(await mask(admin.socket, 'ana', new Date(Date.now() + 700).toISOString()));
    const ana = await connect('ana');
    await nextEvent(ana.socket, 'session:reload' as never);
    expect(store.masks.list()).toEqual([]);
  });
});
