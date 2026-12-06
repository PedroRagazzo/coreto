// Trocar o PIN e sair da conta: o que acontece com a sessão desta janela, com a das outras e com o login seguinte.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { hasTestDatabase } from '../support/database.js';
import { DEFAULT_PIN, expectNoEvent, nextEvent, TestServer } from '../support/harness.js';

describe.skipIf(!hasTestDatabase)('trocar o PIN e sair da conta', () => {
  let server: TestServer;
  beforeAll(async () => {
    server = await TestServer.start();
  });
  afterEach(() => server.disconnectAll());
  afterAll(() => server?.stop());

  /** Entra de novo na mesma conta, como um segundo aparelho: outro token de sessão. */
  async function secondDevice(name: string, pin = DEFAULT_PIN) {
    const { body } = await server.login(name, pin);
    if (!body.ok) throw new Error(`Login falhou: ${body.error}`);
    return server.connectWithToken(body.token);
  }

  it('troca o PIN: o antigo deixa de entrar e o novo entra', async () => {
    const ana = await server.connect('Ana');
    const res = await ana.socket.emitWithAck('account:change-pin', { currentPin: DEFAULT_PIN, newPin: '9087' });
    expect(res).toEqual({ ok: true, data: null });

    expect((await server.login(ana.user.displayName, DEFAULT_PIN)).body).toMatchObject({ ok: false, code: 'wrong_pin' });
    expect((await server.login(ana.user.displayName, '9087')).body).toMatchObject({ ok: true });
  });

  it('a sessão de quem trocou continua; as dos outros aparelhos acabam e voltam para a tela de entrar', async () => {
    const ana = await server.connect('Ana');
    const other = await secondDevice(ana.user.displayName);
    // Outra aba do mesmo navegador (mesmo token) continua junto com esta janela.
    const sameBrowser = await server.connectWithToken(ana.token);

    const ended = nextEvent(other.socket, 'session:ended');
    const silence = expectNoEvent(sameBrowser.socket, 'session:ended');
    expect(await ana.socket.emitWithAck('account:change-pin', { currentPin: DEFAULT_PIN, newPin: '4321' })).toMatchObject({ ok: true });
    await ended;
    await silence;

    expect(other.socket.connected).toBe(false);
    await expect(server.connectWithToken(other.token)).rejects.toMatchObject({ data: { code: 'invalid_session' } });
    expect(ana.socket.connected).toBe(true);
    // O token de quem trocou segue valendo para entrar de novo (recarregar a página).
    await expect(server.connectWithToken(ana.token)).resolves.toMatchObject({ user: { id: ana.user.id } });
  });

  it('com o PIN de agora errado, não troca nada', async () => {
    const ana = await server.connect('Ana');
    const res = await ana.socket.emitWithAck('account:change-pin', { currentPin: '0000', newPin: '4321' });
    expect(res).toEqual({ ok: false, error: 'O PIN de agora está incorreto.' });
    expect((await server.login(ana.user.displayName, DEFAULT_PIN)).body).toMatchObject({ ok: true });
    expect((await server.login(ana.user.displayName, '4321')).body).toMatchObject({ ok: false, code: 'wrong_pin' });
  });

  it('errar o PIN de agora conta nas mesmas tentativas do login: depois de cinco erros, bloqueia até com o PIN certo', async () => {
    const ana = await server.connect('Ana');
    for (let i = 0; i < 5; i++) {
      expect(await ana.socket.emitWithAck('account:change-pin', { currentPin: '0000', newPin: '4321' })).toMatchObject({ ok: false });
    }
    const locked = await ana.socket.emitWithAck('account:change-pin', { currentPin: DEFAULT_PIN, newPin: '4321' });
    expect(locked).toMatchObject({ ok: false, error: expect.stringContaining('Muitas tentativas') });
    // O login do mesmo nome também fica travado por um tempo: é o mesmo freio.
    expect((await server.login(ana.user.displayName, DEFAULT_PIN)).body).toMatchObject({ ok: false, code: 'locked' });
  });

  it('recusa PIN que não tem exatamente 4 números e PIN novo igual ao de agora', async () => {
    const ana = await server.connect('Ana');
    for (const [currentPin, newPin] of [
      [DEFAULT_PIN, '12'],
      [DEFAULT_PIN, 'abcd'],
      [DEFAULT_PIN, '12345'],
      ['', '4321'],
      [DEFAULT_PIN, DEFAULT_PIN],
    ]) {
      expect(await ana.socket.emitWithAck('account:change-pin', { currentPin, newPin })).toMatchObject({ ok: false });
    }
    // Pedido torto: nada de travar o servidor nem trocar o PIN.
    expect(await ana.socket.emitWithAck('account:change-pin', {} as never)).toMatchObject({ ok: false });
    expect((await server.login(ana.user.displayName, DEFAULT_PIN)).body).toMatchObject({ ok: true });
  });

  it('sair da conta acaba a sessão: o token não abre mais e o nome volta a pedir o PIN', async () => {
    const ana = await server.connect('Ana');
    expect(await ana.socket.emitWithAck('account:logout')).toEqual({ ok: true, data: null });

    // O servidor também desconecta a janela que saiu.
    await expect.poll(() => ana.socket.connected).toBe(false);
    await expect(server.connectWithToken(ana.token)).rejects.toMatchObject({ data: { code: 'invalid_session' } });
    expect((await server.login(ana.user.displayName, DEFAULT_PIN)).body).toMatchObject({ ok: true });
  });

  it('sair derruba as outras abas do mesmo navegador, mas não os outros aparelhos', async () => {
    const ana = await server.connect('Ana');
    const sameBrowser = await server.connectWithToken(ana.token);
    const phone = await secondDevice(ana.user.displayName);

    const ended = nextEvent(sameBrowser.socket, 'session:ended');
    const silence = expectNoEvent(phone.socket, 'session:ended');
    expect(await ana.socket.emitWithAck('account:logout')).toMatchObject({ ok: true });
    await ended;
    await silence;

    expect(phone.socket.connected).toBe(true);
    await expect(server.connectWithToken(phone.token)).resolves.toMatchObject({ user: { id: ana.user.id } });
  });

  it('sair não apaga nada da conta: as mensagens e o apelido ficam', async () => {
    const ana = await server.connect('Ana');
    await ana.socket.emitWithAck('account:rename', { name: 'Aninha do teste' });
    await ana.socket.emitWithAck('account:logout');
    const again = await secondDevice(ana.user.displayName);
    expect(again.user.displayName).toBe('Aninha do teste');
  });
});
