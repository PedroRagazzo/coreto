import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { hasTestDatabase } from '../support/database.js';
import { joinDemoSpace, nextEvent, ok, TestServer } from '../support/harness.js';

describe.skipIf(!hasTestDatabase)('recado no perfil', () => {
  let server: TestServer;
  beforeAll(async () => {
    server = await TestServer.start();
  });
  afterEach(() => server.disconnectAll());
  afterAll(() => server?.stop());

  it('avisa quem divide o espaço, sobrevive a um reinício e sai quando esvaziado', async () => {
    const ana = await server.connect('Ana');
    const bruno = await server.connect('Bruno');
    await joinDemoSpace(ana);
    await joinDemoSpace(bruno);
    const seen = nextEvent(bruno.socket, 'user:noted');
    expect(ok(await ana.socket.emitWithAck('account:note', { note: '  volto \n às 20h ' }))).toEqual({ note: 'volto às 20h' });
    expect(await seen).toEqual({ userId: ana.user.id, note: 'volto às 20h' });

    await server.restart();
    const back = await server.connectWithToken(ana.token);
    expect(back.user.note).toBe('volto às 20h');
    expect(ok(await back.socket.emitWithAck('account:note', { note: '   ' }))).toEqual({ note: null });
    expect((await server.db.user.findUniqueOrThrow({ where: { id: ana.user.id } })).note).toBeNull();
  });

  it('corta o que passa do limite e recusa o que não é texto', async () => {
    const ana = await server.connect('Ana');
    expect(ok(await ana.socket.emitWithAck('account:note', { note: 'a'.repeat(500) })).note).toHaveLength(60);
    expect((await ana.socket.emitWithAck('account:note', { note: 5 as unknown as string })).ok).toBe(false);
  });
});
