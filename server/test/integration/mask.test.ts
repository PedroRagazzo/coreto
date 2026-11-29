import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Message } from '../../../shared/src/models.js';
import { hasTestDatabase } from '../support/database.js';
import { channelNamed, expectNoEvent, limitsAllowingManyPosts, nextEvent, ok, TestServer, type TestClient } from '../support/harness.js';

const inDays = (days: number) => new Date(Date.now() + days * 24 * 60 * 60_000).toISOString();

describe.skipIf(!hasTestDatabase)('máscara de conta: mensagens', () => {
  let server: TestServer;
  beforeAll(async () => {
    server = await TestServer.start({ limits: limitsAllowingManyPosts() });
  });
  afterEach(() => server.disconnectAll());
  afterAll(() => server?.stop());

  const send = async (who: TestClient, channelId: string, content: string): Promise<Message> =>
    ok(await who.socket.emitWithAck('message:send', { channelId, content }));
  const contents = async (who: TestClient, channelId: string) =>
    ok(await who.socket.emitWithAck('channel:history', { channelId })).map((m) => m.content);

  /** Um espaço novo com Ana e Bruno no canal "geral", e o administrador geral. */
  async function setup() {
    const admin = await server.connect('Admin');
    server.makeSuperAdmin(admin.user.displayName);
    const ana = await server.connect('Ana');
    const bruno = await server.connect('Bruno');
    const space = ok(await admin.socket.emitWithAck('space:create', { name: 'Turma' }));
    const snapshot = ok(await ana.socket.emitWithAck('space:join', space.id));
    ok(await bruno.socket.emitWithAck('space:join', space.id));
    const channelId = channelNamed(snapshot, 'geral').id;
    /** Liga (ou tira) a máscara de Ana e a conecta de novo, como a página que recarrega. */
    const maskAna = async (until: string | null) => {
      ok(await admin.socket.emitWithAck('account:mask', { userId: ana.user.id, until }));
      ana.socket.disconnect();
      const again = await server.connectWithToken(ana.token);
      ok(await again.socket.emitWithAck('space:join', space.id));
      return again;
    };
    return { admin, ana, bruno, space, channelId, maskAna };
  }

  it('histórico, busca, fixadas e contexto não mostram o que veio depois da máscara; tirando, volta', async () => {
    const { ana, bruno, space, channelId, maskAna } = await setup();
    const old = await send(bruno, channelId, 'bolo antes');
    let masked = await maskAna(inDays(3));
    const hidden = await send(bruno, channelId, 'bolo escondido');
    ok(await bruno.socket.emitWithAck('message:pin', { messageId: hidden.id, pinned: true }));
    await send(masked, channelId, 'bolo meu');

    expect(await contents(masked, channelId)).toEqual(['bolo antes', 'bolo meu']);
    const search = ok(await masked.socket.emitWithAck('message:search', { scope: { spaceId: space.id }, text: 'bolo' }));
    expect(search.total).toBe(2);
    expect(search.messages.map((m) => m.content)).toEqual(['bolo meu', 'bolo antes']);
    expect(ok(await masked.socket.emitWithAck('pins:list', { channelId }))).toEqual([]);
    expect((await masked.socket.emitWithAck('message:context', { messageId: hidden.id })).ok).toBe(false);
    expect((await masked.socket.emitWithAck('reaction:toggle', { messageId: hidden.id, emoji: '👍' })).ok).toBe(false);
    const around = ok(await masked.socket.emitWithAck('message:context', { messageId: old.id }));
    expect(around.messages.map((m) => m.content)).toEqual(['bolo antes', 'bolo meu']);

    // Os outros continuam vendo tudo.
    expect(await contents(bruno, channelId)).toEqual(['bolo antes', 'bolo escondido', 'bolo meu']);

    masked = await maskAna(null);
    expect(await contents(masked, channelId)).toEqual(['bolo antes', 'bolo escondido', 'bolo meu']);
    expect(ana.user.id).toBe(masked.user.id);
  });

  it('muitas mensagens escondidas não escondem as antigas', async () => {
    const { bruno, channelId, maskAna } = await setup();
    await send(bruno, channelId, 'antiga');
    const masked = await maskAna(inDays(3));
    for (let i = 0; i < 60; i += 1) await send(bruno, channelId, `escondida ${i}`);
    expect(await contents(masked, channelId)).toEqual(['antiga']);
  });

  it('ao vivo, só chega o que é da própria pessoa', async () => {
    const { bruno, channelId, maskAna } = await setup();
    const old = await send(bruno, channelId, 'antes');
    const masked = await maskAna(inDays(3));

    const quiet = Promise.all([expectNoEvent(masked.socket, 'message:new'), expectNoEvent(masked.socket, 'unread:bump')]);
    await send(bruno, channelId, 'não chega');
    await quiet;

    const own = nextEvent(masked.socket, 'message:new');
    const sent = await send(masked, channelId, 'minha');
    expect((await own).id).toBe(sent.id);

    // A resposta ao próprio gesto chega: reagir e apagar.
    const reacted = nextEvent(masked.socket, 'message:reactions');
    ok(await masked.socket.emitWithAck('reaction:toggle', { messageId: old.id, emoji: '👍' }));
    expect((await reacted).messageId).toBe(old.id);
    const deleted = nextEvent(masked.socket, 'message:deleted');
    ok(await masked.socket.emitWithAck('message:delete', { messageId: sent.id }));
    expect((await deleted).messageId).toBe(sent.id);
  });

  it('não mostra menções, não lidas nem conversas novas, e continua assim depois de o servidor reiniciar', async () => {
    const { admin, ana, bruno, channelId, maskAna } = await setup();
    let masked = await maskAna(inDays(3));
    await send(bruno, channelId, `oi <@${ana.user.id}>`);
    const { conversation } = ok(await bruno.socket.emitWithAck('dm:open', { userId: ana.user.id }));
    const quiet = Promise.all([expectNoEvent(masked.socket, 'dm:upsert'), expectNoEvent(masked.socket, 'mentions:update')]);
    await send(bruno, conversation.id, 'cadê você?');
    await send(bruno, channelId, `de novo <@${ana.user.id}>`);
    await quiet;

    await server.restart();
    server.makeSuperAdmin(admin.user.displayName);
    masked = await server.connectWithToken(ana.token);
    expect(masked.mentions).toEqual([]);
    expect(masked.unread).toEqual([]);
    expect(masked.directs).toEqual([]);

    // Quando ela mesma escreve na conversa, ela aparece, só com o que é dela.
    const opened = nextEvent(masked.socket, 'dm:upsert');
    await send(masked, conversation.id, 'estou aqui');
    expect((await opened).users.find((u) => u.id !== ana.user.id)!.status).toBe('offline');
    expect(await contents(masked, conversation.id)).toEqual(['estou aqui']);

    // O que ela abriu com a máscara não conta como lido: tirando, ainda aparece o que ela perdeu.
    masked.socket.emit('read:mark', { channelId });
    masked.socket.emit('mentions:ack', { channelId });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const boss = await server.connectWithToken(admin.token);
    ok(await boss.socket.emitWithAck('account:mask', { userId: ana.user.id, until: null }));
    const free = await server.connectWithToken(ana.token);
    expect(free.mentions).toContainEqual(expect.objectContaining({ channelId, count: 2 }));
    expect(free.unread.find((u) => u.channelId === channelId)?.count).toBe(2);
  });
});
