// Chamada de voz: entrar e sair, mutar, transmissões de tela, câmera, música e quadro de som.

import { MuteHold } from '@shared/keybinds';
import { hasPermission, Permission } from '@shared/permissions';
import type { Id, SpaceSnapshot } from '@shared/models';
import type { Ack } from '@shared/protocol';
import { checkSoundFile, fetchSound, readSoundboardVolume, uploadSound } from '../../../lib/soundboard';
import { drawingsOn } from '../../../lib/stream-drawings';
import { describeCameraError, describeMediaError, describeScreenError } from '../../../lib/voice';
import { ask, settle, type ActionContext } from '../context';
import { IDLE_VOICE } from '../state';
import type { RealtimeActions } from '../types';

/** O som de entrada toca no máximo isto, e não de novo antes deste intervalo (quem fica entrando e saindo não vira barulho). */
const ENTRANCE_MAX_SECONDS = 6;
const ENTRANCE_COOLDOWN_MS = 60_000;
/** Quanto esperar as conexões com a sala abrirem antes de tocar. */
const ENTRANCE_WAIT_MS = 4_000;

export function createVoiceActions(ctx: ActionContext) {
  const { dispatch, stateRef, socketRef, voiceRef, identityRef, settingsRef } = ctx;

  const emitVoiceState = (muted: boolean, deafened: boolean) => socketRef.current?.emit('voice:state', { muted, deafened });

  const hold = new MuteHold();

  let lastEntranceAt = 0;
  /** Toca, para a sala toda, o som que a pessoa escolheu para quando entra numa chamada deste espaço. */
  const playEntrance = async (spaceId: Id) => {
    const voice = voiceRef.current;
    const { entranceSounds, soundVolumes } = settingsRef.current;
    const clipId = entranceSounds[spaceId];
    if (!voice || !clipId || Date.now() - lastEntranceAt < ENTRANCE_COOLDOWN_MS) return;
    lastEntranceAt = Date.now();
    try {
      // Baixa enquanto as conexões abrem; quem ainda não se conectou não ouviria.
      const [bytes, ready] = await Promise.all([fetchSound(clipId), voice.peersReady(ENTRANCE_WAIT_MS)]);
      if (ready) await voice.playSound(clipId, async () => bytes, readSoundboardVolume() * (soundVolumes[clipId] ?? 1), ENTRANCE_MAX_SECONDS);
    } catch {
      // O som saiu do quadro ou a rede falhou: entra sem som.
    }
  };

  /** Entra num canal de voz do espaço aberto; resolve `true` se ficou conectado a ele. */
  const joinVoice = async (
    channelId: Id,
    { from, muted = false, deafened = false, returning = false }: { from?: SpaceSnapshot; muted?: boolean; deafened?: boolean; returning?: boolean } = {},
  ): Promise<boolean> => {
    const { myVoice, me } = stateRef.current;
    const snapshot = from ?? stateRef.current.snapshot;
    const voice = voiceRef.current;
    if (myVoice.channelId === channelId) return true;
    if (!voice || !snapshot || !me || myVoice.connecting) return false;
    const channel = snapshot.channels.find((c) => c.id === channelId);
    const permissions = snapshot.permissions[channelId] ?? 0;
    if (channel?.kind !== 'voice' || !hasPermission(permissions, Permission.CONNECT)) return false;
    const canSpeak = hasPermission(permissions, Permission.SPEAK);
    // Ao retomar uma chamada, o microfone já abre fechado se a pessoa estava mutada (ou ensurdecida).
    const startMuted = !canSpeak || muted || deafened;

    // Trocar de sala encerra a anterior (e a transmissão dela).
    if (myVoice.channelId) dispatch({ type: 'voice:self', patch: IDLE_VOICE });
    dispatch({ type: 'voice:self', patch: { connecting: true, error: null } });
    try {
      await voice.join(channelId, startMuted, me.id);
      dispatch({
        type: 'voice:self',
        patch: {
          channelId,
          spaceId: snapshot.space.id,
          channelName: channel.name,
          spaceName: snapshot.space.name,
          connecting: false,
          muted: startMuted,
          deafened,
          canSpeak,
          canStream: hasPermission(permissions, Permission.STREAM),
        },
      });
      voice.setDeafened(deafened);
      if (startMuted) emitVoiceState(true, deafened);
      if (canSpeak && !returning) void playEntrance(snapshot.space.id);
      return true;
    } catch (err) {
      dispatch({ type: 'voice:self', patch: { ...IDLE_VOICE, error: describeMediaError(err) } });
      return false;
    }
  };

  /** Abre a transmissão de alguém; resolve com o erro ou `null`. */
  const watchStream = async (userId: Id): Promise<string | null> => {
    const socket = socketRef.current;
    const { me, voice } = stateRef.current;
    if (!socket || !me) return 'Sem conexão com o servidor.';
    if (userId === me.id) {
      dispatch({ type: 'stage:open', userId });
      return null;
    }
    const channelId = Object.keys(voice).find((id) => voice[id].some((p) => p.userId === userId && p.streaming));
    if (!channelId) return 'Essa transmissão já terminou.';
    // Como no Discord: assistir entra na chamada de quem transmite.
    if (stateRef.current.myVoice.channelId !== channelId && !(await joinVoice(channelId))) {
      return stateRef.current.myVoice.error ?? 'Não foi possível entrar no canal de voz.';
    }
    // O palco abre antes do pedido: a lista da sala com você assistindo chega antes da resposta,
    // e sem o palco aberto o efeito que cancela transmissões "esquecidas" pararia esta.
    dispatch({ type: 'stage:open', userId });
    const res = await settle(socket.timeout(10_000).emitWithAck('stream:watch', { userId }));
    if (!res.ok) {
      dispatch({ type: 'stage:close', userId });
      return res.error;
    }
    return null;
  };

  /** Entra na chamada de um espaço que pode não ser o aberto, como estava (mudo/ensurdecido). */
  const enterCall = async (channelId: Id, spaceId: Id, muted: boolean, deafened: boolean): Promise<boolean> => {
    const socket = socketRef.current;
    if (!socket) return false;
    const viewing = stateRef.current.snapshot;
    if (viewing?.space.id === spaceId) return joinVoice(channelId, { from: viewing, muted, deafened, returning: true });

    // A chamada é de outro espaço que o aberto: pega o retrato dele só para entrar e depois devolve o espaço que estava aberto
    // (abrir um espaço no servidor troca as salas que o socket escuta).
    const res = await settle<Ack<SpaceSnapshot>>(socket.timeout(15_000).emitWithAck('space:join', spaceId));
    if (!res.ok) return false;
    const joined = await joinVoice(channelId, { from: res.data, muted, deafened, returning: true });
    const active = stateRef.current.activeSpaceId;
    if (active) await settle(socket.timeout(15_000).emitWithAck('space:join', active));
    return joined;
  };

  /** Mexe em outra pessoa da chamada; a recusa do servidor vira aviso acima da chamada. */
  const onSomeoneElse = (event: 'voice:mute-other' | 'voice:remove-other', userId: Id) =>
    void ask(ctx, (s) => s.timeout(10_000).emitWithAck(event, { userId })).then((error) => {
      if (error) dispatch({ type: 'voice:self', patch: { error } });
    });

  return {
    joinVoice(channelId) {
      void joinVoice(channelId);
    },

    async rejoinVoice({ channelId, spaceId, muted, deafened, streaming }) {
      const joined = await enterCall(channelId, spaceId, muted, deafened);
      // A tela não volta sozinha (o navegador exige um clique para escolher o que compartilhar): fica um botão para retomar.
      if (joined && streaming) dispatch({ type: 'voice:self', patch: { resumeScreen: true } });
      return joined;
    },

    leaveVoice() {
      voiceRef.current?.leave();
      dispatch({ type: 'voice:self', patch: IDLE_VOICE });
    },

    hasLightStream(userId) {
      return voiceRef.current?.hasLightStream(userId) ?? false;
    },

    screenStats(userId) {
      return voiceRef.current?.screenStats(userId) ?? Promise.resolve(null);
    },

    async streamPreview(userId) {
      const pending = socketRef.current?.timeout(10_000).emitWithAck('stream:preview:get', { userId });
      const res = pending && (await settle(pending));
      return res?.ok ? res.data.image : null;
    },

    async startScreenShare(options) {
      const voice = voiceRef.current;
      const socket = socketRef.current;
      if (!voice || !socket || !stateRef.current.myVoice.channelId) {
        return 'Entre em um canal de voz para compartilhar a tela.';
      }
      let stream: MediaStream;
      let audioFailed: boolean;
      let title: string;
      try {
        ({ stream, audioFailed, title } = await voice.startScreen(options));
      } catch (err) {
        return describeScreenError(err);
      }
      const res = await settle(socket.timeout(10_000).emitWithAck('stream:start', { title }));
      if (!res.ok) {
        voice.stopScreen();
        return res.error;
      }
      dispatch({ type: 'screen:mine', stream });
      dispatch({ type: 'voice:self', patch: { resumeScreen: false } });
      if (audioFailed) {
        dispatch({ type: 'voice:self', patch: { error: 'O sistema não liberou o som: a tela está indo sem áudio.' } });
      }
      if (stateRef.current.me) dispatch({ type: 'stage:open', userId: stateRef.current.me.id });
      return null;
    },

    async musicPlay(input, next = false) {
      // O bot pode demorar a achar a música; o prazo é largo.
      const pending = socketRef.current?.timeout(60_000).emitWithAck('music:play', { input, next });
      const res = pending && (await settle(pending));
      if (!res) return { error: 'Sem conexão com o servidor.' };
      return res.ok ? { message: res.data.message } : { error: res.error };
    },

    async musicControl(request) {
      const pending = socketRef.current?.timeout(10_000).emitWithAck('music:control', request);
      const res = pending && (await settle(pending));
      return !res ? 'Sem conexão com o servidor.' : res.ok ? null : res.error;
    },

    async switchScreenShare() {
      const voice = voiceRef.current;
      const socket = socketRef.current;
      if (!voice || !socket) return;
      try {
        const { stream, audioFailed, title } = await voice.switchScreen();
        // O nome novo vai para a lista da sala; o servidor só atualiza o título, quem assiste não percebe.
        await settle(socket.timeout(10_000).emitWithAck('stream:start', { title }));
        dispatch({ type: 'screen:mine', stream });
        if (audioFailed) {
          dispatch({ type: 'voice:self', patch: { error: 'O sistema não liberou o som: a tela está indo sem áudio.' } });
        }
      } catch (err) {
        // Cancelar o seletor não é erro: a transmissão segue como estava.
        const message = describeScreenError(err);
        if (message) dispatch({ type: 'voice:self', patch: { error: message } });
      }
    },

    stopScreenShare() {
      voiceRef.current?.stopScreen();
      socketRef.current?.emit('stream:stop');
      dispatch({ type: 'screen:mine', stream: null });
    },

    watchStream(userId) {
      void watchStream(userId).then((error) => {
        if (error) dispatch({ type: 'voice:self', patch: { error } });
      });
    },

    drawOnStream(streamerId, chunk) {
      const me = stateRef.current.me?.id;
      if (!me) return;
      drawingsOn(streamerId).add(me, chunk, Date.now());
      socketRef.current?.emit('stream:draw', { userId: streamerId, ...chunk });
    },

    closeStage(userId) {
      dispatch({ type: 'stage:close', userId: userId ?? null });
    },

    focusStage(userId) {
      dispatch({ type: 'stage:focus', userId });
    },

    setStageLayout(layout) {
      dispatch({ type: 'stage:layout', layout });
    },

    toggleCamera() {
      void (async () => {
        const voice = voiceRef.current;
        const socket = socketRef.current;
        const { myVoice } = stateRef.current;
        if (!voice || !socket || !myVoice.channelId) return;
        if (myVoice.video) {
          voice.stopCamera();
          dispatch({ type: 'camera:mine', stream: null });
          socket.emit('voice:video', { enabled: false }, () => {});
          return;
        }
        let stream: MediaStream;
        try {
          stream = await voice.startCamera();
        } catch (err) {
          dispatch({ type: 'voice:self', patch: { error: describeCameraError(err) } });
          return;
        }
        const res = await settle(socket.timeout(10_000).emitWithAck('voice:video', { enabled: true }));
        if (!res.ok) {
          voice.stopCamera();
          dispatch({ type: 'voice:self', patch: { error: res.error } });
          return;
        }
        dispatch({ type: 'camera:mine', stream });
      })();
    },

    openCall(channelId) {
      void (async () => {
        if (await joinVoice(channelId)) {
          dispatch({ type: 'stage:close', userId: null });
          dispatch({ type: 'callView', open: true });
        }
      })();
    },

    closeCall() {
      dispatch({ type: 'callView', open: false });
    },

    holdMute(held) {
      const { myVoice } = stateRef.current;
      const voice = voiceRef.current;
      if (!voice) return;
      // Pelo estado do microfone, não o da tela: soltar e apertar de novo pode ser mais rápido que o desenho.
      if (!(held ? hold.press({ ...myVoice, muted: voice.muted }) : hold.release(myVoice))) return;
      voice.setMuted(held);
      dispatch({ type: 'voice:self', patch: { muted: held } });
      emitVoiceState(held, myVoice.deafened);
    },

    pushToTalk(held) {
      voiceRef.current?.setTalking(held);
    },

    toggleMute() {
      const { myVoice } = stateRef.current;
      hold.cancel();
      if (!myVoice.channelId || !myVoice.canSpeak) return;
      const muted = !myVoice.muted;
      const deafened = muted ? myVoice.deafened : false; // abrir o microfone também reativa o som
      voiceRef.current?.setMuted(muted);
      voiceRef.current?.setDeafened(deafened);
      dispatch({ type: 'voice:self', patch: { muted, deafened } });
      emitVoiceState(muted, deafened);
    },

    toggleDeafen() {
      const { myVoice } = stateRef.current;
      hold.cancel();
      if (!myVoice.channelId) return;
      const deafened = !myVoice.deafened;
      const muted = deafened || !myVoice.canSpeak; // ensurdecer também fecha o microfone
      voiceRef.current?.setDeafened(deafened);
      voiceRef.current?.setMuted(muted);
      dispatch({ type: 'voice:self', patch: { muted, deafened } });
      emitVoiceState(muted, deafened);
    },

    muteParticipant(userId) {
      onSomeoneElse('voice:mute-other', userId);
    },

    removeParticipant(userId) {
      onSomeoneElse('voice:remove-other', userId);
    },

    dismissResumeScreen() {
      dispatch({ type: 'voice:self', patch: { resumeScreen: false } });
    },

    dismissVoiceError() {
      dispatch({ type: 'voice:self', patch: { error: null } });
    },

    // ── Quadro de som ──

    async loadSounds(spaceId) {
      const socket = socketRef.current;
      if (!socket) return 'Sem conexão com o servidor.';
      try {
        const res = await socket.timeout(10_000).emitWithAck('sounds:list', { spaceId });
        if (!res.ok) return res.error;
        dispatch({ type: 'sounds:set', spaceId, clips: res.data });
        return null;
      } catch {
        return 'O servidor não respondeu. Tente de novo.';
      }
    },

    async addSound(spaceId, file, name, emoji) {
      const problem = await checkSoundFile(file);
      if (problem) return problem;
      const res = await uploadSound(identityRef.current.token, spaceId, file, name, emoji);
      return res.ok ? null : res.error;
    },

    removeSound: (id) => ask(ctx, (s) => s.timeout(10_000).emitWithAck('sound:remove', { id })),

    async playSound(clip, volume) {
      const voice = voiceRef.current;
      if (!voice) return 'Entre em um canal de voz para usar o quadro de som.';
      try {
        await voice.playSound(clip.id, () => fetchSound(clip.id), volume);
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : 'Não foi possível tocar o som.';
      }
    },

    stopSounds() {
      voiceRef.current?.stopSounds();
    },
  } satisfies Partial<RealtimeActions>;
}
