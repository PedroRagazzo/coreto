// Apelido: o nome que aparece para os outros, sem mexer no nome da conta (o de entrar). Roda no servidor de verdade
// (sockets), com um banco de mentira em memória: funciona em qualquer computador.

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { io as connectSocket } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_EVERYONE_PERMISSIONS } from '../../../shared/src/permissions.js';
import type { ServerToClientEvents } from '../../../shared/src/protocol.js';
import { startServer, type RunningServer } from '../../src/app.js';
import { hashToken, type Db } from '../../src/db/client.js';
import { Store } from '../../src/store.js';
import { iceConfigFromEnv } from '../../src/turn.js';
import { expectNoEvent, nextEvent, ok, type TestSocket } from '../support/harness.js';

const tokenOf = (id: string) => `token-de-teste-${id}`;

interface Row {
  id: string;
  displayName: string;
  nickname: string | null;
  loginName: string;
  avatarColor: string;
  isBot: boolean;
  maskedSince: null;
  maskedUntil: null;
}

function fakeDb(nicknames: Record<string, string> = {}) {
  const ids = ['ana', 'bruno', 'carla'];
  // O nome da conta tem maiúscula ("Ana"): é com ela que a pessoa volta ao tirar o apelido.
  const users: Row[] = ids.map((id) => ({
    id,
    displayName: id[0].toUpperCase() + id.slice(1),
    nickname: nicknames[id] ?? null,
    loginName: id,
    avatarColor: '#2bb39a',
    isBot: false,
    maskedSince: null,
    maskedUntil: null,
  }));
  const saved: { id: string; nickname: string | null }[] = [];
  const all = <T>(rows: T[]) => ({ findMany: async () => rows });
  const db = {
    user: {
      findMany: async () => users,
      findUnique: async () => null,
      update: async ({ where, data }: { where: { id: string }; data: { nickname?: string | null } }) => {
        const row = users.find((u) => u.id === where.id);
        if (row && data.nickname !== undefined) {
          row.nickname = data.nickname;
          saved.push({ id: where.id, nickname: data.nickname });
        }
        return row ?? {};
      },
    },
    avatar: all([]),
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
  return { db: db as unknown as Db, saved };
}

type Ready = Parameters<ServerToClientEvents['session:ready']>[0];

describe('apelido', () => {
  let server: RunningServer;
  let store: Store;
  let database: ReturnType<typeof fakeDb>;
  let uploadDir: string;
  const sockets: TestSocket[] = [];

  async function boot(db = fakeDb()) {
    database = db;
    store = await Store.load(db.db);
    server = await startServer(store, {
      port: 0,
      clientOrigins: [],
      uploadDir,
      ice: iceConfigFromEnv({}),
      sfu: null,
      embeds: { preview: async () => null, image: async () => null },
    });
  }

  beforeEach(async () => {
    uploadDir = await mkdtemp(join(tmpdir(), 'coreto-apelido-'));
    await boot();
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

  /** Como o site: os avisos de um espaço só chegam a quem está com ele aberto. */
  async function inSpace(id: string): Promise<TestSocket> {
    const { socket } = await connect(id);
    ok(await socket.emitWithAck('space:join', 's'));
    return socket;
  }

  it('troca o nome que todo mundo vê, e quem divide o espaço é avisado', async () => {
    const ana = await inSpace('ana');
    const bruno = await inSpace('bruno');
    const seen = nextEvent(bruno, 'user:renamed');

    expect(ok(await ana.emitWithAck('account:rename', { name: '  Aninha   da  Turma ' }))).toEqual({ displayName: 'Aninha da Turma' });

    expect(await seen).toEqual({ userId: 'ana', displayName: 'Aninha da Turma' });
    const snapshot = ok(await bruno.emitWithAck('space:join', 's'));
    expect(snapshot.users.find((u) => u.id === 'ana')?.displayName).toBe('Aninha da Turma');
    expect(database.saved).toEqual([{ id: 'ana', nickname: 'Aninha da Turma' }]);
  });

  it('as outras abas da própria pessoa também são avisadas', async () => {
    const aba1 = await inSpace('ana');
    const aba2 = await inSpace('ana');
    const seen = nextEvent(aba2, 'user:renamed');
    ok(await aba1.emitWithAck('account:rename', { name: 'Aninha' }));
    expect(await seen).toEqual({ userId: 'ana', displayName: 'Aninha' });
  });

  it('o usuário (o nome para entrar) continua o mesmo', async () => {
    const ana = await inSpace('ana');
    ok(await ana.emitWithAck('account:rename', { name: 'Aninha' }));
    expect(store.accounts.exists('Ana')).toBe(true);
    expect(store.accounts.exists('Aninha')).toBe(false);
  });

  it('esvaziar o apelido volta ao nome da conta, com as letras de quando ela foi criada', async () => {
    const ana = await inSpace('ana');
    ok(await ana.emitWithAck('account:rename', { name: 'Aninha' }));
    const back = nextEvent(ana, 'user:renamed', (p) => p.displayName === 'Ana');
    expect(ok(await ana.emitWithAck('account:rename', { name: '   ' }))).toEqual({ displayName: 'Ana' });
    expect(await back).toEqual({ userId: 'ana', displayName: 'Ana' });
    expect(database.saved.at(-1)).toEqual({ id: 'ana', nickname: null });
  });

  it('escrever o próprio nome da conta (igualzinho) também tira o apelido', async () => {
    const ana = await inSpace('ana');
    ok(await ana.emitWithAck('account:rename', { name: 'Aninha' }));
    expect(ok(await ana.emitWithAck('account:rename', { name: 'Ana' }))).toEqual({ displayName: 'Ana' });
    expect(database.saved.at(-1)).toEqual({ id: 'ana', nickname: null });
  });

  it('só as letras podem mudar: "ana" em minúsculas é um apelido válido para a própria conta', async () => {
    const ana = await inSpace('ana');
    expect(ok(await ana.emitWithAck('account:rename', { name: 'ana' }))).toEqual({ displayName: 'ana' });
  });

  it('não deixa ninguém ficar com o nome de outra conta nem com o apelido de outra pessoa', async () => {
    const ana = await inSpace('ana');
    const bruno = await inSpace('bruno');
    ok(await ana.emitWithAck('account:rename', { name: 'Aninha' }));

    for (const name of ['carla', 'CARLA', ' Carla ', 'aninha', 'ANINHA']) {
      const res = await bruno.emitWithAck('account:rename', { name });
      expect(res.ok, name).toBe(false);
    }
    // O nome antigo da Ana segue dela: o apelido não libera a conta para os outros.
    expect((await bruno.emitWithAck('account:rename', { name: 'Ana' })).ok).toBe(false);
    expect(store.users.get('bruno')?.displayName).toBe('Bruno');
  });

  it('um nome de conta nova não pode ser igual ao apelido de alguém', async () => {
    const ana = await inSpace('ana');
    ok(await ana.emitWithAck('account:rename', { name: 'Fulano' }));
    expect(await store.accounts.login('fulano', '1234')).toEqual({ status: 'reserved_name' });
    expect(await store.accounts.login('  FULANO ', '1234')).toEqual({ status: 'reserved_name' });
  });

  it('o administrador geral continua sendo pelo nome da conta, não pelo apelido', async () => {
    store.setSuperAdmins(['ana']);
    const ana = await inSpace('ana');
    const bruno = await inSpace('bruno');
    ok(await ana.emitWithAck('account:rename', { name: 'Chefe' }));
    expect(store.isSuperAdmin('ana')).toBe(true);

    // E ninguém vira administrador ficando com o nome dele: nem o da conta, nem o que ele deixou.
    expect((await bruno.emitWithAck('account:rename', { name: 'ana' })).ok).toBe(false);
    ok(await ana.emitWithAck('account:rename', { name: 'Outro' }));
    expect(ok(await bruno.emitWithAck('account:rename', { name: 'Chefe' }))).toEqual({ displayName: 'Chefe' });
    expect(store.isSuperAdmin('bruno')).toBe(false);
  });

  it('o apelido continua depois de o servidor reiniciar, e o nome da conta também', async () => {
    const ana = await inSpace('ana');
    ok(await ana.emitWithAck('account:rename', { name: 'Aninha' }));
    const reloaded = await Store.load(database.db);
    expect(reloaded.users.get('ana')?.displayName).toBe('Aninha');
    expect(reloaded.accounts.exists('Ana')).toBe(true);
    expect(reloaded.accounts.exists('Aninha')).toBe(false);
    expect(reloaded.users.get('bruno')?.displayName).toBe('Bruno');
  });

  it('quem entra já vê o apelido dos outros na lista de pessoas', async () => {
    await server.close();
    await boot(fakeDb({ ana: 'Aninha' }));
    const bruno = await inSpace('bruno');
    const snapshot = ok(await bruno.emitWithAck('space:join', 's'));
    expect(snapshot.users.find((u) => u.id === 'ana')?.displayName).toBe('Aninha');
  });

  it('a própria pessoa recebe o nome da conta para saber com que nome entrar', async () => {
    await server.close();
    await boot(fakeDb({ ana: 'Aninha' }));
    const { ready } = await connect('ana');
    expect(ready.user.displayName).toBe('Aninha');
    expect(ready.accountName).toBe('Ana');
  });

  it('quem está com a máscara não vê os outros trocando de nome, mas vê o próprio', async () => {
    await store.setMask('bruno', new Date(Date.now() + 60_000));
    const ana = await inSpace('ana');
    const bruno = await inSpace('bruno');
    const nothing = expectNoEvent(bruno, 'user:renamed');
    ok(await ana.emitWithAck('account:rename', { name: 'Aninha' }));
    await nothing;
    const own = nextEvent(bruno, 'user:renamed');
    ok(await bruno.emitWithAck('account:rename', { name: 'Bruninho' }));
    expect(await own).toEqual({ userId: 'bruno', displayName: 'Bruninho' });
  });

  it('freia quem troca de nome sem parar', async () => {
    const ana = await inSpace('ana');
    const results: boolean[] = [];
    for (let i = 0; i < 7; i++) results.push((await ana.emitWithAck('account:rename', { name: `Nome ${i}` })).ok);
    expect(results.slice(0, 5)).toEqual(Array(5).fill(true));
    expect(results.slice(5)).toEqual([false, false]);
  });

  it('recusa pedido sem nome de texto', async () => {
    const ana = await inSpace('ana');
    // @ts-expect-error o servidor não pode confiar no tipo que o cliente diz mandar
    expect((await ana.emitWithAck('account:rename', { name: 42 })).ok).toBe(false);
    // @ts-expect-error idem
    expect((await ana.emitWithAck('account:rename', undefined)).ok).toBe(false);
  });
});
