// A ligação com o servidor: abre o socket e a voz da sessão, transforma cada evento do servidor numa ação do reducer
// (ou numa notificação do sistema) e devolve a função que desfaz tudo.

import { drawingsOn } from '../../lib/stream-drawings';
import type { Message, MentionCount } from '@shared/models';
import { toastFor } from '@shared/notify';
import { ROULETTE_SPIN_MS } from '@shared/polls';
import { INVALID_SESSION } from '@shared/protocol';
import type { MutableRefObject } from 'react';
import { alreadyReloadedFor, hasUnsentText, liveBundle, markReloadedFor, runningBundle } from '../../lib/appVersion';
import { forgetCall, recallCall, rememberCall } from '../../lib/callMemory';
import { desktop } from '../../lib/desktop';
import { isWindowActive } from '../../lib/focus';
import { showToast } from '../../lib/notifications';
import { createSocket } from '../../lib/socket';
import { recordBack, recordDrop } from '../../lib/dropLog';
import { startUsageRecording } from '../../lib/usageLog';
import type { NotificationPrefs } from '../../lib/settings';
import { VoiceManager } from '../../lib/voice';
import { displayNameOf } from '../selectors';
import type { ActionContext } from './context';
import type { LiveStores } from './live';
import { IDLE_VOICE, type ResumableCall } from './state';
import type { RealtimeActions } from './types';

const TYPING_TTL_MS = 6_000;
/** Depois de quanto tempo sem conexão (ou sem a página aberta) a chamada não volta mais sozinha. */
const RESUME_CALL_MS = 300_000;
/** Quanto a chamada é mantida durante uma queda de rede; menos que o prazo do servidor (`VOICE_GRACE_MS`). */
const HOLD_CALL_MS = 15_000;
/** De quanto em quanto tempo a aba confere se o site ganhou versão nova. */
const UPDATE_CHECK_MS = 60_000;
/** Com texto escrito e não enviado, a atualização espera até esse tempo para não perdê-lo. */
const DRAFT_WAIT_MS = 180_000;

export interface SocketOptions {
  token: string;
  ctx: ActionContext;
  actions: RealtimeActions;
  /** As preferências de notificação valem na hora, sem refazer a conexão com o servidor. */
  notificationPrefsRef: MutableRefObject<NotificationPrefs>;
  /** Na primeira conexão abre o primeiro espaço; nas reconexões, reabre o atual. */
  firstSessionRef: MutableRefObject<boolean>;
  /** Quem fala e a qualidade da conexão, fora do estado global (ver live.ts). */
  live: LiveStores;
  /** O servidor recusou a sessão guardada: é preciso entrar de novo. */
  onSessionInvalidRef: MutableRefObject<() => void>;
}

export function connectSocket({ token, ctx, actions, live, notificationPrefsRef, firstSessionRef, onSessionInvalidRef }: SocketOptions): () => void {
  const { dispatch, stateRef, socketRef, voiceRef } = ctx;
  const socket = createSocket(token);

  /** Notificação do sistema para uma mensagem que merece uma, com a janela fora de vista. */
  const notifyMessage = (message: Message) => {
    const s = stateRef.current;
    const prefs = notificationPrefsRef.current;
    if (!prefs.enabled || !s.me || s.me.status === 'dnd' || isWindowActive() || prefs.mutedChannels.includes(message.channelId)) return;
    const direct = s.directs[message.channelId];
    const channel = direct ? null : s.snapshot?.channels.find((c) => c.id === message.channelId);
    if (!direct && !channel) return;
    const toast = toastFor({
      me: s.me.id,
      message,
      nameOf: (id) => (s.users[id] ? displayNameOf(s.snapshot, s.users, id) : null),
      channelName: channel?.name ?? null,
      authorIsBot: s.users[message.authorId]?.isBot === true,
      preview: prefs.preview,
    });
    if (!toast) return;
    showToast(toast, () => {
      if (direct) actions.selectDirect(message.channelId);
      else void actions.jumpToMessage(message);
    });
  };

  /** Menção num espaço que não está aberto: as mensagens de lá não chegam, só o contador, então o aviso é genérico. */
  const notifyMentionElsewhere = (mention: MentionCount) => {
    const s = stateRef.current;
    const prefs = notificationPrefsRef.current;
    if (!prefs.enabled || !s.me || s.me.status === 'dnd' || isWindowActive() || prefs.mutedChannels.includes(mention.channelId)) return;
    if (mention.spaceId === s.activeSpaceId || mention.count <= (s.mentions[mention.channelId]?.count ?? 0)) return;
    const space = s.spaces.find((sp) => sp.id === mention.spaceId);
    showToast({ title: space?.name ?? 'Coreto', body: 'Você foi mencionado', tag: mention.channelId }, () => {
      actions.selectSpace(mention.spaceId);
    });
  };

  const voice = new VoiceManager(socket, {
    onSpeaking: (speaking) => live.speaking.set(speaking),
    onQuality: (quality) => live.quality.set(quality),
    onRemoteScreen: (userId, stream) => dispatch({ type: 'screen:remote', userId, stream }),
    onRemoteCamera: (userId, stream) => dispatch({ type: 'camera:remote', userId, stream }),
    onScreenEnded: () => actions.stopScreenShare(),
    isBot: (userId) => stateRef.current.users[userId]?.isBot === true,
  });
  socketRef.current = socket;
  voiceRef.current = voice;
  firstSessionRef.current = true;
  /** A chamada que caiu junto com a conexão, para voltar a ela quando a conexão voltar. */
  // Também vale para a chamada em que a pessoa estava quando recarregou a página (F5, Ctrl+F5 ou atualização automática).
  let resumable: (ResumableCall & { droppedAt: number }) | null = recallCall(RESUME_CALL_MS);
  /** A chamada mantida durante uma queda de rede, à espera de a conexão voltar (ver `VoiceManager.hold`). */
  let heldCall: (ResumableCall & { droppedAt: number }) | null = null;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;

  // A aba confere se o servidor já entrega uma versão nova do site e, se sim, recarrega sozinha. A chamada em que a pessoa
  // estava volta sozinha em seguida (ver `saveCallForReload`).
  let updateSeenAt = 0;
  let reloading = false;
  const runUpdateCheck = async (): Promise<boolean> => {
    if (reloading) return true;
    const running = runningBundle();
    if (!running) return false;
    const live = await liveBundle();
    if (!live || live === running) {
      updateSeenAt = 0;
      return false;
    }
    if (alreadyReloadedFor(live)) return false;
    updateSeenAt ||= Date.now();
    if (hasUnsentText() && Date.now() - updateSeenAt < DRAFT_WAIT_MS) return false;
    markReloadedFor(live);
    reloading = true;
    window.location.reload();
    return true;
  };
  /** Uma conferência de cada vez. Responde se a página vai recarregar. */
  let lastCheck: Promise<boolean> = Promise.resolve(false);
  const checkForUpdate = () => (lastCheck = lastCheck.then(runUpdateCheck, runUpdateCheck));
  /** Conta as vezes que a conexão abriu, para o que ficou esperando saber se já é de uma conexão passada. */
  let sessions = 0;
  const updateTimer = setInterval(() => void checkForUpdate(), UPDATE_CHECK_MS);
  // No app de desktop: o consumo do computador, com a situação da chamada, para o Diagnóstico.
  const stopUsage = startUsageRecording(() => {
    const { myVoice, voice: rooms, screens, cameras } = stateRef.current;
    if (!myVoice.channelId) return null;
    return {
      people: rooms[myVoice.channelId]?.length ?? 1,
      streaming: myVoice.streaming,
      watching: Object.keys(screens).length,
      cameras: Object.keys(cameras).length + (myVoice.video ? 1 : 0),
    };
  });
  const onVisible = () => {
    if (document.visibilityState === 'visible') void checkForUpdate();
  };
  document.addEventListener('visibilitychange', onVisible);

  /** Ao sair da página (recarregar, atualizar), guarda a chamada para voltar a ela quando a página abrir de novo. */
  const saveCallForReload = (event?: PageTransitionEvent) => {
    const { myVoice } = stateRef.current;
    // Fechar a aba não é uma queda de rede: avisa que saiu, para os outros não verem a pessoa "ainda na sala" até o servidor
    // desistir de esperar por ela (ver `VOICE_GRACE_MS`). Com a página guardada para voltar (`persisted`), a chamada segue.
    if (myVoice.channelId && !event?.persisted && socket.connected) socket.emit('voice:leave');
    if (myVoice.channelId && myVoice.spaceId) {
      rememberCall({
        channelId: myVoice.channelId,
        spaceId: myVoice.spaceId,
        muted: myVoice.muted,
        deafened: myVoice.deafened,
        streaming: myVoice.streaming,
      });
    } else if (resumable) rememberCall(resumable, resumable.droppedAt);
    else forgetCall();
  };
  window.addEventListener('pagehide', saveCallForReload);

  socket.on('unread:bump', ({ channelId, spaceId }) => dispatch({ type: 'unread:bump', channelId, spaceId }));
  socket.on('session:ready', ({ user, accountName, spaces, directs, directUsers, mentions, unread, superAdmin, masks }) => {
    dispatch({ type: 'session', user, accountName, spaces, directs, directUsers, mentions, unread, superAdmin, masks });
    recordBack();
    // Na primeira conexão abre o primeiro espaço; nas reconexões, reabre o atual.
    // Ao recarregar no meio de uma chamada, abre o espaço dela.
    const callSpace = resumable && spaces.some((s) => s.id === resumable?.spaceId) ? resumable.spaceId : null;
    const firstSession = firstSessionRef.current;
    const target = firstSession ? (callSpace ?? spaces[0]?.id ?? null) : stateRef.current.activeSpaceId;
    firstSessionRef.current = false;
    const session = ++sessions;
    const stale = () => session !== sessions || !socket.connected;
    // Se a chamada foi mantida durante a queda, a tela dela (e a transmissão aberta) continua como estava.
    if (heldCall) actions.reopenSpace(target);
    else actions.selectSpace(target);

    // Reconectou depois de cair no meio de uma chamada, ou recarregou a página nela (o servidor reiniciou numa atualização,
    // a pessoa apertou Ctrl+F5): volta para a chamada.
    const rejoin = (call: ResumableCall & { droppedAt: number }) =>
      void actions.rejoinVoice(call).then(async (joined) => {
        // Quem transmitia no app de desktop volta ao ar sozinho, com a mesma tela ou janela de antes. (Um pouco de espera para o
        // estado da chamada chegar à tela; no navegador isso não existe e fica o botão "Retomar transmissão".)
        if (!joined || !call.streaming || !desktop?.resumeCapture) return;
        await new Promise((resolve) => setTimeout(resolve, 400));
        await desktop.resumeCapture().catch(() => false);
      });

    // A chamada foi mantida durante a queda: pede de volta a que o servidor guardou. Se ela já acabou lá (o servidor
    // reiniciou, o prazo passou), recomeça pelo caminho de sempre. Quem saiu da chamada no meio da queda não volta a ela.
    const held = heldCall;
    if (held) {
      clearTimeout(holdTimer);
      heldCall = null;
      const channelId = stateRef.current.myVoice.channelId;
      void (channelId ? voice.resume(channelId) : Promise.resolve(true)).then(async (resumed) => {
        // O servidor reiniciou, talvez por uma atualização: se a página vai recarregar, é ela que volta para a chamada, já na
        // versão nova. Entrar agora seria cair duas vezes.
        const updating = await checkForUpdate();
        if (resumed || updating || stale()) return;
        // Saiu da chamada (ou foi para outra) enquanto a conferência corria: não volta a ela.
        if (stateRef.current.myVoice.channelId !== held.channelId) return;
        voice.teardown();
        dispatch({ type: 'voice:self', patch: IDLE_VOICE });
        // Espera a tela registrar que saiu da chamada: entrar de novo antes disso seria tomado como "já está nela".
        await new Promise((resolve) => setTimeout(resolve, 100));
        rejoin(held);
      });
      forgetCall();
      return;
    }

    const backToCall = () => {
      const call = resumable;
      resumable = null;
      forgetCall();
      const { myVoice } = stateRef.current;
      if (call && Date.now() - call.droppedAt <= RESUME_CALL_MS && !myVoice.channelId && !myVoice.connecting) rejoin(call);
    };
    // A página que acabou de abrir já veio na versão atual. Numa reconexão, confere a versão antes de voltar para a chamada; até
    // lá ela fica em `resumable`, que o recarregamento leva junto (ver `saveCallForReload`).
    const check = checkForUpdate();
    if (firstSession) backToCall();
    else
      void check.then((updating) => {
        if (!updating && !stale()) backToCall();
      });
  });
  socket.on('account:masks', ({ masks }) => dispatch({ type: 'account:masks', masks }));
  // O que está na tela precisa ser buscado de novo; a chamada em andamento volta sozinha depois (ver `saveCallForReload`).
  socket.on('session:reload', () => window.location.reload());
  // A sessão acabou em outro lugar (trocaram o PIN, ou saíram da conta em outra aba): volta para a tela de entrar.
  socket.on('session:ended', () => {
    forgetCall();
    onSessionInvalidRef.current();
  });
  socket.on('account:deleted', ({ userId }) => dispatch({ type: 'account:deleted', userId }));
  socket.on('space:created', (space) => dispatch({ type: 'space:created', space }));
  socket.on('space:updated', (space) => dispatch({ type: 'space:updated', space }));
  socket.on('space:deleted', ({ spaceId }) => {
    const before = stateRef.current;
    dispatch({ type: 'space:deleted', spaceId });
    // Quem estava no espaço excluído vai para o primeiro que sobrou (ou para as mensagens diretas).
    if (before.activeSpaceId === spaceId) {
      actions.selectSpace(before.spaces.find((s) => s.id !== spaceId)?.id ?? null);
    }
  });
  socket.on('channel:created', (payload) => dispatch({ type: 'channel:created', payload }));
  socket.on('channel:updated', (channel) => dispatch({ type: 'channel:updated', channel }));
  socket.on('channel:deleted', ({ spaceId, channelId }) => {
    const before = stateRef.current;
    dispatch({ type: 'channel:deleted', spaceId, channelId });
    // Quem estava lendo o canal excluído vai para o primeiro canal de texto que sobrou.
    if (before.activeSpaceId === spaceId && before.activeChannelBySpace[spaceId] === channelId) {
      const next = before.snapshot?.channels.find((c) => c.kind === 'text' && c.id !== channelId);
      if (next) actions.selectChannel(next.id);
    }
  });
  socket.on('dm:upsert', (payload) => dispatch({ type: 'dm:upsert', payload }));
  socket.on('message:new', (message) => {
    dispatch({ type: 'message:new', message });
    notifyMessage(message);
  });
  socket.on('message:updated', (message) => dispatch({ type: 'message:updated', message }));
  socket.on('sounds:updated', ({ spaceId, clips }) => dispatch({ type: 'sounds:set', spaceId, clips }));
  socket.on('message:pinned', ({ channelId, messageId, pinnedAt, pinnedById }) =>
    dispatch({ type: 'message:pinned', channelId, messageId, pinnedAt, pinnedById }),
  );
  socket.on('poll:updated', ({ channelId, messageId, poll }) => dispatch({ type: 'poll:updated', channelId, messageId, poll }));
  socket.on('roulette:spun', ({ channelId, messageId, roulette }) => {
    dispatch({ type: 'roulette:spun', channelId, messageId, roulette });
    // Depois que a roda para, a mensagem volta a ser um cartão comum (sem animar de novo se sair e voltar da tela).
    setTimeout(() => dispatch({ type: 'roulette:settled', messageId }), ROULETTE_SPIN_MS + 1500);
  });
  socket.on('message:reactions', ({ channelId, messageId, reactions }) =>
    dispatch({ type: 'message:reactions', channelId, messageId, reactions }),
  );
  socket.on('message:deleted', ({ channelId, messageId }) => dispatch({ type: 'message:deleted', channelId, messageId }));
  socket.on('typing', ({ channelId, userId }) =>
    dispatch({ type: 'typing', channelId, userId, until: Date.now() + TYPING_TTL_MS }),
  );
  socket.on('mentions:update', (mention) => {
    notifyMentionElsewhere(mention);
    dispatch({ type: 'mentions:update', mention });
  });
  socket.on('presence:update', ({ userId, status }) => dispatch({ type: 'presence', userId, status }));
  socket.on('user:updated', ({ userId, avatarId }) => dispatch({ type: 'user:avatar', userId, avatarId }));
  socket.on('user:renamed', ({ userId, displayName }) => dispatch({ type: 'user:renamed', userId, displayName }));
  socket.on('user:noted', ({ userId, note }) => dispatch({ type: 'user:noted', userId, note }));
  socket.on('member:joined', ({ member, user }) => dispatch({ type: 'member:joined', member, user }));
  socket.on('member:updated', ({ member }) => dispatch({ type: 'member:updated', member }));
  socket.on('voice:update', ({ channelId, participants }) => dispatch({ type: 'voice:update', channelId, participants }));
  socket.on('stream:drawing', ({ userId, from, stroke, points }) => drawingsOn(userId).add(from, { stroke, points }, Date.now()));
  socket.on('music:state', (musicState) => dispatch({ type: 'music:state', state: musicState }));
  // Alguém da chamada pediu para fechar o seu microfone: fecha aqui e conta à sala. Abrir de novo é só clicar.
  socket.on('voice:force-mute', ({ reason }) => {
    const { myVoice } = stateRef.current;
    if (!myVoice.channelId || myVoice.muted) return;
    voice.setMuted(true);
    dispatch({ type: 'voice:self', patch: { muted: true, error: reason } });
    socket.emit('voice:state', { muted: true, deafened: myVoice.deafened });
  });
  socket.on('voice:ended', ({ reason }) => {
    voice.teardown();
    dispatch({ type: 'voice:self', patch: { ...IDLE_VOICE, error: reason } });
  });
  socket.on('disconnect', (reason) => {
    // Queda de conexão (servidor reiniciando, rede): guarda a chamada para voltar a ela. Sair do app ou ser desconectado pelo
    // servidor de propósito (conta excluída, sessão inválida) não retoma nada.
    const { myVoice } = stateRef.current;
    const dropped = reason !== 'io client disconnect' && reason !== 'io server disconnect';
    if (dropped) recordDrop(reason, Boolean(myVoice.channelId));
    // Caiu de novo antes de voltar para a chamada: a que esperava continua esperando.
    const waiting = dropped ? resumable : null;
    resumable =
      dropped && myVoice.channelId && myVoice.spaceId
        ? { channelId: myVoice.channelId, spaceId: myVoice.spaceId, muted: myVoice.muted, deafened: myVoice.deafened, streaming: myVoice.streaming, droppedAt: Date.now() }
        : waiting;
    dispatch({ type: 'connection', connection: 'disconnected' });
    // Queda de rede no meio da chamada: o servidor guarda a sessão por uns segundos (ver `VOICE_GRACE_MS`), e as conexões
    // diretas não dependem dele. Mantém a chamada à espera da volta, sem cortar o áudio nem a transmissão.
    if (dropped && resumable && voice.hold()) {
      heldCall = resumable;
      resumable = null;
      clearTimeout(holdTimer);
      holdTimer = setTimeout(() => {
        // Não voltou a tempo: o servidor já deu a chamada por encerrada. Encerra aqui e tenta entrar de novo ao reconectar.
        resumable = heldCall;
        heldCall = null;
        voice.teardown();
        dispatch({ type: 'voice:self', patch: IDLE_VOICE });
      }, HOLD_CALL_MS);
      return;
    }
    // O servidor encerra a sessão de voz quando o socket cai de propósito.
    voice.teardown();
    dispatch({ type: 'voice:self', patch: IDLE_VOICE });
  });
  socket.on('connect_error', (err: Error & { data?: { code?: string } }) => {
    if (err.data?.code === INVALID_SESSION) {
      onSessionInvalidRef.current();
      return;
    }
    dispatch({ type: 'connection', connection: 'disconnected', error: err.message });
  });

  dispatch({ type: 'connection', connection: 'connecting' });
  socket.connect();

  return () => {
    clearInterval(updateTimer);
    clearTimeout(holdTimer);
    stopUsage();
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('pagehide', saveCallForReload);
    voice.leave();
    socket.removeAllListeners();
    socket.disconnect();
    socketRef.current = null;
    voiceRef.current = null;
  };
}
