// Foto de perfil no servidor de verdade (HTTP e socket.io), com um banco de mentira em memória: roda em qualquer
// computador. O que depende do PostgreSQL (migração, apagar junto com a conta) é testado em test/integration.

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { io as connectSocket } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_AVATAR_BYTES, squareCrop } from '../../../shared/src/avatar.js';
import { DEFAULT_EVERYONE_PERMISSIONS } from '../../../shared/src/permissions.js';
import type { AvatarResponse, ServerToClientEvents } from '../../../shared/src/protocol.js';
import { startServer, type RunningServer } from '../../src/app.js';
import { hashToken, type Db } from '../../src/db/client.js';
import { Store } from '../../src/store.js';
import { iceConfigFromEnv } from '../../src/turn.js';
import { expectNoEvent, fakePng, nextEvent, ok, type TestSocket } from '../support/harness.js';

const tokenOf = (id: string) => `token-de-teste-${id}`;

interface AvatarRow {
  id: string;
  userId: string;
  contentType: string;
  data: Uint8Array;
}

function fakeDb() {
  const ids = ['ana', 'bruno'];
  const users = ids.map((id) => ({ id, displayName: id, loginName: id, avatarColor: '#2bb39a', isBot: false, maskedSince: null, maskedUntil: null }));
  const avatars = new Map<string, AvatarRow>();
  const all = <T>(rows: T[]) => ({ findMany: async () => rows });
  const db = {
    user: { findMany: async () => users, update: async () => ({}) },
    avatar: {
      findMany: async () => [...avatars.values()].map(({ id, userId }) => ({ id, userId })),
      findUnique: async ({ where }: { where: { id: string } }) => [...avatars.values()].find((a) => a.id === where.id) ?? null,
      upsert: async ({ where, create, update }: { where: { userId: string }; create: AvatarRow; update: Omit<AvatarRow, 'userId'> }) => {
        const current = avatars.get(where.userId);
        avatars.set(where.userId, current ? { ...current, ...update } : create);
      },
      deleteMany: async ({ where }: { where: { userId: string } }) => ({ count: avatars.delete(where.userId) ? 1 : 0 }),
    },
    space: all([{ id: 's', name: 'Turma', ownerId: 'ana', iconUrl: null }]),
    role: all([{ id: 's', spaceId: 's', name: '@everyone', color: null, position: 0, permissions: BigInt(DEFAULT_EVERYONE_PERMISSIONS), hoist: false }]),
    category: all([]),
    channel: all([{ id: 'texto', kind: 'TEXT', name: 'geral', spaceId: 's', categoryId: null, position: 0, topic: null, keepFiles: false, overwrites: [] }]),
    member: all(ids.map((userId) => ({ spaceId: 's', userId, nickname: null, tag: null, tagColor: null, joinedAt: new Date(), roles: [] }))),
    directConversation: all([]),
    session: {
      findUnique: async ({ where }: { where: { tokenHash: string } }) => {
        const userId = ids.find((id) => hashToken(tokenOf(id)) === where.tokenHash);
        return userId ? { userId } : null;
      },
    },
    mention: { groupBy: async () => [] },
    message: { findMany: async () => [], findFirst: async () => null, count: async () => 0 },
    $queryRaw: async () => [],
  };
  return { db: db as unknown as Db, avatars };
}

type Ready = Parameters<ServerToClientEvents['session:ready']>[0];

describe('foto de perfil no servidor', () => {
  let server: RunningServer;
  let store: Store;
  let database: ReturnType<typeof fakeDb>;
  let uploadDir: string;
  const sockets: TestSocket[] = [];

  beforeEach(async () => {
    database = fakeDb();
    uploadDir = await mkdtemp(join(tmpdir(), 'coreto-avatar-'));
    store = await Store.load(database.db);
    server = await startServer(store, {
      port: 0,
      clientOrigins: [],
      uploadDir,
      ice: iceConfigFromEnv({}),
      sfu: null,
      embeds: { preview: async () => null, image: async () => null },
    });
  });
  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.disconnect();
    await server.close();
    await rm(uploadDir, { recursive: true, force: true });
  });

  const url = (path: string) => `http://localhost:${server.port}${path}`;

  async function connect(id: string): Promise<{ socket: TestSocket; ready: Ready }> {
    const socket: TestSocket = connectSocket(url(''), {
      auth: { token: tokenOf(id) }, transports: ['websocket'], reconnection: false, forceNew: true,
    });
    sockets.push(socket);
    const ready = await new Promise<Ready>((resolve, reject) => {
      socket.once('session:ready', resolve);
      socket.once('connect_error', reject);
    });
    return { socket, ready };
  }

  /** Como o site: os avisos de um espaço só chegam a quem está com ele aberto. */
  async function inSpace(id: string): Promise<TestSocket> {
    const { socket } = await connect(id);
    ok(await socket.emitWithAck('space:join', 's'));
    return socket;
  }

  async function request(method: 'POST' | 'DELETE', id: string | null, data?: Buffer): Promise<{ status: number; body: AvatarResponse }> {
    const res = await fetch(url('/avatar'), {
      method,
      headers: id ? { authorization: `Bearer ${tokenOf(id)}` } : {},
      body: data,
    });
    return { status: res.status, body: (await res.json()) as AvatarResponse };
  }

  async function setPhoto(id: string, data = fakePng(256, 256)): Promise<string> {
    const { body } = await request('POST', id, data);
    if (!body.ok || !body.avatarId) throw new Error(`Foto recusada: ${JSON.stringify(body)}`);
    return body.avatarId;
  }

  it('só aceita de quem está logado', async () => {
    expect((await request('POST', null, fakePng(256, 256))).status).toBe(401);
    expect((await request('DELETE', null)).status).toBe(401);
    expect(database.avatars.size).toBe(0);
  });

  it('recusa o que não é uma foto pequena em PNG, JPEG ou WebP', async () => {
    const gif = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.from([0, 1, 0, 1]), Buffer.alloc(20)]);
    expect((await request('POST', 'ana', Buffer.from('isto não é uma imagem, é um texto qualquer'))).status).toBe(415);
    expect((await request('POST', 'ana', gif)).status).toBe(415);
    expect((await request('POST', 'ana', fakePng(2000, 2000))).status).toBe(415);
    expect((await request('POST', 'ana', fakePng(256, 256, MAX_AVATAR_BYTES))).status).toBe(413);
    expect(database.avatars.size).toBe(0);
  });

  it('guarda a foto, avisa quem divide um espaço e serve só como imagem', async () => {
    const bruno = await inSpace('bruno');
    const seen = nextEvent(bruno, 'user:updated');
    const data = fakePng(256, 256);

    const avatarId = await setPhoto('ana', data);

    expect(await seen).toEqual({ userId: 'ana', avatarId });
    const snapshot = ok(await bruno.emitWithAck('space:join', 's'));
    expect(snapshot.users.find((u) => u.id === 'ana')?.avatarId).toBe(avatarId);
    expect(snapshot.users.find((u) => u.id === 'bruno')?.avatarId).toBeNull();

    const image = await fetch(url(`/avatars/${avatarId}`));
    expect(image.status).toBe(200);
    expect(image.headers.get('content-type')).toBe('image/png');
    expect(image.headers.get('x-content-type-options')).toBe('nosniff');
    expect(image.headers.get('content-security-policy')).toContain('sandbox');
    expect(Buffer.from(await image.arrayBuffer()).equals(data)).toBe(true);
  });

  it('trocar a foto apaga a anterior, e tirar volta à letra', async () => {
    const ana = await connect('ana');
    const first = await setPhoto('ana');
    const second = await setPhoto('ana', fakePng(128, 128));
    expect(second).not.toBe(first);
    expect((await fetch(url(`/avatars/${first}`))).status).toBe(404);
    expect((await fetch(url(`/avatars/${second}`))).status).toBe(200);
    expect(database.avatars.size).toBe(1);

    const seen = nextEvent(ana.socket, 'user:updated', (p) => p.avatarId === null);
    expect(await request('DELETE', 'ana')).toEqual({ status: 200, body: { ok: true, avatarId: null } });
    expect(await seen).toEqual({ userId: 'ana', avatarId: null });
    expect((await fetch(url(`/avatars/${second}`))).status).toBe(404);
    expect(database.avatars.size).toBe(0);
  });

  it('a foto continua depois de o servidor reiniciar', async () => {
    const avatarId = await setPhoto('ana');
    const reloaded = await Store.load(database.db);
    expect(reloaded.users.get('ana')?.avatarId).toBe(avatarId);
    expect(reloaded.users.get('bruno')?.avatarId).toBeNull();
  });

  it('quem está com a máscara não vê os outros trocando de foto, mas vê a própria', async () => {
    await store.setMask('bruno', new Date(Date.now() + 60_000));
    const bruno = await inSpace('bruno');
    const nothing = expectNoEvent(bruno, 'user:updated');
    await setPhoto('ana');
    await nothing;
    const own = nextEvent(bruno, 'user:updated');
    const avatarId = await setPhoto('bruno');
    expect(await own).toEqual({ userId: 'bruno', avatarId });
  });

  it('freia quem troca de foto sem parar', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await request('POST', 'ana', fakePng(64, 64))).status);
    expect(statuses.slice(0, 10)).toEqual(Array(10).fill(200));
    expect(statuses[10]).toBe(429);
  });
});

describe('recorte da foto', () => {
  it('pega o quadrado do meio, deitada ou em pé', () => {
    expect(squareCrop(1920, 1080)).toEqual({ x: 420, y: 0, side: 1080 });
    expect(squareCrop(600, 1001)).toEqual({ x: 0, y: 200, side: 600 });
    expect(squareCrop(512, 512)).toEqual({ x: 0, y: 0, side: 512 });
  });
});
