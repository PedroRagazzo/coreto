import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Message, VoiceParticipant } from '../../../shared/src/models.js';
import type { MusicControl, MusicState } from '../../../shared/src/protocol.js';
import { loadWrtc, type Wrtc } from '../../src/music/bot-voice.js';
import { BOT_NAME } from '../../src/music/bot.js';
import { createMusic, musicConfigFromEnv, type MusicBot } from '../../src/music/index.js';
import { hasTestDatabase } from '../support/database.js';
import { FakeMusicSource } from '../support/fake-music-source.js';
import { channelNamed, joinDemoSpace, nextEvent, ok, TestServer, type TestClient } from '../support/harness.js';
import { makeHuman, type Human } from '../support/voice-peer.js';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('tempo esgotado');
    await wait(50);
  }
}

describe.skipIf(!hasTestDatabase)('bot de música', () => {
  let server: TestServer;
  let wrtc: Wrtc;
  const source = new FakeMusicSource();
  const humans: Human[] = [];
  let bot: MusicBot | null = null;

  beforeAll(async () => {
    wrtc = await loadWrtc();
    const make = createMusic({ ...musicConfigFromEnv({}), idleSeconds: 1 }, { source, checkTools: false });
    server = await TestServer.start({
      music: async (context) => (bot = await make(context)),
    });
  });
  afterAll(async () => {
    await server.stop();
  });
  afterEach(async () => {
    for (const human of humans.splice(0)) human.close();
    // Um teste que falha no meio não pode deixar o bot tocando para o seguinte.
    await bot?.shutdown();
    await server.db.musicSnapshot.deleteMany();
    await server.disconnectAll();
  });

  interface Person {
    client: TestClient;
    human: Human;
    chat: string;
    voice: string;
    botId: string;
    /** Manda uma mensagem e espera as `count` respostas do bot (juntas, uma por linha). */
    say(text: string, count?: number): Promise<string>;
    /** Manda uma mensagem sem esperar resposta. */
    send(text: string): Promise<void>;
  }

  /** Alguém que entra na sala de voz com um "navegador" de WebRTC de verdade para ouvir o bot. */
  async function person(label: string, options: { inVoice?: boolean } = {}): Promise<Person> {
    const client = await server.connect(label);
    const snapshot = await joinDemoSpace(client);
    const chat = channelNamed(snapshot, 'geral').id;
    const voice = channelNamed(snapshot, 'Sala de estar').id;
    const botId = snapshot.users.find((u) => u.isBot && u.displayName === BOT_NAME)?.id ?? '';
    expect(botId).not.toBe('');
    const human = makeHuman(wrtc, { selfId: client.user.id, botId }, (signal) => client.socket.emit('voice:signal', { to: botId, signal }));
    humans.push(human);
    client.socket.on('voice:signal', ({ from, signal }) => {
      if (from === botId) human.receive(signal);
    });
    if (options.inVoice !== false) ok(await client.socket.emitWithAck('voice:join', { channelId: voice }));
    const send = async (text: string) => void ok(await client.socket.emitWithAck('message:send', { channelId: chat, content: text }));
    return {
      client,
      human,
      chat,
      voice,
      botId,
      send,
      async say(text, count = 1) {
        const replies: string[] = [];
        const done = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`O bot respondeu ${replies.length} de ${count} mensagens a "${text}": ${replies.join(' | ')}`)), 8_000);
          const handler = (m: Message) => {
            if (m.authorId !== botId) return;
            replies.push(m.content);
            if (replies.length < count) return;
            clearTimeout(timer);
            client.socket.off('message:new', handler);
            resolve();
          };
          client.socket.on('message:new', handler);
        });
        await send(text);
        await done;
        return replies.join(' ¶ ');
      },
    };
  }

  const roster = (p: Person, check: (list: VoiceParticipant[]) => boolean) =>
    nextEvent(p.client.socket, 'voice:update', (u) => u.channelId === p.voice && check(u.participants)).then((u) => u.participants);

  it('toca o pedido na chamada: o bot entra na sala, o áudio chega e o chat recebe o aviso', async () => {
    const ana = await person('Ana');
    const entered = roster(ana, (list) => list.some((p) => p.userId === ana.botId && p.activity?.includes('luar')));
    const reply = await ana.say('/play luar do sertão');
    expect(reply).toContain('Tocando agora');
    expect(reply).toContain('luar do sertão');
    expect(reply).toMatch(/pedido por Ana/);

    const bot = (await entered).find((p) => p.userId === ana.botId)!;
    expect(bot.activity).toBe('♪ luar do sertão');
    await until(() => ana.human.stats().frames > 50);
    expect(ana.human.stats().peak).toBeGreaterThan(4000);

    expect(await ana.say('/stop')).toContain('saindo da chamada');
  }, 30_000);

  it('quem entra na sala depois também ouve o bot', async () => {
    const ana = await person('Ana');
    await ana.say('/play primeira');
    const bruno = await person('Bruno');
    bruno.human.callBot();
    await until(() => bruno.human.stats().frames > 50);
    expect(bruno.human.stats().peak).toBeGreaterThan(4000);
    await ana.say('/stop');
  }, 30_000);

  it('tem fila, pula, pausa, ajusta o volume e limpa', async () => {
    const ana = await person('Ana');
    expect(await ana.say('/play um')).toContain('Tocando agora');
    expect(await ana.say('/play dois')).toMatch(/Na fila \(#1\).*dois/);
    expect(await ana.say('/play https://youtu.be/dQw4w9WgXcQ')).toMatch(/Na fila \(#2\)/);

    const queue = await ana.say('/fila');
    expect(queue).toContain('Tocando: **um**');
    expect(queue).toContain('1. **dois**');
    expect(queue).toContain('2. **Vídeo dQw4w9WgXcQ**');

    expect(await ana.say('/volume 40')).toContain('Volume: 40%');
    expect(await ana.say('/volume 999')).toContain('de 0 a 150');
    expect(await ana.say('/pause')).toContain('Pausado');
    expect(await ana.say('/resume')).toContain('Continuando');
    expect(await ana.say('/skip', 2)).toContain('Pulei **um**');
    expect(await ana.say('/now')).toContain('**dois**');
    expect(await ana.say('/clear')).toContain('1 música');
    expect(await ana.say('/fila')).toContain('A fila está vazia');
    await ana.say('/stop');
  }, 30_000);

  it('toca a seguir (na frente da fila) e embaralha a fila', async () => {
    const ana = await person('Ana');
    await ana.say('/play um');
    await ana.say('/play dois');
    await ana.say('/play tres');
    expect(await ana.say('/playnext quatro')).toMatch(/Toca a seguir:.*quatro/);

    const queue = await ana.say('/fila');
    expect(queue).toContain('1. **quatro**');
    expect(queue).toContain('2. **dois**');
    expect(queue).toContain('3. **tres**');

    expect(await ana.say('/shuffle')).toContain('Embaralhei as 3 músicas');
    const shuffled = await ana.say('/fila');
    for (const title of ['dois', 'tres', 'quatro']) expect(shuffled).toContain(`**${title}**`);
    expect(shuffled).toContain('Tocando: **um**');

    await ana.say('/clear');
    expect(await ana.say('/shuffle')).toContain('pelo menos duas');
    await ana.say('/stop');
  }, 30_000);

  it('passa para a próxima sozinho quando a música acaba, e sai quando a fila esvazia', async () => {
    const ana = await person('Ana');
    await ana.say('/play curta');
    const next = nextEvent(
      ana.client.socket,
      'message:new',
      (m) => m.authorId === ana.botId && m.content.includes('Tocando agora'),
      12_000,
    );
    await ana.send('/play seguinte');
    // A fake dura 4 s; ao acabar, a segunda começa.
    expect((await next).content).toContain('seguinte');
    // Depois da segunda, a fila esvazia e (com idleSeconds = 1) o bot sai.
    await nextEvent(ana.client.socket, 'voice:peer-left', (p) => p.userId === ana.botId, 15_000);
  }, 40_000);

  it('toca playlists e links do Spotify, entrando na fila em ordem', async () => {
    const ana = await person('Ana');
    const started = await ana.say('/play https://www.youtube.com/playlist?list=PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf', 2);
    expect(started).toContain('Lista 1');
    expect(started).toContain('Mais 2 músicas na fila');
    const queue = await ana.say('/queue');
    expect(queue).toContain('1. **Lista 2**');
    expect(queue).toContain('2. **Lista 3**');
    expect(await ana.say('/play https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M')).toMatch(/2 músicas adicionadas/);
    await ana.say('/stop');
  }, 30_000);

  it('explica os erros em vez de ficar mudo', async () => {
    const ana = await person('Ana');
    expect(await ana.say('/play erro')).toContain('Não achei nada');
    expect(await ana.say('/play https://exemplo.com/musica.mp3')).toContain('Só links do YouTube e do Spotify');
    expect(await ana.say('/play')).toContain('Diga o que tocar');
    expect(await ana.say('/skip')).toContain('Não estou tocando nada');

    // Uma música que falha ao abrir avisa o motivo e a fila segue.
    const failure = nextEvent(
      ana.client.socket,
      'message:new',
      (m) => m.authorId === ana.botId && m.content.includes('Não consegui tocar'),
      8_000,
    );
    await ana.send('/play quebrada');
    expect((await failure).content).toContain('Esse vídeo é privado');
    await ana.say('/stop');
  }, 30_000);

  it('só obedece quem está em um canal de voz, e só quem está na sala do bot controla', async () => {
    const fora = await person('Fora', { inVoice: false });
    expect(await fora.say('/play oi')).toContain('Entre em um canal de voz');
    expect(await fora.say('/help')).toContain('Comandos do Coreto Música');

    const ana = await person('Ana');
    await ana.say('/play toco');
    const outra = await person('Carla', { inVoice: false });
    const pareamento = channelNamed(await joinDemoSpace(outra.client), 'Pareamento').id;
    ok(await outra.client.socket.emitWithAck('voice:join', { channelId: pareamento }));
    expect(await outra.say('/play invasora')).toContain('Já estou tocando em #Sala de estar');
    expect(await outra.say('/skip')).toContain('Só quem está no canal de voz');
    await ana.say('/stop');
  }, 40_000);

  it('o bot não responde a mensagens comuns nem a comandos que não conhece', async () => {
    const ana = await person('Ana');
    const quiet = nextEvent(ana.client.socket, 'message:new', (m) => m.authorId === ana.botId, 1_200).then(
      () => 'respondeu',
      () => 'calado',
    );
    await ana.send('oi pessoal, bora jogar?');
    await ana.send('/shrug');
    expect(await quiet).toBe('calado');
  }, 15_000);

  it('depois de um reinício do servidor, retoma a música do ponto em que estava, com a fila, quando alguém volta para a sala', async () => {
    const ana = await person('Ana');
    await ana.say('/play um');
    await ana.say('/play dois');
    await ana.say('/play tres');
    await ana.say('/volume 40');
    await ana.say('/repeat fila');
    await until(() => ana.human.stats().frames > 150);
    source.starts.length = 0;
    const { token } = ana.client;

    await server.restart();
    const back = await server.connectWithToken(token);
    // Entrar em outra sala não traz a música para lá.
    const snapshot = await joinDemoSpace(back);
    const other = snapshot.channels.find((c) => c.kind === 'voice' && c.id !== ana.voice)!;
    ok(await back.socket.emitWithAck('voice:join', { channelId: other.id }));
    await wait(1500);
    expect(source.starts).toEqual([]);

    const human = makeHuman(wrtc, { selfId: back.user.id, botId: ana.botId }, (signal) => back.socket.emit('voice:signal', { to: ana.botId, signal }));
    humans.push(human);
    back.socket.on('voice:signal', ({ from, signal }) => {
      if (from === ana.botId) human.receive(signal);
    });
    const resumed = nextEvent(back.socket, 'music:state', (state) => state?.current?.title === 'um');
    ok(await back.socket.emitWithAck('voice:join', { channelId: ana.voice }));
    expect(await resumed).toMatchObject({ volume: 40, repeat: 'all', paused: false, queue: [{ title: 'dois' }, { title: 'tres' }] });
    expect(source.starts).toHaveLength(1);
    expect(source.starts[0]).toMatchObject({ title: 'um' });
    expect(source.starts[0]!.startSeconds).toBeGreaterThanOrEqual(1);
    await until(() => human.stats().frames > 30);
  }, 30_000);

  it('o que foi parado de propósito, ou guardado há muito tempo, não volta depois de um reinício', async () => {
    const ana = await person('Ana');
    await ana.say('/play um');
    await ana.say('/stop');
    await server.restart();
    source.starts.length = 0;
    let back = await server.connectWithToken(ana.client.token);
    ok(await back.socket.emitWithAck('voice:join', { channelId: ana.voice }));
    await wait(1500);
    expect(source.starts).toEqual([]);

    const bruno = await person('Bruno');
    await bruno.say('/play dois');
    await server.restart();
    source.starts.length = 0;
    const { count } = await server.db.musicSnapshot.updateMany({ data: { savedAt: new Date(Date.now() - 10 * 60_000) } });
    expect(count).toBe(1);
    back = await server.connectWithToken(ana.client.token);
    ok(await back.socket.emitWithAck('voice:join', { channelId: ana.voice }));
    await wait(1500);
    expect(source.starts).toEqual([]);
  }, 30_000);

  it('repete a música e a fila, e a repetição acaba quando a música falha', async () => {
    const ana = await person('Ana');
    await ana.say('/play um');
    expect(await ana.say('/repeat musica')).toContain('Repetindo a música');
    // A fake dura 4 s: ao acabar, com a repetição de uma música, abre a mesma de novo (sem "Tocando agora" de novo).
    const opened = () => source.starts.filter((s) => s.title === 'um').length;
    const before = opened();
    await until(() => opened() >= before + 1, 12_000);
    expect(opened()).toBeGreaterThanOrEqual(before + 1);

    // Repetir a fila: a que sai volta para o fim.
    expect(await ana.say('/repeat fila')).toContain('Repetindo a fila');
    await ana.say('/play dois');
    expect(await ana.say('/skip', 2)).toContain('Pulei **um**');
    const queue = await ana.say('/fila');
    expect(queue).toContain('Tocando: **dois**');
    expect(queue).toContain('1. **um**');

    // Sem argumento passa para o modo seguinte (fila -> desligado) e entende modos escritos de outro jeito.
    expect(await ana.say('/repeat')).toContain('desligada');
    expect(await ana.say('/repeat talvez')).toContain('Use `/repeat off`');
    await ana.say('/stop');

    // Uma música que falha não fica em laço, mesmo com a repetição ligada.
    const bruno = await person('Bruno');
    await bruno.say('/repeat musica');
    const failedBefore = source.starts.filter((s) => s.title === 'quebrada').length;
    await bruno.say('/play quebrada');
    await wait(1500);
    expect(source.starts.filter((s) => s.title === 'quebrada').length).toBe(failedBefore + 1);
    await bruno.say('/stop');
  }, 60_000);

  it('vai para um ponto da música, avança e volta, e recusa o que não cabe', async () => {
    const ana = await person('Ana');
    await ana.say('/play ponto');
    expect(await ana.say('/seek 2')).toContain('Fui para 0:02');
    expect(source.starts.at(-1)).toEqual({ title: 'ponto', startSeconds: 2 });
    expect(await ana.say('/seek 1')).toContain('Fui para 0:01');
    expect(await ana.say('/seek +1')).toMatch(/Fui para 0:0[2]/);
    expect(source.starts.at(-1)!.startSeconds).toBe(2);
    expect(await ana.say('/seek -100')).toContain('Fui para 0:00');
    expect(source.starts.at(-1)!.startSeconds).toBe(0);
    expect(await ana.say('/seek 9:00')).toContain('Essa música tem 0:04');
    expect(await ana.say('/seek abc')).toContain('Use `/seek 1:30`');
    expect(await ana.say('/now')).toContain('**ponto**');
    await ana.say('/stop');
  }, 40_000);

  it('com mais de duas pessoas, pular é uma votação; quem pediu a música pula direto', async () => {
    const ana = await person('Ana');
    const bruno = await person('Bruno');
    const carla = await person('Carla');
    await ana.say('/play da ana');
    await ana.say('/play seguinte');
    await wait(300); // os avisos do bot chegam a todos: deixa os de Ana passarem antes de Bruno esperar o dele
    // Bruno e Carla votam; com 3 pessoas na sala bastam 2 votos.
    expect(await bruno.say('/skip')).toContain('Voto para pular registrado (1/2)');
    expect(await bruno.say('/skip')).toContain('Você já votou para pular (1/2)');
    await wait(300);
    expect(await carla.say('/skip', 2)).toContain('Pulei **da ana**');

    // Quem pediu a música pula sem votação.
    await wait(300);
    await bruno.say('/play do bruno');
    await wait(300);
    expect(await ana.say('/skip', 2)).toContain('Pulei **seguinte**');
    expect(await ana.say('/now')).toContain('**do bruno**');
    // Os votos de uma música não valem para a seguinte.
    expect(await ana.say('/skip')).toContain('Voto para pular registrado (1/2)');
    await ana.say('/stop');
  }, 60_000);

  it('com até duas pessoas, qualquer uma pula direto', async () => {
    const ana = await person('Ana');
    const bruno = await person('Bruno');
    await ana.say('/play da ana');
    await ana.say('/play outra');
    expect(await bruno.say('/skip', 2)).toContain('Pulei **da ana**');
    await ana.say('/stop');
  }, 40_000);

  describe('painel da sala', () => {
    const state = (p: Person, check: (s: MusicState | null) => boolean = () => true, ms = 8_000) =>
      nextEvent(p.client.socket, 'music:state', check, ms);
    const play = async (p: Person, input: string) => ok(await p.client.socket.emitWithAck('music:play', { input }));
    const control = (p: Person, request: MusicControl) => p.client.socket.emitWithAck('music:control', request);

    it('pede música, mostra o que toca e a fila, e controla tudo sem usar o chat', async () => {
      const ana = await person('Ana');
      const chatReplies: string[] = [];
      ana.client.socket.on('message:new', (m: Message) => m.authorId === ana.botId && chatReplies.push(m.content));

      let playing = state(ana, (s) => s?.current?.title === 'luar');
      const first = await play(ana, 'luar');
      expect(first.message).toContain('Tocando');
      const s1 = (await playing)!;
      expect(s1).toMatchObject({ paused: false, volume: 100, queue: [], notice: null });
      expect(s1.current).toMatchObject({ title: 'luar', artist: 'Banda de Teste', requestedBy: expect.stringContaining('Ana') });

      // Segunda música: entra na fila com id.
      const queued = state(ana, (s) => (s?.queue.length ?? 0) === 1);
      expect((await play(ana, 'dois')).message).toContain('Na fila');
      const s2 = (await queued)!;
      expect(s2.queue[0]).toMatchObject({ title: 'dois' });
      expect(s2.queue[0].id).toBeTruthy();

      // Volume, pausa (com a posição andando) e retomada.
      let next = state(ana, (s) => s?.volume === 40);
      ok(await control(ana, { action: 'volume', volume: 40 }));
      await next;
      await wait(1200);
      next = state(ana, (s) => s?.paused === true);
      ok(await control(ana, { action: 'pause' }));
      const paused = (await next)!;
      expect(paused.current!.positionMs).toBeGreaterThan(800);
      next = state(ana, (s) => s?.paused === false);
      ok(await control(ana, { action: 'resume' }));
      await next;

      // Tirar da fila e esvaziar.
      next = state(ana, (s) => s?.queue.length === 0);
      ok(await control(ana, { action: 'remove', id: s2.queue[0].id }));
      await next;
      expect(await control(ana, { action: 'remove', id: s2.queue[0].id })).toEqual({ ok: false, error: 'Essa música já saiu da fila.' });
      await play(ana, 'tres');
      next = state(ana, (s) => s?.queue.length === 0 && s?.current?.title === 'luar');
      ok(await control(ana, { action: 'clear' }));
      await next;

      // Pular sem fila: a música acaba e o painel mostra a sala parada.
      next = state(ana, (s) => s !== null && s.current === null);
      ok(await control(ana, { action: 'skip' }));
      await next;

      // Parar: o bot sai e o painel recebe `null`.
      const left = state(ana, (s) => s === null);
      await play(ana, 'quatro');
      ok(await control(ana, { action: 'stop' }));
      await left;

      // Nada disso falou no chat: o painel não tem canal de texto.
      expect(chatReplies).toEqual([]);
    }, 40_000);

    it('repete, avança no tempo e vota para pular pelo painel', async () => {
      const ana = await person('Ana');
      const bruno = await person('Bruno');
      await person('Carla');
      let next = state(ana, (s) => s?.current?.title === 'painel');
      await play(ana, 'painel');
      expect((await next)!).toMatchObject({ repeat: 'off', skipVoters: [], skipNeeded: 2 });

      next = state(ana, (s) => s?.repeat === 'all');
      ok(await control(ana, { action: 'repeat', mode: 'all' }));
      await next;

      next = state(ana, (s) => (s?.current?.positionMs ?? 0) >= 2000);
      ok(await control(ana, { action: 'seek', seconds: 2 }));
      expect((await next)!.current!.positionMs).toBeGreaterThanOrEqual(2000);
      expect(await control(ana, { action: 'seek', seconds: 600 })).toMatchObject({ ok: false });

      // Um voto de quem não pediu: aparece no estado, e a música continua.
      next = state(ana, (s) => (s?.skipVoters.length ?? 0) === 1);
      const voted = await control(bruno, { action: 'skip' });
      ok(voted);
      const s = (await next)!;
      expect(s.skipVoters).toEqual([bruno.client.user.id]);
      expect(s.current?.title).toBe('painel');
      ok(await control(ana, { action: 'stop' }));
    }, 40_000);

    it('toca a seguir e embaralha pelo painel', async () => {
      const ana = await person('Ana');
      await play(ana, 'luar');
      const full = state(ana, (s) => s?.queue.length === 3);
      for (const title of ['dois', 'tres', 'quatro']) await play(ana, title);

      // Uma música que já espera passa para a frente.
      const before = (await full)!;
      const four = before.queue.find((t) => t.title === 'quatro')!;
      let next = state(ana, (s) => s?.queue[0]?.title === 'quatro');
      ok(await control(ana, { action: 'top', id: four.id }));
      expect((await next)!.queue.map((t) => t.title).sort()).toEqual(['dois', 'quatro', 'tres']);
      expect(await control(ana, { action: 'top', id: 'nao-existe' })).toEqual({ ok: false, error: 'Essa música já saiu da fila.' });

      // Um pedido novo com `next` entra na frente.
      next = state(ana, (s) => s?.queue[0]?.title === 'cinco');
      ok(await ana.client.socket.emitWithAck('music:play', { input: 'cinco', next: true }));
      expect((await next)!.queue).toHaveLength(4);

      // Embaralhar mantém as mesmas músicas e o que está tocando.
      next = state(ana, (s) => s?.queue.length === 4);
      ok(await control(ana, { action: 'shuffle' }));
      const shuffled = (await next)!;
      expect(shuffled.queue.map((t) => t.title).sort()).toEqual(['cinco', 'dois', 'quatro', 'tres']);
      expect(shuffled.current?.title).toBe('luar');

      ok(await control(ana, { action: 'stop' }));
    }, 40_000);

    it('quem entra na sala com o bot tocando já recebe o estado', async () => {
      const ana = await person('Ana');
      await play(ana, 'cancao');
      const bruno = await person('Bruno', { inVoice: false });
      const got = state(bruno, (s) => s?.current?.title === 'cancao');
      ok(await bruno.client.socket.emitWithAck('voice:join', { channelId: bruno.voice }));
      expect((await got)!.channelId).toBe(bruno.voice);
      ok(await control(ana, { action: 'stop' }));
    }, 30_000);

    it('avisa no painel quando uma música não toca', async () => {
      const ana = await person('Ana');
      const failed = state(ana, (s) => Boolean(s?.notice));
      await play(ana, 'quebrada');
      expect((await failed)!.notice).toContain('Esse vídeo é privado');
      ok(await control(ana, { action: 'stop' }));
    }, 30_000);

    it('recusa quem não está em voz, quem está em outra sala e pedidos malformados', async () => {
      const fora = await person('Fora', { inVoice: false });
      expect(await fora.client.socket.emitWithAck('music:play', { input: 'oi' })).toEqual({
        ok: false,
        error: 'Entre em um canal de voz antes de usar os comandos de música.',
      });
      expect((await control(fora, { action: 'skip' })).ok).toBe(false);

      const ana = await person('Ana');
      await play(ana, 'toco');
      const outra = await person('Carla', { inVoice: false });
      const pareamento = channelNamed(await joinDemoSpace(outra.client), 'Pareamento').id;
      ok(await outra.client.socket.emitWithAck('voice:join', { channelId: pareamento }));
      const refused = await control(outra, { action: 'skip' });
      expect(refused.ok).toBe(false);
      expect(refused.ok === false && refused.error).toContain('Só quem está no canal de voz');

      const invalid = await ana.client.socket.emitWithAck('music:control', { action: 'explodir' } as never);
      expect(invalid).toEqual({ ok: false, error: 'Pedido inválido.' });
      expect(await ana.client.socket.emitWithAck('music:play', { input: 'https://exemplo.com/x.mp3' })).toEqual({
        ok: false,
        error: 'Só links do YouTube e do Spotify.',
      });
      ok(await control(ana, { action: 'stop' }));
    }, 40_000);
  });
});
