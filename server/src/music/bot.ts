// "Coreto Música": um robô que entra na sala de voz de quem pede e toca links do YouTube e do Spotify.
// Dá para comandá-lo pelo chat ("/play ...") ou pelo painel da sala (music:play e music:control). O áudio
// vai pela própria chamada, como mais um participante (bot-voice.ts), então o volume por pessoa, o anel
// de quem fala e "ensurdecer" funcionam como com qualquer outra voz. Quem está na sala recebe o estado
// do robô (o que toca, a fila, pausa, volume) em `music:state` a cada mudança.

import type { Channel, Id, Message } from '../../../shared/src/models.js';
import { hasPermission, Permission } from '../../../shared/src/permissions.js';
import {
  MAX_MESSAGE_LENGTH,
  type MusicControl,
  type MusicRepeat,
  type MusicState,
  type MusicTrackInfo,
  type SignalPayload,
} from '../../../shared/src/protocol.js';
import { joinPublicSpaces } from '../realtime/membership.js';
import { rooms, type IO } from '../realtime/types.js';
import { bumpUnread } from '../realtime/unread.js';
import { broadcastRoster, endVoiceSession } from '../realtime/voice.js';
import type { Store, VoiceObserver, VoiceSession } from '../store.js';
import type { MusicSnapshot } from '../store/music.js';
import type { IceConfig } from '../turn.js';
import { BotVoice, type Wrtc } from './bot-voice.js';
import { HELP_TEXT, parseCommand, parseRepeatMode, parseSeekTarget, type MusicCommand } from './commands.js';
import type { MusicConfig } from './config.js';
import { parseMusicRequest } from './links.js';
import { FramePacer } from './pacer.js';
import { describeTrack, formatDuration, TrackQueue, type Track } from './queue.js';
import { MusicError, type AudioHandle, type MusicSource } from './source.js';

export const BOT_NAME = 'Coreto Música';
export const BOT_COLOR = '#e5a54b';
/** Identifica a sessão de voz do bot: não é um socket de verdade. */
export const BOT_SOCKET_ID = 'bot:musica';

/** Quanto áudio fica pronto na frente do relógio; passou disso, o download espera. */
const BUFFER_HIGH_MS = 4000;
const BUFFER_LOW_MS = 1500;
const TICK_MS = 250;
/** Sem ninguém na sala, o bot espera um pouco (quem caiu pode voltar) e sai. */
const EMPTY_ROOM_LEAVE_MS = 60_000;
/** De quanto em quanto tempo o ponto da música é guardado (as mudanças na fila são guardadas na hora). */
const SAVE_EVERY_MS = 10_000;
/** Depois de um reinício, a música guardada há mais tempo que isto não volta. */
const RESTORE_WINDOW_MS = 5 * 60_000;
/** Quem acabou de entrar ainda está montando a chamada; o bot espera um instante antes de ligar. */
const RESTORE_DELAY_MS = 1_000;
const QUEUE_LINES = 10;
const MAX_VOLUME = 150;

interface Playing {
  track: Track;
  handle: AudioHandle;
  /** O download está parado porque já há áudio de sobra. */
  throttled: boolean;
  /** De onde esta reprodução começou, em ms (0, ou o ponto para onde se avançou ou voltou). */
  startMs: number;
  /** Quem já votou para pular esta música. */
  skipVotes: Set<Id>;
}

/** O que `/repeat` sem argumento faz: passa para o modo seguinte. */
const NEXT_REPEAT: Record<MusicRepeat, MusicRepeat> = { off: 'one', one: 'all', all: 'off' };
const REPEAT_TEXT: Record<MusicRepeat, string> = {
  off: 'Repetição desligada.',
  one: 'Repetindo a música que está tocando.',
  all: 'Repetindo a fila: o que acaba volta para o fim dela.',
};

interface Room {
  channelId: Id;
  spaceId: Id;
  voice: BotVoice;
  pacer: FramePacer;
  queue: TrackQueue;
  session: VoiceSession;
  now: Playing | null;
  paused: boolean;
  volume: number;
  repeat: MusicRepeat;
  /** Onde responder no chat: o canal do último comando de chat; `null` se só se usou o painel. */
  textChannel: Channel | null;
  /** Último problema ao tocar, para o painel mostrar. */
  notice: string | null;
  emptySince: number | null;
  idleSince: number | null;
  /** Quando o estado foi guardado pela última vez. */
  savedAt: number;
  timer: ReturnType<typeof setInterval>;
}

/** Como responder a quem pediu: no chat (uma mensagem) ou ao painel (texto devolvido no ack). */
type Reply = (text: string, isError?: boolean) => Promise<void>;

export interface MusicBotDeps {
  io: IO;
  store: Store;
  ice: IceConfig;
  source: MusicSource;
  config: MusicConfig;
  wrtc: Wrtc;
  userId: Id;
}

/** O resultado de um pedido do painel: o aviso para mostrar, ou o motivo da recusa. */
export type PanelResult = { ok: true; message: string } | { ok: false; error: string };

const trackInfo = (track: Track): MusicTrackInfo => ({
  id: track.id,
  title: track.title,
  artist: track.artist,
  durationSeconds: track.durationSeconds,
  requestedBy: track.requestedBy,
});

export class MusicBot implements VoiceObserver {
  private room: Room | null = null;
  /** Um comando de cada vez: dois "/play" juntos não podem se atropelar. */
  private commands: Promise<void> = Promise.resolve();
  /** As gravações do estado, uma de cada vez, para a última valer. */
  private saves: Promise<void> = Promise.resolve();
  /** Até quando vale retomar o que tocava antes de o servidor reiniciar; 0 depois que o bot já entrou numa sala. */
  private restoreUntil = Date.now() + RESTORE_WINDOW_MS;

  constructor(private readonly deps: MusicBotDeps) {}

  get userId(): Id {
    return this.deps.userId;
  }

  // ── Entradas ───────────────────────────────────────────────────────────────

  /** Chame para cada mensagem nova de canal; só reage a comandos de pessoas. */
  onMessage(message: Message, channel: Channel): void {
    if (message.authorId === this.userId || this.deps.store.users.get(message.authorId)?.isBot) return;
    const command = parseCommand(message.content);
    if (!command) return;
    const reply: Reply = (text) => this.say(channel, text);
    this.enqueue(() => this.run(command, message.authorId, reply, channel)).catch((err: unknown) =>
      console.error('[música] comando', command.name, err),
    );
  }

  /** Um pedido de música vindo do painel. */
  async playFromPanel(authorId: Id, input: string, next = false): Promise<PanelResult> {
    return this.fromPanel(authorId, { name: next ? 'playnext' : 'play', args: input.slice(0, 600) });
  }

  /** Um controle vindo do painel (pular, pausar, volume, tirar da fila...). */
  async controlFromPanel(authorId: Id, control: MusicControl): Promise<PanelResult> {
    switch (control.action) {
      case 'skip':
      case 'pause':
      case 'resume':
      case 'stop':
      case 'clear':
      case 'shuffle':
        return this.fromPanel(authorId, { name: control.action, args: '' });
      case 'volume':
        return this.fromPanel(authorId, { name: 'volume', args: String(control.volume) });
      case 'remove':
      case 'top':
        return this.fromPanel(authorId, { name: control.action, args: String(control.id) });
      case 'repeat':
        return this.fromPanel(authorId, { name: 'repeat', args: control.mode });
      case 'seek':
        return this.fromPanel(authorId, { name: 'seek', args: String(Math.round(control.seconds)) });
    }
  }

  private async fromPanel(authorId: Id, command: MusicCommand): Promise<PanelResult> {
    const messages: string[] = [];
    let failure: string | null = null;
    const reply: Reply = async (text, isError) => {
      if (isError) failure ??= text;
      else messages.push(text);
    };
    await this.enqueue(() => this.run(command, authorId, reply, null));
    return failure ? { ok: false, error: failure } : { ok: true, message: messages.join(' ') };
  }

  signal(from: Id, to: Id, signal: SignalPayload): boolean {
    if (to !== this.userId) return false;
    this.room?.voice.handleSignal(from, signal);
    return true;
  }

  sessionStarted(session: VoiceSession): void {
    const room = this.room;
    if (!room && session.socketId !== BOT_SOCKET_ID && Date.now() < this.restoreUntil) {
      this.enqueue(() => this.restore(session.channelId)).catch((err: unknown) => console.error('[música] retomar', err));
    }
    if (!room || session.socketId === BOT_SOCKET_ID || session.channelId !== room.channelId) return;
    // Quem entra na sala com o bot já vê o que está tocando.
    this.deps.io.to(session.socketId).emit('music:state', this.state(room));
  }

  sessionEnded(session: VoiceSession): void {
    const room = this.room;
    if (!room || session.userId === this.userId || session.channelId !== room.channelId) return;
    room.voice.closePeer(session.userId);
    if (this.humans(room) === 0) room.emptySince = Date.now();
  }

  /** Encerra tudo (o servidor está desligando), guardando o que tocava para retomar quando ele voltar. */
  async shutdown(): Promise<void> {
    if (this.room) {
      this.save(this.room);
      this.leave(this.room, { forget: false });
    }
    await this.saves;
  }

  private enqueue(job: () => Promise<void>): Promise<void> {
    const next = this.commands.then(job);
    this.commands = next.catch(() => {});
    return next;
  }

  // ── Comandos ───────────────────────────────────────────────────────────────

  private async run(command: MusicCommand, authorId: Id, reply: Reply, channel: Channel | null): Promise<void> {
    const { store } = this.deps;
    if (command.name === 'help') return reply(HELP_TEXT);

    const author = store.voice.get(authorId);
    if (!author || author.socketId === BOT_SOCKET_ID) {
      return reply('Entre em um canal de voz antes de usar os comandos de música.', true);
    }
    if (command.name === 'play' || command.name === 'playnext') {
      return this.play(command.args, authorId, author, reply, channel, command.name === 'playnext');
    }

    const room = this.room;
    if (!room || room.channelId !== author.channelId) {
      return reply(
        room
          ? `Só quem está no canal de voz onde estou tocando (${this.channelName(room.channelId)}) pode usar esse comando.`
          : 'Não estou tocando nada agora.',
        true,
      );
    }
    if (channel) room.textChannel = channel;

    switch (command.name) {
      case 'skip': {
        const { now } = room;
        if (!now) return reply('Não há nada tocando.', true);
        const vote = this.voteSkip(room, now, authorId);
        if (!vote.done) {
          this.publish(room);
          return reply(
            vote.already
              ? `Você já votou para pular (${vote.votes}/${vote.needed}).`
              : `Voto para pular registrado (${vote.votes}/${vote.needed}). Faltam ${vote.needed - vote.votes}.`,
          );
        }
        await reply(`Pulei **${now.track.title}**.`);
        return this.playNext(room, 'skip');
      }
      case 'repeat': {
        const mode = parseRepeatMode(command.args);
        if (mode === null) return reply('Use `/repeat off`, `/repeat musica` ou `/repeat fila` (sem nada, passa para o modo seguinte).', true);
        room.repeat = mode === 'next' ? NEXT_REPEAT[room.repeat] : mode;
        this.publish(room);
        return reply(REPEAT_TEXT[room.repeat]);
      }
      case 'seek':
        return this.seek(room, command.args, reply);
      case 'pause':
        if (!room.now) return reply('Não há nada tocando.', true);
        room.paused = true;
        room.pacer.pause();
        this.publish(room);
        return reply('Pausado. Use `/resume` para continuar.');
      case 'resume':
        if (!room.paused) return reply('Não está pausado.', true);
        room.paused = false;
        if (room.now) room.pacer.start();
        this.publish(room);
        return reply('Continuando.');
      case 'stop':
        await reply('Parando e saindo da chamada.');
        return this.leave(room);
      case 'clear': {
        const removed = room.queue.clearWaiting();
        this.publish(room);
        return reply(removed > 0 ? `Tirei ${removed} música${removed === 1 ? '' : 's'} da fila.` : 'A fila já está vazia.');
      }
      case 'remove': {
        const track = room.queue.upcoming().find((t) => t.id === command.args);
        if (!track || !room.queue.remove(track.id)) return reply('Essa música já saiu da fila.', true);
        this.publish(room);
        return reply(`Tirei **${track.title}** da fila.`);
      }
      case 'top': {
        const track = room.queue.upcoming().find((t) => t.id === command.args);
        if (!track || !room.queue.moveToFront(track.id)) return reply('Essa música já saiu da fila.', true);
        this.publish(room);
        return reply(`**${track.title}** toca a seguir.`);
      }
      case 'shuffle': {
        const count = room.queue.shuffle();
        if (count < 2) return reply('A fila precisa ter pelo menos duas músicas para embaralhar.');
        this.publish(room);
        return reply(`Embaralhei as ${count} músicas da fila.`);
      }
      case 'queue':
        return reply(this.describeQueue(room));
      case 'now':
        return reply(room.now ? `Tocando: ${describeTrack(room.now.track)} · pedido por ${room.now.track.requestedBy}` : 'Não há nada tocando.');
      case 'volume': {
        if (!command.args) return reply(`Volume: ${room.volume}%.`);
        const value = Number(command.args.replace('%', ''));
        if (!Number.isFinite(value) || value < 0 || value > MAX_VOLUME) {
          return reply(`Use um número de 0 a ${MAX_VOLUME} (100 é o volume normal).`, true);
        }
        room.volume = Math.round(value);
        room.pacer.gain = room.volume / 100;
        this.publish(room);
        return reply(`Volume: ${room.volume}%. (Cada pessoa também pode ajustar a minha voz só para si, clicando com o botão direito em mim.)`);
      }
    }
  }

  private async play(
    args: string,
    authorId: Id,
    author: VoiceSession,
    reply: Reply,
    channel: Channel | null,
    front = false,
  ): Promise<void> {
    const { store, config, source } = this.deps;
    const request = parseMusicRequest(args);
    if (request.kind === 'invalid') return reply(request.reason, true);
    if (this.room && this.room.channelId !== author.channelId) {
      if (this.humans(this.room) > 0) {
        return reply(`Já estou tocando em ${this.channelName(this.room.channelId)}. Entre lá ou espere acabar.`, true);
      }
      this.leave(this.room);
    }
    const requestedBy = store.users.get(authorId)?.displayName ?? 'alguém';

    const capacity = config.maxQueue - (this.room?.queue.size ?? 0);
    if (capacity <= 0) return reply(`A fila está cheia (${config.maxQueue} músicas).`, true);

    let found;
    try {
      found = await source.resolve(request, requestedBy, Math.min(capacity, config.maxPlaylistTracks));
    } catch (err) {
      if (err instanceof MusicError) return reply(err.message, true);
      throw err;
    }

    found = found.map((track) => ({ ...track, requesterId: authorId }));

    // Quem pediu pode ter saído da sala enquanto a busca rodava.
    const still = store.voice.get(authorId);
    if (!still || still.channelId !== author.channelId) return;
    const room = this.room ?? (await this.join(author.channelId, channel));
    if (!room) return reply('Não consegui entrar na chamada.', true);
    if (channel) room.textChannel = channel;

    const wasIdle = !room.now;
    const added = room.queue.add(found, { front });
    room.idleSince = null;
    if (wasIdle) {
      await this.playNext(room, 'ended');
      if (added.length > 1) await reply(`Mais ${added.length - 1} músicas na fila.`);
    } else {
      this.publish(room);
      if (added.length === 1) {
        await reply(
          front
            ? `Toca a seguir: ${describeTrack(added[0])} · pedido por ${requestedBy}`
            : `Na fila (#${room.queue.size}): ${describeTrack(added[0])} · pedido por ${requestedBy}`,
        );
      } else {
        const where = front ? 'tocam a seguir' : 'adicionadas à fila';
        await reply(`${added.length} músicas ${where}${added.length < found.length ? ` (a fila comporta ${config.maxQueue})` : ''}.`);
      }
    }
    // No chat, o aviso "Tocando agora" já vai para o canal; o painel não tem chat, então recebe o texto no retorno.
    if (wasIdle && !channel) await reply(`Tocando: ${describeTrack(added[0])}.`);
  }

  private describeQueue(room: Room): string {
    const lines: string[] = [];
    if (room.now) lines.push(`Tocando: ${describeTrack(room.now.track)} · pedido por ${room.now.track.requestedBy}`);
    const upcoming = room.queue.upcoming();
    if (upcoming.length === 0) lines.push('A fila está vazia.');
    else {
      lines.push(`Na fila (${upcoming.length}):`);
      upcoming.slice(0, QUEUE_LINES).forEach((track, i) => lines.push(`${i + 1}. ${describeTrack(track)}`));
      if (upcoming.length > QUEUE_LINES) lines.push(`… e mais ${upcoming.length - QUEUE_LINES}.`);
      const total = upcoming.reduce((sum, t) => sum + (t.durationSeconds ?? 0), 0);
      if (total > 0) lines.push(`Tempo da fila: ${formatDuration(total)}`);
    }
    return lines.join('\n');
  }

  // ── Estado para o painel ───────────────────────────────────────────────────

  private state(room: Room): MusicState {
    return {
      channelId: room.channelId,
      current: room.now ? { ...trackInfo(room.now.track), positionMs: room.now.startMs + room.pacer.playedMs } : null,
      paused: room.paused,
      volume: room.volume,
      queue: room.queue.upcoming().map(trackInfo),
      notice: room.notice,
      repeat: room.repeat,
      skipVoters: this.skipStatus(room).votes,
      skipNeeded: this.skipStatus(room).needed,
    };
  }

  /** Manda o estado a quem está na sala. */
  private publish(room: Room): void {
    if (this.room !== room) return;
    this.save(room);
    this.deps.io.to(rooms.voice(room.channelId)).emit('music:state', this.state(room));
  }

  // ── Retomar depois de um reinício ──────────────────────────────────────────

  /** Guarda o que toca e a fila (ou esquece, se não há nada). Não espera: a música não pode depender do banco. */
  private save(room: Room): void {
    room.savedAt = Date.now();
    const { now } = room;
    const queue = room.queue.upcoming();
    this.write(
      now || queue.length > 0
        ? {
            channelId: room.channelId,
            textChannelId: room.textChannel?.id ?? null,
            current: now && { track: now.track, positionMs: now.startMs + room.pacer.playedMs },
            queue: [...queue],
            paused: room.paused,
            volume: room.volume,
            repeat: room.repeat,
          }
        : null,
    );
  }

  private write(snapshot: MusicSnapshot | null): void {
    const { music } = this.deps.store;
    this.saves = this.saves
      .then(() => (snapshot ? music.save(snapshot) : music.clear()))
      .catch((err: unknown) => console.error('[música] não consegui guardar a fila', err));
  }

  /** Alguém voltou para a sala onde o bot tocava antes de o servidor reiniciar: continua de onde parou. */
  private async restore(channelId: Id): Promise<void> {
    if (this.room || Date.now() >= this.restoreUntil) return;
    const saved = await this.deps.store.music.load();
    if (!saved || saved.snapshot.channelId !== channelId || Date.now() - saved.savedAt.getTime() > RESTORE_WINDOW_MS) return;
    await new Promise((resolve) => setTimeout(resolve, RESTORE_DELAY_MS));
    // Saiu nesse instante: fica para o próximo que entrar.
    if (this.humansIn(channelId) === 0) return;

    const { current, queue, paused, volume, repeat, textChannelId } = saved.snapshot;
    const textChannel = textChannelId ? (this.deps.store.channels.get(textChannelId) ?? null) : null;
    const room = await this.join(channelId, textChannel);
    if (!room) return;
    room.paused = paused;
    room.volume = volume;
    room.repeat = repeat;
    for (const track of queue) room.queue.requeue(track);
    if (!current) return this.playNext(room, 'ended');
    const { track } = current;
    // Sem saber a duração não dá para ir a um ponto: recomeça a música.
    const at = track.durationSeconds === null ? 0 : Math.floor(current.positionMs / 1000);
    if (track.durationSeconds === null || at < track.durationSeconds - 1) return this.startTrack(room, track, at);
    // Parou no finzinho: conta como acabada.
    if (repeat === 'one') return this.startTrack(room, track, 0);
    if (repeat === 'all') room.queue.requeue(track);
    return this.playNext(room, 'ended');
  }

  // ── Sala de voz ────────────────────────────────────────────────────────────

  /** Entra no canal de voz e liga para quem já está lá. */
  private async join(channelId: Id, channel: Channel | null): Promise<Room | null> {
    const { io, store, ice, wrtc, userId } = this.deps;
    const voiceChannel = store.channels.get(channelId);
    if (!voiceChannel) return null;
    await joinPublicSpaces(io, store, userId);

    const voice = new BotVoice({
      wrtc,
      botId: userId,
      iceServers: ice.iceServers(userId),
      iceTransportPolicy: ice.transportPolicy,
      sendSignal: (to, signal) => {
        const target = store.voice.get(to);
        if (target && target.channelId === voiceChannel.id) io.to(target.socketId).emit('voice:signal', { from: userId, signal });
      },
    });
    const session: VoiceSession = {
      userId,
      channelId: voiceChannel.id,
      spaceId: voiceChannel.spaceId,
      muted: false,
      deafened: false,
      video: false,
      streaming: false,
      streamTitle: null,
      activity: null,
      watching: [],
      socketId: BOT_SOCKET_ID,
      streamPreview: null,
      streamPreviewAt: 0,
    };
    const pacer = new FramePacer(
      (frame) => voice.pushFrame(frame),
      () => this.onTrackEnded(),
    );
    const room: Room = {
      channelId: voiceChannel.id,
      spaceId: voiceChannel.spaceId,
      voice,
      pacer,
      queue: new TrackQueue(this.deps.config.maxQueue),
      session,
      now: null,
      paused: false,
      volume: 100,
      repeat: 'off',
      textChannel: channel,
      notice: null,
      emptySince: null,
      idleSince: null,
      savedAt: Date.now(),
      timer: setInterval(() => this.tick(), TICK_MS),
    };
    this.room = room;
    this.restoreUntil = 0;

    const present = store.voiceIn(voiceChannel.id).map((s) => s.userId);
    store.voice.set(userId, session);
    broadcastRoster(io, store, session.spaceId, session.channelId);
    voice.join(present);
    return room;
  }

  private leave(room: Room, { forget = true }: { forget?: boolean } = {}): void {
    if (this.room !== room) return;
    if (forget) this.write(null);
    this.deps.io.to(rooms.voice(room.channelId)).emit('music:state', null);
    this.room = null;
    clearInterval(room.timer);
    room.now?.handle.stop();
    room.now = null;
    room.pacer.stop();
    room.queue.reset();
    room.voice.close();
    const { io, store } = this.deps;
    if (store.voice.get(this.userId) === room.session) endVoiceSession(io, store, room.session);
  }

  private humans(room: Room): number {
    return this.humansIn(room.channelId);
  }

  private humansIn(channelId: Id): number {
    return this.deps.store.voiceIn(channelId).filter((s) => s.socketId !== BOT_SOCKET_ID).length;
  }

  private channelName(channelId: Id): string {
    const channel = this.deps.store.channels.get(channelId);
    return channel ? `#${channel.name}` : 'outro canal';
  }

  /** Vigia o essencial a cada instante: o ritmo do download, a sala vazia e a fila parada. */
  private tick(): void {
    const room = this.room;
    if (!room) return;
    const { now } = room;
    if (now) {
      if (now.throttled && room.pacer.bufferedMs < BUFFER_LOW_MS) {
        now.throttled = false;
        now.handle.pcm.resume();
      }
      if (Date.now() - room.savedAt > SAVE_EVERY_MS) this.save(room);
    } else if (room.idleSince !== null && Date.now() - room.idleSince > this.deps.config.idleSeconds * 1000) {
      room.idleSince = null;
      const goodbye = room.textChannel ? this.say(room.textChannel, 'Fila vazia, saindo da chamada. Use `/play` para me chamar de novo.') : Promise.resolve();
      void goodbye.then(() => this.leave(room));
    }
    if (room.emptySince !== null) {
      if (this.humans(room) > 0) room.emptySince = null;
      else if (Date.now() - room.emptySince > EMPTY_ROOM_LEAVE_MS) this.leave(room);
    }
  }

  // ── Reprodução ─────────────────────────────────────────────────────────────

  /**
   * Para a música de agora (se houver) e começa a próxima. `ended`: ela acabou sozinha (com a repetição de uma música,
   * toca a mesma de novo); `skip`: pularam. Com a repetição da fila, a que saiu volta para o fim dela.
   */
  private async playNext(room: Room, reason: 'ended' | 'skip'): Promise<void> {
    const previous = room.now;
    // Só repete o que de fato tocou: uma música que falhou não pode ficar em laço.
    const played = reason === 'skip' || room.pacer.playedMs > 0 || (previous?.startMs ?? 0) > 0;
    room.now?.handle.stop();
    room.now = null;
    room.pacer.stop();
    let track: Track | null;
    if (previous && reason === 'ended' && room.repeat === 'one' && played) {
      track = previous.track;
    } else {
      if (previous && room.repeat === 'all' && played) room.queue.requeue(previous.track);
      track = room.queue.advance();
    }
    if (!track) {
      this.setActivity(room, null);
      room.idleSince = Date.now();
      this.publish(room);
      return;
    }
    room.idleSince = null;
    room.notice = null;
    this.startTrack(room, track, 0);
    // Repetindo a mesma música, não enche o chat de "Tocando agora".
    if (room.textChannel && track !== previous?.track) {
      await this.say(room.textChannel, `▶ Tocando agora: ${describeTrack(track)} · pedido por ${track.requestedBy}`);
    }
  }

  /** Abre o áudio da música (a partir de `startSeconds`) e liga tudo; quem chama já parou a anterior. */
  private startTrack(room: Room, track: Track, startSeconds: number, votes: Set<Id> = new Set()): void {
    const handle = this.deps.source.open(track, startSeconds);
    const playing: Playing = { track, handle, throttled: false, startMs: startSeconds * 1000, skipVotes: votes };
    room.now = playing;
    room.pacer.gain = room.volume / 100;
    this.setActivity(room, track.title);

    handle.pcm.on('data', (chunk: Buffer) => {
      if (room.now !== playing) return;
      room.pacer.push(chunk);
      if (room.pacer.bufferedMs > BUFFER_HIGH_MS) {
        playing.throttled = true;
        handle.pcm.pause();
      }
    });
    handle.pcm.on('end', () => {
      if (room.now === playing) room.pacer.end();
    });
    void handle.finished.then(({ error }) => {
      if (room.now !== playing || !error) return;
      room.notice = `Não consegui tocar ${track.title}: ${error}`;
      this.publish(room);
      if (room.textChannel) void this.say(room.textChannel, `Não consegui tocar **${track.title}**: ${error}`);
    });
    if (!room.paused) room.pacer.start();
    this.publish(room);
  }

  /** Vai para um ponto da música que está tocando: abre o áudio de novo a partir dele. */
  private async seek(room: Room, args: string, reply: Reply): Promise<void> {
    const { now } = room;
    if (!now) return reply('Não há nada tocando.', true);
    const target = parseSeekTarget(args);
    if (!target) return reply('Use `/seek 1:30` para ir a um ponto, ou `/seek +30` e `/seek -15` para avançar ou voltar.', true);
    const duration = now.track.durationSeconds;
    if (duration === null) return reply('Não sei a duração dessa música, então não dá para ir a um ponto dela.', true);
    const current = (now.startMs + room.pacer.playedMs) / 1000;
    const wanted = Math.max(0, target.relative ? current + target.seconds : target.seconds);
    if (wanted >= duration - 1) return reply(`Essa música tem ${formatDuration(duration)}. Use \`/skip\` para ir para a próxima.`, true);
    const at = Math.floor(wanted);
    now.handle.stop();
    room.pacer.stop();
    this.startTrack(room, now.track, at, now.skipVotes);
    return reply(`Fui para ${formatDuration(at)}.`);
  }

  // ── Votação para pular ─────────────────────────────────────────────────────

  /** Quem está na sala (sem o bot), quantos votos pulam a música e quem já votou entre os que ainda estão. */
  private skipStatus(room: Room): { humans: Set<Id>; needed: number; votes: Id[] } {
    const humans = new Set(
      this.deps.store
        .voiceIn(room.channelId)
        .filter((s) => s.socketId !== BOT_SOCKET_ID)
        .map((s) => s.userId),
    );
    // Até duas pessoas, qualquer uma pula; com mais, é preciso a metade da sala mais um.
    const needed = humans.size <= 2 ? 1 : Math.floor(humans.size / 2) + 1;
    const votes = room.now ? [...room.now.skipVotes].filter((id) => humans.has(id)) : [];
    return { humans, needed, votes };
  }

  /** Conta o voto de `voter`; `done` quando a música deve pular (quem pediu a música pula direto). */
  private voteSkip(room: Room, now: Playing, voter: Id): { done: boolean; already: boolean; votes: number; needed: number } {
    const already = now.skipVotes.has(voter);
    now.skipVotes.add(voter);
    const { needed, votes } = this.skipStatus(room);
    const done = now.track.requesterId === voter || votes.length >= needed;
    return { done, already, votes: votes.length, needed };
  }

  private onTrackEnded(): void {
    const room = this.room;
    if (!room) return;
    this.enqueue(() => this.playNext(room, 'ended')).catch((err: unknown) => console.error('[música] próxima', err));
  }

  private setActivity(room: Room, text: string | null): void {
    const activity = text ? `♪ ${text}`.slice(0, 100) : null;
    if (room.session.activity === activity) return;
    room.session.activity = activity;
    broadcastRoster(this.deps.io, this.deps.store, room.spaceId, room.channelId);
  }

  // ── Respostas ──────────────────────────────────────────────────────────────

  private async say(channel: Channel, text: string): Promise<void> {
    const { io, store, userId } = this.deps;
    try {
      await joinPublicSpaces(io, store, userId);
      if (!hasPermission(store.permissionsFor(userId, channel), Permission.SEND_MESSAGES)) return;
      const message = await store.messages.add(channel.id, userId, text.slice(0, MAX_MESSAGE_LENGTH));
      io.to(rooms.channel(channel.id)).emit('message:new', message);
      bumpUnread(io, store, channel.id, userId);
    } catch (err) {
      console.error('[música] não consegui responder no chat', err);
    }
  }
}
