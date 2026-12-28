// Salas de voz: o servidor guarda quem está em cada sala e repassa a
// sinalização WebRTC (SDP e candidatos ICE). O áudio vai direto entre os
// navegadores (malha P2P). Para salas grandes, troque por um SFU; ver README.
//
// Compartilhamento de tela: o servidor só guarda quem está ao vivo e quem
// assiste a quem (`streaming`/`watching` na lista da sala). Quem transmite
// lê essa lista e manda o vídeo apenas para quem está assistindo.

import { MAX_WATCHED_STREAMS, type Id, type VoiceParticipant } from '../../../shared/src/models.js';
import { Permission } from '../../../shared/src/permissions.js';
import type { SignalPayload } from '../../../shared/src/protocol.js';
import { cleanDrawChunk } from '../../../shared/src/stream-drawing.js';
import { toParticipant, type Store, type VoiceSession } from '../store.js';
import { TOO_FAST, type RateLimits } from '../rate-limit.js';
import type { SfuConfig } from '../sfu.js';
import type { IceConfig } from '../turn.js';
import { channelWithPermission, isFunction } from './guards.js';
import { rooms, type AppSocket, type IO } from './types.js';

/**
 * Quando a conexão de alguém cai por problema de rede (troca de Wi-Fi, queda curta), a sessão de voz dela fica guardada por
 * este tempo: se a pessoa volta, retoma a chamada sem que as conexões diretas com os outros sejam refeitas. Passado o prazo,
 * sai da sala como se tivesse desconectado agora.
 */
export const VOICE_GRACE_MS = 20_000;
/** Motivos de desconexão que são a rede caindo, e não a pessoa (ou o servidor) encerrando de propósito. */
const DROPPED_REASONS = new Set(['transport close', 'transport error', 'ping timeout']);
/** Sinais guardados para quem está fora do ar; passando disso, os mais novos são descartados. */
const MAX_PENDING_SIGNALS = 300;

const MAX_SDP_LENGTH = 100_000;
const MAX_STREAM_ID_LENGTH = 100;
const isStreamId = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= MAX_STREAM_ID_LENGTH;

const MAX_STREAM_TITLE_LENGTH = 100;
/** Miniaturas de 320×180 em JPEG ficam em ~10 a 30 KB; 120 KB é folga, e o ritmo é limitado. */
const MAX_PREVIEW_LENGTH = 120_000;
const MIN_PREVIEW_INTERVAL_MS = 2000;
const PREVIEW_PATTERN = /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/;

const isPreviewImage = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= MAX_PREVIEW_LENGTH && PREVIEW_PATTERN.test(value);

/** O nome do que é compartilhado, sem espaços sobrando; vazio ou inválido vira `null`. */
function cleanStreamTitle(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const title = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_STREAM_TITLE_LENGTH);
  return title || null;
}

function isSignal(value: unknown): value is SignalPayload {
  if (typeof value !== 'object' || value === null) return false;
  const signal = value as Partial<Record<string, unknown>>;
  if (signal.kind === 'description') {
    const d = signal.description as Partial<Record<string, unknown>> | undefined;
    return (
      (d?.type === 'offer' || d?.type === 'answer') && typeof d.sdp === 'string' && d.sdp.length < MAX_SDP_LENGTH
    );
  }
  if (signal.kind === 'media') return isStreamId(signal.camera) && isStreamId(signal.screen);
  return signal.kind === 'candidate' && typeof signal.candidate === 'object' && signal.candidate !== null;
}

export function broadcastRoster(io: IO, store: Store, spaceId: Id, channelId: Id): void {
  const participants = store.voiceIn(channelId).map(toParticipant);
  // Quem entrou com a máscara só vê a si mesmo, e recebe a própria lista direto (o filtro das salas segura a dos outros).
  for (const session of store.sessionsIn(channelId)) {
    if (session.hidden) sendOwnRoster(io, session, [toParticipant(session)]);
  }
  // Quem está na chamada recebe também pela sala de voz: ao abrir outro espaço, o socket sai da sala do espaço da chamada
  // e, sem isto, a lista de quem está nela (e de quem assiste à sua tela) pararia de chegar. O Socket.IO não repete o aviso
  // para quem está nas duas salas.
  io.to(rooms.space(spaceId)).to(rooms.voice(channelId)).emit('voice:update', { channelId, participants });
}

function sendOwnRoster(io: IO, session: VoiceSession, participants: VoiceParticipant[]): void {
  io.sockets.sockets.get(session.socketId)?.emit('voice:update', { channelId: session.channelId, participants });
}

/**
 * Encerra uma sessão de voz no servidor e avisa os outros participantes.
 * Com `reason`, também avisa o dono da sessão, que ainda não sabe que saiu.
 */
export function endVoiceSession(io: IO, store: Store, session: VoiceSession, reason?: string): void {
  clearTimeout(session.detachTimer);
  store.voice.delete(session.userId);
  // A sessão com máscara ninguém conhecia: só a própria pessoa precisa saber que acabou.
  if (session.hidden) {
    if (reason) io.to(session.socketId).emit('voice:ended', { reason });
    sendOwnRoster(io, session, []);
    return;
  }
  for (const observer of store.voiceObservers) observer.sessionEnded?.(session);
  if (session.streaming) stopWatchersOf(store, session);
  if (reason) io.to(session.socketId).emit('voice:ended', { reason });
  io.in(session.socketId).socketsLeave(rooms.voice(session.channelId));
  io.to(rooms.voice(session.channelId)).emit('voice:peer-left', { userId: session.userId });
  broadcastRoster(io, store, session.spaceId, session.channelId);
}

/** Quem assistia à transmissão deixa de assistir (ela acabou). */
function stopWatchersOf(store: Store, streamer: VoiceSession): void {
  for (const viewer of store.voiceIn(streamer.channelId)) {
    if (viewer.watching.includes(streamer.userId)) viewer.watching = viewer.watching.filter((id) => id !== streamer.userId);
  }
}

export function registerVoice(
  io: IO,
  socket: AppSocket,
  store: Store,
  ice: IceConfig,
  sfu: SfuConfig | null,
  limits: RateLimits,
  graceMs = VOICE_GRACE_MS,
): void {
  const { userId } = socket.data;
  // Cada aviso de estado (mutar, câmera, transmitir, assistir) é repassado à sala inteira: o limite é por pessoa.
  // Sair e parar de transmitir/assistir nunca são recusados: só diminuem o estado, e ficar preso nele seria pior.
  const stateAllowed = () => limits.voiceState.take(userId);
  const endSession = (session: VoiceSession, reason?: string) => endVoiceSession(io, store, session, reason);

  /** Só o socket que abriu a sessão pode encerrá-la. */
  const leave = () => {
    const session = store.voice.get(userId);
    if (session?.socketId === socket.id) endSession(session);
  };

  socket.on('voice:join', (req, ack) => {
    if (!isFunction(ack)) return;
    if (!limits.voiceJoin.take(userId)) return ack(TOO_FAST);
    const channel = channelWithPermission(store, userId, req?.channelId, 'voice', Permission.CONNECT);
    if (!channel) return ack({ ok: false, error: 'Você não pode entrar neste canal de voz.' });

    const previous = store.voice.get(userId);
    if (previous) {
      const otherWindow = previous.socketId !== socket.id;
      endSession(previous, otherWindow ? 'Você entrou em uma chamada em outra janela.' : undefined);
    }

    // Com a máscara a sala parece vazia: sem ninguém para ligar, sem servidor de mídia e sem avisar ninguém.
    const hidden = store.masks.get(userId) !== null;
    const peers = hidden ? [] : store.voiceIn(channel.id).map((s) => s.userId);
    store.voice.set(userId, {
      hidden,
      userId,
      channelId: channel.id,
      spaceId: channel.spaceId,
      muted: false,
      deafened: false,
      video: false,
      streaming: false,
      streamTitle: null,
      activity: null,
      watching: [],
      socketId: socket.id,
      streamPreview: null,
      streamPreviewAt: 0,
    });
    if (!hidden) void socket.join(rooms.voice(channel.id));
    broadcastRoster(io, store, channel.spaceId, channel.id);
    ack({
      ok: true,
      data: { peers, iceServers: ice.iceServers(userId), fallbackIceServers: ice.fallbackIceServers(userId), iceTransportPolicy: ice.transportPolicy, sfu: !hidden && Boolean(sfu?.ready()) },
    });
    const session = store.voice.get(userId);
    if (session && !hidden) for (const observer of store.voiceObservers) observer.sessionStarted?.(session);
  });

  socket.on('voice:leave', leave);
  socket.on('disconnect', (reason) => {
    const session = store.voice.get(userId);
    if (session?.socketId !== socket.id) return;
    // A pessoa (ou o servidor) encerrou de propósito: sai na hora.
    if (!DROPPED_REASONS.has(reason) || graceMs <= 0) return endSession(session);
    // A rede caiu: guarda a sessão por um tempo. Quem a chamava segue achando que ela está na sala; os sinais que mandarem
    // ficam esperando (ver `voice:signal`) e chegam quando a pessoa voltar.
    session.pendingSignals = [];
    session.detachTimer = setTimeout(() => {
      if (store.voice.get(userId) === session && session.pendingSignals) endSession(session);
    }, graceMs);
    session.detachTimer.unref();
  });

  socket.on('voice:resume', (req, ack) => {
    if (!isFunction(ack)) return;
    if (!limits.voiceJoin.take(userId)) return ack(TOO_FAST);
    const session = store.voice.get(userId);
    const gone = { ok: false, error: 'A chamada já acabou.' } as const;
    if (!session || session.channelId !== req?.channelId) return ack(gone);
    if (!channelWithPermission(store, userId, session.channelId, 'voice', Permission.CONNECT)) {
      endSession(session);
      return ack(gone);
    }
    // Este socket passa a ser o da sessão. Se o antigo ainda não tinha sido dado como caído, a saída dele já não encerra nada.
    clearTimeout(session.detachTimer);
    const pending = session.pendingSignals ?? [];
    session.detachTimer = undefined;
    session.pendingSignals = undefined;
    session.socketId = socket.id;
    if (!session.hidden) void socket.join(rooms.voice(session.channelId));
    const peers = session.hidden ? [] : store.voiceIn(session.channelId).filter((s) => s.userId !== userId).map((s) => s.userId);
    ack({
      ok: true,
      data: { peers, iceServers: ice.iceServers(userId), fallbackIceServers: ice.fallbackIceServers(userId), iceTransportPolicy: ice.transportPolicy, sfu: !session.hidden && Boolean(sfu?.ready()) },
    });
    for (const { from, signal } of pending) socket.emit('voice:signal', { from, signal });
    broadcastRoster(io, store, session.spaceId, session.channelId);
  });

  socket.on('voice:state', (req) => {
    const session = store.voice.get(userId);
    if (session?.socketId !== socket.id || !stateAllowed()) return;
    session.muted = Boolean(req?.muted);
    session.deafened = Boolean(req?.deafened);
    broadcastRoster(io, store, session.spaceId, session.channelId);
  });

  /** Sessão de voz deste socket (outra janela da mesma conta não conta). */
  const mySession = () => {
    const session = store.voice.get(userId);
    return session?.socketId === socket.id ? session : null;
  };

  socket.on('voice:video', (req, ack) => {
    if (!isFunction(ack)) return;
    if (!stateAllowed()) return ack(TOO_FAST);
    const session = mySession();
    if (!session) return ack({ ok: false, error: 'Entre em um canal de voz para ligar a câmera.' });
    const enabled = Boolean(req?.enabled);
    if (enabled && !channelWithPermission(store, userId, session.channelId, 'voice', Permission.STREAM)) {
      return ack({ ok: false, error: 'Você não tem permissão para usar vídeo neste canal.' });
    }
    if (session.video !== enabled) {
      session.video = enabled;
      broadcastRoster(io, store, session.spaceId, session.channelId);
    }
    ack({ ok: true, data: null });
  });

  // Versões antigas do site mandavam só o `ack`; aceitamos as duas formas.
  socket.on('stream:start', (req, maybeAck) => {
    const legacy = typeof req === 'function';
    const ack = (legacy ? req : maybeAck) as typeof maybeAck;
    if (!isFunction(ack)) return;
    if (!stateAllowed()) return ack(TOO_FAST);
    const session = mySession();
    if (!session) return ack({ ok: false, error: 'Entre em um canal de voz para compartilhar a tela.' });
    const channel = channelWithPermission(store, userId, session.channelId, 'voice', Permission.STREAM);
    if (!channel) return ack({ ok: false, error: 'Você não tem permissão para compartilhar a tela neste canal.' });
    const title = cleanStreamTitle(legacy ? null : req?.title);
    if (!session.streaming || session.streamTitle !== title) {
      session.streaming = true;
      session.streamTitle = title;
      broadcastRoster(io, store, session.spaceId, session.channelId);
    }
    ack({ ok: true, data: null });
  });

  socket.on('stream:stop', () => {
    const session = mySession();
    if (!session?.streaming) return;
    session.streaming = false;
    session.streamTitle = null;
    session.streamPreview = null;
    stopWatchersOf(store, session);
    broadcastRoster(io, store, session.spaceId, session.channelId);
  });

  // A sala do servidor de mídia é a sala de voz: só quem está na chamada entra, e só quem pode
  // transmitir (STREAM) recebe o direito de enviar vídeo.
  socket.on('sfu:token', (ack) => {
    if (!isFunction(ack)) return;
    if (!limits.sfuToken.take(userId)) return ack(TOO_FAST);
    const session = mySession();
    if (!session) return ack({ ok: false, error: 'Entre em um canal de voz primeiro.' });
    if (session.hidden || !sfu?.ready()) return ack({ ok: false, error: 'O servidor de mídia não está disponível.' });
    const canPublish = Boolean(channelWithPermission(store, userId, session.channelId, 'voice', Permission.STREAM));
    ack({ ok: true, data: { url: sfu.url, token: sfu.token({ userId, channelId: session.channelId, canPublish }) } });
  });

  socket.on('stream:preview', (req) => {
    const session = mySession();
    if (!session?.streaming || !isPreviewImage(req?.image)) return;
    const now = Date.now();
    if (now - session.streamPreviewAt < MIN_PREVIEW_INTERVAL_MS) return;
    session.streamPreview = req.image;
    session.streamPreviewAt = now;
  });

  socket.on('stream:preview:get', (req, ack) => {
    if (!isFunction(ack)) return;
    if (!limits.read.take(userId)) return ack(TOO_FAST);
    const streamer = typeof req?.userId === 'string' ? store.voice.get(req.userId) : undefined;
    // Quem pode entrar no canal vê a prévia (a lista da sala já mostra quem está ao vivo), mesmo sem estar na chamada.
    const unseen = !streamer?.streaming || streamer.hidden || store.masks.get(userId) !== null;
    if (unseen || !channelWithPermission(store, userId, streamer.channelId, 'voice', Permission.CONNECT)) {
      return ack({ ok: false, error: 'Essa transmissão não está disponível.' });
    }
    ack({ ok: true, data: { image: streamer.streamPreview } });
  });

  socket.on('stream:watch', (req, ack) => {
    if (!isFunction(ack)) return;
    if (!stateAllowed()) return ack(TOO_FAST);
    const session = mySession();
    const streamer = typeof req?.userId === 'string' ? store.voice.get(req.userId) : undefined;
    if (!session) return ack({ ok: false, error: 'Entre no canal de voz para assistir.' });
    const unseen = session.hidden || streamer?.hidden;
    if (unseen || !streamer?.streaming || streamer.channelId !== session.channelId || streamer.userId === userId) {
      return ack({ ok: false, error: 'Essa transmissão não está disponível.' });
    }
    if (!session.watching.includes(streamer.userId)) {
      if (session.watching.length >= MAX_WATCHED_STREAMS) {
        return ack({ ok: false, error: `Você já está assistindo a ${MAX_WATCHED_STREAMS} transmissões. Feche uma para abrir outra.` });
      }
      session.watching = [...session.watching, streamer.userId];
      broadcastRoster(io, store, session.spaceId, session.channelId);
    }
    ack({ ok: true, data: null });
  });

  // Com `userId`, para de assistir só a essa transmissão; sem ele (versões antigas do site), a todas.
  socket.on('stream:unwatch', (req) => {
    const session = mySession();
    if (!session || session.watching.length === 0) return;
    const only = typeof req?.userId === 'string' ? req.userId : null;
    const left = only ? session.watching.filter((id) => id !== only) : [];
    if (left.length === session.watching.length) return;
    session.watching = left;
    broadcastRoster(io, store, session.spaceId, session.channelId);
  });

  // Desenho por cima de uma transmissão: o servidor só repassa a quem está com ela aberta, sem guardar nada. O que passa do
  // ritmo é descartado em silêncio (o traço fica com um trecho reto).
  socket.on('stream:draw', (req) => {
    if (!limits.draw.take(userId)) return;
    const session = mySession();
    const streamer = typeof req?.userId === 'string' ? store.voice.get(req.userId) : undefined;
    if (!session || session.hidden || !streamer?.streaming || streamer.hidden || streamer.channelId !== session.channelId) return;
    if (streamer !== session && !session.watching.includes(streamer.userId)) return;
    const chunk = cleanDrawChunk(req);
    if (!chunk) return;
    for (const other of store.voiceIn(session.channelId)) {
      if (other === session || (other !== streamer && !other.watching.includes(streamer.userId))) continue;
      io.to(other.socketId).emit('stream:drawing', { userId: streamer.userId, from: userId, ...chunk });
    }
  });

  // Qualquer pessoa da chamada pode fechar o microfone de outra (esquecido aberto) ou tirá-la da chamada. Não é castigo: quem
  // foi mutado abre o microfone quando quiser, e quem foi tirado pode entrar de novo. O aviso sempre diz quem fez.
  /** A pessoa da minha chamada em quem posso mexer e o meu nome para o aviso, ou o motivo da recusa. */
  const someoneElse = (targetId: unknown): { target: VoiceSession; myName: string } | { ok: false; error: string } => {
    if (!limits.voiceModerate.take(userId)) return TOO_FAST;
    const me = mySession();
    const target = typeof targetId === 'string' ? store.voice.get(targetId) : undefined;
    // Quem está com a máscara não vê ninguém e ninguém o vê: a resposta é a mesma de quem não está na sala.
    if (!me || me.hidden || !target || target.hidden || target.userId === userId || target.channelId !== me.channelId) {
      return { ok: false, error: 'Essa pessoa não está na sua chamada.' };
    }
    if (store.users.get(target.userId)?.isBot) return { ok: false, error: 'O robô é controlado pelo painel de música.' };
    return { target, myName: store.member(me.spaceId, userId)?.nickname ?? store.users.get(userId)?.displayName ?? 'Alguém' };
  };

  socket.on('voice:mute-other', (req, ack) => {
    if (!isFunction(ack)) return;
    const found = someoneElse(req?.userId);
    if ('error' in found) return ack(found);
    // O áudio vai direto entre os navegadores: quem fecha o microfone é o aparelho da pessoa, que depois avisa a sala.
    if (!found.target.muted) io.to(found.target.socketId).emit('voice:force-mute', { reason: `${found.myName} fechou o seu microfone.` });
    ack({ ok: true, data: null });
  });

  socket.on('voice:remove-other', (req, ack) => {
    if (!isFunction(ack)) return;
    const found = someoneElse(req?.userId);
    if ('error' in found) return ack(found);
    endSession(found.target, `${found.myName} tirou você da chamada.`);
    ack({ ok: true, data: null });
  });

  // Repasse de sinalização: apenas entre participantes da mesma sala.
  socket.on('voice:signal', (req) => {
    if (!limits.voiceSignal.take(userId)) return;
    const me = store.voice.get(userId);
    const target = typeof req?.to === 'string' ? store.voice.get(req.to) : undefined;
    if (!me || me.socketId !== socket.id || !target || target.channelId !== me.channelId || me.hidden || target.hidden) return;
    if (!isSignal(req.signal)) return;
    // Quem vive no servidor (o bot de música) recebe a sinalização direto, sem passar por um socket.
    for (const observer of store.voiceObservers) {
      if (observer.signal?.(userId, target.userId, req.signal)) return;
    }
    // Quem está com a conexão fora do ar recebe o que for mandado quando voltar (ver `voice:resume`).
    if (target.pendingSignals) {
      if (target.pendingSignals.length < MAX_PENDING_SIGNALS) target.pendingSignals.push({ from: userId, signal: req.signal });
      return;
    }
    io.to(target.socketId).emit('voice:signal', { from: userId, signal: req.signal });
  });
}
