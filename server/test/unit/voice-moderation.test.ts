// Mutar e tirar outra pessoa da chamada, no servidor de verdade (sockets), com um banco de mentira em memória:
// roda em qualquer computador.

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

function fakeDb() {
  const ids = ['ana', 'bruno', 'carla', 'robo'];
  const users = ids.map((id) => ({ id, displayName: id, loginName: id, avatarColor: '#2bb39a', isBot: id === 'robo', maskedSince: null, maskedUntil: null }));
  const all = <T>(rows: T[]) => ({ findMany: async () => rows });
  const channel = (id: string, kind: 'TEXT' | 'VOICE', name: string) => ({
    id, kind, name, spaceId: 's', categoryId: null, position: 0, topic: null, keepFiles: false, overwrites: [],
  });
  const db = {
    user: { findMany: async () => users, update: async () => ({}) },
    avatar: all([]),
    space: all([{ id: 's', name: 'Turma', ownerId: 'carla', iconUrl: null }]),
    role: all([{ id: 's', spaceId: 's', name: '@everyone', color: null, position: 0, permissions: BigInt(DEFAULT_EVERYONE_PERMISSIONS), hoist: false }]),
    category: all([]),
    channel: all([channel('texto', 'TEXT', 'geral'), channel('voz', 'VOICE', 'Geral'), channel('voz2', 'VOICE', 'Outra')]),
    // A Ana tem apelido no espaço: é o nome que aparece no aviso.
    member: all(ids.map((userId) => ({ spaceId: 's', userId, nickname: userId === 'ana' ? 'Aninha' : null, tag: null, tagColor: null, joinedAt: new Date(), roles: [] }))),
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
  return db as unknown as Db;
}

describe('mutar e tirar alguém da chamada', () => {
  let server: RunningServer;
  let store: Store;
  let uploadDir: string;
  const sockets: TestSocket[] = [];

  beforeEach(async () => {
    uploadDir = await mkdtemp(join(tmpdir(), 'coreto-voz-'));
    store = await Store.load(fakeDb());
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

  async function connect(id: string): Promise<TestSocket> {
    const socket: TestSocket = connectSocket(`http://localhost:${server.port}`, {
      auth: { token: tokenOf(id) }, transports: ['websocket'], reconnection: false, forceNew: true,
    });
    sockets.push(socket);
    await new Promise<Parameters<ServerToClientEvents['session:ready']>[0]>((resolve, reject) => {
      socket.once('session:ready', resolve);
      socket.once('connect_error', reject);
    });
    return socket;
  }

  async function inCall(id: string, channelId = 'voz'): Promise<TestSocket> {
    const socket = await connect(id);
    ok(await socket.emitWithAck('space:join', 's'));
    ok(await socket.emitWithAck('voice:join', { channelId }));
    return socket;
  }

  const mute = (socket: TestSocket, userId: string) => socket.emitWithAck('voice:mute-other', { userId });
  const remove = (socket: TestSocket, userId: string) => socket.emitWithAck('voice:remove-other', { userId });
  const inRoom = () => store.voiceIn('voz').map((s) => s.userId).sort();

  it('qualquer um da chamada fecha o microfone de outro, que fica sabendo quem foi', async () => {
    const ana = await inCall('ana');
    const bruno = await inCall('bruno');
    const asked = nextEvent(bruno, 'voice:force-mute');

    expect(await mute(ana, 'bruno')).toEqual({ ok: true, data: null });

    expect(await asked).toEqual({ reason: 'Aninha fechou o seu microfone.' });
    expect(inRoom()).toEqual(['ana', 'bruno']);
  });

  it('quem já está mudo não recebe aviso nenhum', async () => {
    const ana = await inCall('ana');
    const bruno = await inCall('bruno');
    const roster = nextEvent(ana, 'voice:update', (p) => p.participants.some((x) => x.userId === 'bruno' && x.muted));
    bruno.emit('voice:state', { muted: true, deafened: false });
    await roster;
    const nothing = expectNoEvent(bruno, 'voice:force-mute');

    expect((await mute(ana, 'bruno')).ok).toBe(true);
    await nothing;
  });

  it('tirar encerra a chamada da pessoa, avisa os outros e ela pode voltar', async () => {
    const ana = await inCall('ana');
    const bruno = await inCall('bruno');
    const ended = nextEvent(bruno, 'voice:ended');
    const left = nextEvent(ana, 'voice:peer-left');

    expect(await remove(ana, 'bruno')).toEqual({ ok: true, data: null });

    expect(await ended).toEqual({ reason: 'Aninha tirou você da chamada.' });
    expect(await left).toEqual({ userId: 'bruno' });
    expect(inRoom()).toEqual(['ana']);
    ok(await bruno.emitWithAck('voice:join', { channelId: 'voz' }));
    expect(inRoom()).toEqual(['ana', 'bruno']);
  });

  it('o dono do espaço também pode ser mutado e tirado', async () => {
    const bruno = await inCall('bruno');
    const carla = await inCall('carla');
    const ended = nextEvent(carla, 'voice:ended');
    expect((await remove(bruno, 'carla')).ok).toBe(true);
    expect((await ended).reason).toBe('bruno tirou você da chamada.');
  });

  it('só vale para quem está na mesma chamada, e nunca em si mesmo', async () => {
    const ana = await inCall('ana');
    const bruno = await inCall('bruno', 'voz2');
    const carla = await connect('carla'); // conectada, mas fora de chamada
    const nothing = Promise.all([expectNoEvent(bruno, 'voice:ended'), expectNoEvent(bruno, 'voice:force-mute'), expectNoEvent(ana, 'voice:ended')]);

    for (const attempt of [
      await mute(ana, 'bruno'),
      await remove(ana, 'bruno'),
      await remove(carla, 'ana'),
      await mute(carla, 'ana'),
      await remove(ana, 'ana'),
      await remove(ana, 'ninguem'),
    ]) {
      expect(attempt).toEqual({ ok: false, error: 'Essa pessoa não está na sua chamada.' });
    }
    await nothing;
    expect(inRoom()).toEqual(['ana']);
  });

  it('não vale para o robô de música', async () => {
    const ana = await inCall('ana');
    const session = store.voice.get('ana')!;
    store.voice.set('robo', { ...session, userId: 'robo', socketId: 'robo' });

    expect((await mute(ana, 'robo')).ok).toBe(false);
    expect((await remove(ana, 'robo')).ok).toBe(false);
    expect(inRoom()).toEqual(['ana', 'robo']);
  });

  it('quem está com a máscara não alcança ninguém nem é alcançado', async () => {
    await store.setMask('bruno', new Date(Date.now() + 60_000));
    const ana = await inCall('ana');
    const bruno = await inCall('bruno');
    const nothing = Promise.all([expectNoEvent(ana, 'voice:ended'), expectNoEvent(bruno, 'voice:ended')]);

    expect(await remove(ana, 'bruno')).toEqual({ ok: false, error: 'Essa pessoa não está na sua chamada.' });
    expect(await remove(bruno, 'ana')).toEqual({ ok: false, error: 'Essa pessoa não está na sua chamada.' });
    await nothing;
  });

  it('freia quem fica mexendo nos outros sem parar', async () => {
    const ana = await inCall('ana');
    await inCall('bruno');
    const results: boolean[] = [];
    for (let i = 0; i < 11; i++) results.push((await mute(ana, 'bruno')).ok);
    expect(results.slice(0, 10)).toEqual(Array(10).fill(true));
    expect(results[10]).toBe(false);
  });
});
