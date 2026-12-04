// Foto de perfil com o PostgreSQL de verdade: a migração, o reinício e a exclusão da conta.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AvatarResponse } from '../../../shared/src/protocol.js';
import { hasTestDatabase } from '../support/database.js';
import { fakePng, joinDemoSpace, ok, TestServer } from '../support/harness.js';

describe.skipIf(!hasTestDatabase)('foto de perfil no banco', () => {
  let server: TestServer;
  beforeAll(async () => {
    server = await TestServer.start();
  });
  afterEach(() => server.disconnectAll());
  afterAll(() => server?.stop());

  async function setPhoto(token: string, data: Buffer): Promise<string> {
    const res = await fetch(`${server.url}/avatar`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: data });
    const body = (await res.json()) as AvatarResponse;
    if (!body.ok || !body.avatarId) throw new Error(`Foto recusada: ${JSON.stringify(body)}`);
    return body.avatarId;
  }

  it('guarda uma foto só por conta, que continua depois de reiniciar', async () => {
    const ana = await server.connect('Ana');
    await setPhoto(ana.token, fakePng(256, 256));
    const data = fakePng(128, 128);
    const avatarId = await setPhoto(ana.token, data);
    expect(await server.db.avatar.count({ where: { userId: ana.user.id } })).toBe(1);

    await server.restart();

    const again = await server.connectWithToken(ana.token);
    expect(again.user.avatarId).toBe(avatarId);
    const snapshot = await joinDemoSpace(again);
    expect(snapshot.users.find((u) => u.id === ana.user.id)?.avatarId).toBe(avatarId);
    const image = await fetch(`${server.url}/avatars/${avatarId}`);
    expect(Buffer.from(await image.arrayBuffer()).equals(data)).toBe(true);
  });

  it('excluir a conta apaga a foto', async () => {
    const admin = await server.connect('Admin');
    const bruno = await server.connect('Bruno');
    server.makeSuperAdmin(admin.user.displayName);
    const avatarId = await setPhoto(bruno.token, fakePng(64, 64));

    ok(await admin.socket.emitWithAck('account:delete', { userId: bruno.user.id }));

    expect(await server.db.avatar.count({ where: { userId: bruno.user.id } })).toBe(0);
    expect((await fetch(`${server.url}/avatars/${avatarId}`)).status).toBe(404);
  });
});
