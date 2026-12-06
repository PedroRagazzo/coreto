import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { SignalPayload } from '../../../shared/src/protocol.js';
import { hasTestDatabase } from '../support/database.js';
import { channelNamed, expectNoEvent, joinDemoSpace, nextEvent, ok, TestServer, type TestClient } from '../support/harness.js';

const offer: SignalPayload = { kind: 'description', description: { type: 'offer', sdp: 'v=0' } };
const GRACE_MS = 700;

/** Derruba a conexão como a rede faz (sem a pessoa pedir): o servidor vê "transport close". */
function dropNetwork(client: TestClient): void {
  client.socket.io.engine.close();
}

describe.skipIf(!hasTestDatabase)('queda curta da conexão durante a chamada', () => {
  let server: TestServer;
  beforeAll(async () => {
    server = await TestServer.start({ voiceGraceMs: GRACE_MS });
  });
  afterEach(() => server.disconnectAll());
  afterAll(() => server?.stop());

  async function inRoom(name: string): Promise<{ client: TestClient; channelId: string }> {
    const client = await server.connect(name);
    const sala = channelNamed(await joinDemoSpace(client), 'Sala de estar');
    ok(await client.socket.emitWithAck('voice:join', { channelId: sala.id }));
    return { client, channelId: sala.id };
  }

  /** Volta como o navegador: nova conexão com o mesmo token, e pede para retomar a chamada. */
  async function comeBack(old: TestClient) {
    const client = await server.connectWithToken(old.token);
    return client;
  }

  it('a sessão fica guardada: os outros não veem a pessoa sair enquanto o prazo não passa', async () => {
    const ana = await inRoom('Ana');
    const bruno = await inRoom('Bruno');
    const left = expectNoEvent(ana.client.socket, 'voice:peer-left', GRACE_MS - 300);
    dropNetwork(bruno.client);
    await left;
  });

  it('passado o prazo sem voltar, a pessoa sai da sala como antes', async () => {
    const ana = await inRoom('Ana');
    const bruno = await inRoom('Bruno');
    const left = nextEvent(ana.client.socket, 'voice:peer-left', (p) => p.userId === bruno.client.user.id);
    dropNetwork(bruno.client);
    await left;
  });

  it('voltando a tempo, retoma a chamada: ninguém vê a pessoa sair e a lista da sala segue com ela', async () => {
    const ana = await inRoom('Ana');
    const bruno = await inRoom('Bruno');
    const noLeave = expectNoEvent(ana.client.socket, 'voice:peer-left', GRACE_MS + 400);
    dropNetwork(bruno.client);

    const back = await comeBack(bruno.client);
    const joined = ok(await back.socket.emitWithAck('voice:resume', { channelId: bruno.channelId }));
    expect(joined.peers).toEqual([ana.client.user.id]);
    expect(joined.iceServers.length).toBeGreaterThan(0);
    await noLeave;

    // Passou do prazo e a sessão continua: foi a nova conexão que a assumiu.
    const snapshot = ok(await ana.client.socket.emitWithAck('space:join', ana.client.spaces[0]!.id));
    expect(snapshot.voice.map((p) => p.userId).sort()).toEqual([ana.client.user.id, bruno.client.user.id].sort());
  });

  it('o que os outros mandam enquanto a pessoa está fora chega quando ela volta, na ordem', async () => {
    const ana = await inRoom('Ana');
    const bruno = await inRoom('Bruno');
    dropNetwork(bruno.client);
    // Espera o servidor perceber a queda.
    await new Promise((resolve) => setTimeout(resolve, 150));
    const second: SignalPayload = { kind: 'candidate', candidate: { candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0 } };
    ana.client.socket.emit('voice:signal', { to: bruno.client.user.id, signal: offer });
    ana.client.socket.emit('voice:signal', { to: bruno.client.user.id, signal: second });
    await new Promise((resolve) => setTimeout(resolve, 100));

    const back = await comeBack(bruno.client);
    const received: SignalPayload[] = [];
    back.socket.on('voice:signal', ({ from, signal }) => from === ana.client.user.id && received.push(signal));
    ok(await back.socket.emitWithAck('voice:resume', { channelId: bruno.channelId }));
    await expect.poll(() => received.length).toBe(2);
    expect(received).toEqual([offer, second]);

    // E depois de voltar, a sinalização segue pela conexão nova.
    const live = nextEvent(back.socket, 'voice:signal', (p) => p.from === ana.client.user.id);
    ana.client.socket.emit('voice:signal', { to: bruno.client.user.id, signal: offer });
    expect((await live).signal).toEqual(offer);
  });

  it('quem volta também consegue mandar sinais com a conexão nova', async () => {
    const ana = await inRoom('Ana');
    const bruno = await inRoom('Bruno');
    dropNetwork(bruno.client);
    const back = await comeBack(bruno.client);
    ok(await back.socket.emitWithAck('voice:resume', { channelId: bruno.channelId }));
    const got = nextEvent(ana.client.socket, 'voice:signal', (p) => p.from === bruno.client.user.id);
    back.socket.emit('voice:signal', { to: ana.client.user.id, signal: offer });
    expect((await got).signal).toEqual(offer);
  });

  it('se a conexão antiga só é percebida como caída depois da volta, a saída dela não derruba a chamada', async () => {
    const ana = await inRoom('Ana');
    const bruno = await inRoom('Bruno');
    // A pessoa volta antes de o servidor perceber que a conexão antiga morreu.
    const back = await comeBack(bruno.client);
    ok(await back.socket.emitWithAck('voice:resume', { channelId: bruno.channelId }));
    const noLeave = expectNoEvent(ana.client.socket, 'voice:peer-left', 500);
    dropNetwork(bruno.client);
    await noLeave;
    const got = nextEvent(back.socket, 'voice:signal', (p) => p.from === ana.client.user.id);
    ana.client.socket.emit('voice:signal', { to: bruno.client.user.id, signal: offer });
    await got;
  });

  it('depois do prazo a chamada já acabou: retomar é recusado e a pessoa entra de novo', async () => {
    const ana = await inRoom('Ana');
    const bruno = await inRoom('Bruno');
    const left = nextEvent(ana.client.socket, 'voice:peer-left', (p) => p.userId === bruno.client.user.id);
    dropNetwork(bruno.client);
    await left;
    const back = await comeBack(bruno.client);
    const res = await back.socket.emitWithAck('voice:resume', { channelId: bruno.channelId });
    expect(res.ok).toBe(false);
  });

  it('não retoma uma chamada que não existe, nem a de outra sala', async () => {
    const ana = await inRoom('Ana');
    const solo = await server.connect('Carla');
    const outra = channelNamed(await joinDemoSpace(solo), 'Pareamento');
    expect((await solo.socket.emitWithAck('voice:resume', { channelId: outra.id })).ok).toBe(false);
    expect((await ana.client.socket.emitWithAck('voice:resume', { channelId: outra.id })).ok).toBe(false);
  });

  it('sair de propósito continua tirando da sala na hora', async () => {
    const ana = await inRoom('Ana');
    const bruno = await inRoom('Bruno');
    const left = nextEvent(ana.client.socket, 'voice:peer-left', (p) => p.userId === bruno.client.user.id, 400);
    bruno.client.socket.disconnect();
    await left;
  });

  it('entrar na chamada por outra janela encerra a sessão guardada, sem esperar o prazo', async () => {
    const ana = await inRoom('Ana');
    const bruno = await inRoom('Bruno');
    dropNetwork(bruno.client);
    const left = nextEvent(ana.client.socket, 'voice:peer-left', (p) => p.userId === bruno.client.user.id, 400);
    const other = await comeBack(bruno.client);
    ok(await other.socket.emitWithAck('voice:join', { channelId: bruno.channelId }));
    await left;
  });
});
