import { soundsForChange, type CallSnapshot } from '@shared/call-sounds';
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { desktop, type KeyBindMode } from '../lib/desktop';
import {
  hasCommandModifier,
  isTypingTarget,
  keybindRecording,
  KeyTracker,
  MAX_SOUND_BINDS,
  mouseCode,
  sameKeys,
  soundActionName,
  STOP_SOUNDS_ACTION,
  toGlobalAccelerator,
  toScanSpec,
  usesMouse,
} from '../lib/keybinds';
import { readSoundboardVolume } from '../lib/soundboard';
import { playSound } from '../lib/sounds';
import { useRealtime } from '../state/realtime';
import { useSettings } from '../state/settings';

const JOIN_SETTLE_MS = 1_500;

/**
 * Sons da chamada: você entra ou sai, alguém entra ou sai, alguém começa ou para de
 * assistir à transmissão que você faz ou assiste, e você muta ou ensurdece. Não desenha nada.
 */
export function CallSounds() {
  const { state } = useRealtime();
  const { settings } = useSettings();
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const { channelId, muted, deafened } = state.myVoice;
  const me = state.me?.id ?? null;
  const room = channelId ? state.voice[channelId] : undefined;
  const joinedAt = useRef(0);
  const previous = useRef<CallSnapshot | null>(null);

  useEffect(() => {
    const now: CallSnapshot = {
      channelId,
      room: new Map((room ?? []).map((p) => [p.userId, p] as const)),
      muted,
      deafened,
    };
    const before = previous.current;
    previous.current = now;
    if (!before) return;
    if (now.channelId !== before.channelId) joinedAt.current = Date.now();

    const { sounds: prefs, voice } = settingsRef.current;
    if (!prefs.enabled) return;
    const settled = Date.now() - joinedAt.current > JOIN_SETTLE_MS;
    for (const kind of soundsForChange(before, now, me, settled)) {
      playSound(kind, { volume: prefs.volume, outputDeviceId: voice.outputDeviceId });
    }
  }, [channelId, room, muted, deafened, me]);

  return null;
}

// ── Atalhos de teclado ───────────────────────────────────────────────────────

/**
 * Como cada atalho está valendo no app de desktop: `game` em qualquer programa (inclusive um jogo em tela cheia),
 * `active` com o Coreto em segundo plano, `taken` outro programa já usa a combinação, `off` só com o Coreto em foco.
 */
export type GlobalStatus = 'off' | 'active' | 'game' | 'taken';

/** O atalho vale fora do Coreto (e então o Windows ou o leitor de teclado o entregam pelo app, não a janela)? */
const isGlobal = (status: GlobalStatus | undefined) => status === 'active' || status === 'game';

const statusOf = (mode: KeyBindMode | undefined): GlobalStatus =>
  mode === 'watcher' ? 'game' : mode === 'hotkey' ? 'active' : mode === 'taken' ? 'taken' : 'off';

/** Pelo nome do atalho: "mute", "deafen" e "snd0", "snd1"... (os sons do quadro de som e o de pará-los). */
let globalStatus: Record<string, GlobalStatus> = { mute: 'off', deafen: 'off' };
const listeners = new Set<() => void>();
const setGlobalStatus = (next: Record<string, GlobalStatus>) => {
  globalStatus = next;
  listeners.forEach((l) => l());
};

/** No app de desktop: como cada atalho vale fora do Coreto (ver `GlobalStatus`). */
export function useGlobalShortcutStatus(): Record<string, GlobalStatus> {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => globalStatus,
  );
}

/** O app avisa quando o atalho é solto e lê os botões do mouse (0.8.0 em diante). */
const appReadsMouse = Boolean(desktop?.onShortcutRelease);

/** Com o cursor num campo de texto, o atalho ainda vale? Uma tecla sozinha (ou com Shift) é texto; o mouse não é. */
const worksWhileTyping = (keys: readonly string[]) => hasCommandModifier(keys) || usesMouse(keys);

/** Um atalho valendo agora: mutar (de vez ou enquanto segura), apertar para falar, ensurdecer, parar os sons, ou tocar um som do quadro de som (`clipId`). */
interface Bind {
  id: string;
  keys: string[];
  clipId?: string;
}

/**
 * Atalhos para mutar o microfone e o som, para tocar os sons do quadro de som e para pará-los. Na janela valem para
 * qualquer combinação. No app de desktop, qualquer combinação (até uma tecla sozinha) vale em qualquer programa,
 * inclusive um jogo em tela cheia; no app antigo, só as que têm Ctrl, Alt, Shift ou Win valem com o Coreto em segundo
 * plano (e só mutar e ensurdecer; os dos sons valem só com o Coreto em foco). Botões do mouse e os de segurar
 * precisam do app 0.8.0 para valer fora do Coreto.
 */
export function Shortcuts() {
  const { state, actions } = useRealtime();
  const { settings } = useSettings();
  const { mute, pushToTalk, deafen, stopSounds } = settings.keybinds;
  // Os dois que valem enquanto apertados dividem um lugar: apertando para falar, mutar enquanto segura não tem o que fazer.
  const holdKeys = pushToTalk ?? settings.keybinds.holdMute;
  const { soundKeybinds, soundVolumes } = settings;
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  const stateRef = useRef(state);
  stateRef.current = state;

  // Os sons que têm atalho, dos espaços já carregados, na mesma ordem sempre (o nome "sndN" depende dela).
  const soundBinds = useMemo<Bind[]>(() => {
    const found: Bind[] = [];
    for (const clips of Object.values(state.sounds)) {
      for (const clip of clips) {
        const keys = soundKeybinds[clip.id];
        if (keys) found.push({ id: '', keys, clipId: clip.id });
      }
    }
    found.sort((a, b) => (a.clipId ?? '').localeCompare(b.clipId ?? ''));
    return found.slice(0, MAX_SOUND_BINDS).map((bind, index) => ({ ...bind, id: soundActionName(index) }));
  }, [state.sounds, soundKeybinds]);

  const binds: Bind[] = [
    ...(mute ? [{ id: 'mute', keys: mute }] : []),
    ...(holdKeys ? [{ id: 'holdMute', keys: holdKeys }] : []),
    ...(deafen ? [{ id: 'deafen', keys: deafen }] : []),
    ...(stopSounds ? [{ id: STOP_SOUNDS_ACTION, keys: stopSounds }] : []),
    ...soundBinds,
  ];
  const bindsKey = binds.map((b) => `${b.id}=${b.keys.join('+')}`).join('|');
  const latest = useRef({ mute, holdKeys, pushToTalk, deafen, stopSounds, binds, soundBinds, soundVolumes });
  latest.current = { mute, holdKeys, pushToTalk, deafen, stopSounds, binds, soundBinds, soundVolumes };

  // Os sons só chegam quando o quadro é aberto: com atalhos guardados, carrega os do espaço que está na tela.
  const spaceId = state.snapshot?.space.id;
  const hasSoundBinds = Object.keys(soundKeybinds).length > 0;
  const loaded = spaceId ? state.sounds[spaceId] !== undefined : true;
  useEffect(() => {
    if (hasSoundBinds && spaceId && !loaded) void actions.loadSounds(spaceId);
  }, [actions, hasSoundBinds, spaceId, loaded]);

  /** O atalho de segurar foi apertado ou solto: fala ou muta, conforme qual está gravado. */
  const hold = useRef((down: boolean) => {
    const { holdMute, pushToTalk: talk } = actionsRef.current;
    if (down) return latest.current.pushToTalk ? talk(true) : holdMute(true);
    talk(false);
    holdMute(false);
  });
  const run = useRef((bind: Bind) => {
    if (bind.id === 'mute') return actionsRef.current.toggleMute();
    if (bind.id === 'holdMute') return hold.current(true);
    if (bind.id === 'deafen') return actionsRef.current.toggleDeafen();
    if (bind.id === STOP_SOUNDS_ACTION) return actionsRef.current.stopSounds();
    // Um som: só com você numa chamada e ouvindo, como os botões do quadro.
    const { myVoice, sounds } = stateRef.current;
    if (!bind.clipId || !myVoice.channelId || myVoice.deafened) return;
    const clip = Object.values(sounds)
      .flat()
      .find((c) => c.id === bind.clipId);
    if (!clip) return;
    void actionsRef.current.playSound(clip, readSoundboardVolume() * (latest.current.soundVolumes[clip.id] ?? 1));
  });

  // Na janela do Coreto.
  useEffect(() => {
    const tracker = new KeyTracker();
    /** O atalho de mutar enquanto segura foi apertado aqui (e não pelo app): as teclas que o mantêm. */
    let holding: string[] | null = null;
    /** Botões do mouse que viraram atalho agora: não voltam a página nem abrem link até serem soltos. */
    const taken = new Set<string>();
    const release = () => {
      if (!holding) return;
      holding = null;
      hold.current(false);
    };
    /** Apertou uma tecla ou um botão: aciona o atalho completo, se houver. */
    const down = (event: Event, code: string, repeat = false) => {
      if (keybindRecording.active) return;
      const keys = tracker.press({ code });
      if (repeat) return;
      for (const bind of latest.current.binds) {
        if (!sameKeys(keys, bind.keys)) continue;
        // Digitando, uma tecla sozinha (ou com Shift) é texto, não atalho.
        if (isTypingTarget(event.target) && !worksWhileTyping(bind.keys)) continue;
        if (usesMouse([code])) {
          taken.add(code);
          event.preventDefault();
        }
        // Se o atalho já vale no sistema inteiro, o Windows o entrega pelo app: não dispare duas vezes.
        if (isGlobal(globalStatus[bind.id])) continue;
        event.preventDefault();
        if (bind.id === 'holdMute') holding = bind.keys;
        run.current(bind);
        return;
      }
    };
    const up = (code: string) => {
      const keys = tracker.release({ code });
      if (holding && !holding.every((key) => keys.includes(key))) release();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.isComposing) down(event, event.code, event.repeat);
    };
    const onKeyUp = (event: KeyboardEvent) => up(event.code);
    const onMouseDown = (event: MouseEvent) => {
      const code = mouseCode(event.button);
      if (code) down(event, code);
    };
    const onMouseUp = (event: MouseEvent) => {
      const code = mouseCode(event.button);
      if (!code) return;
      if (taken.delete(code)) event.preventDefault();
      up(code);
    };
    // Sem foco, o "soltou" não chega: esquece o que estava apertado e devolve o microfone.
    const onBlur = () => {
      tracker.clear();
      taken.clear();
      release();
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('mouseup', onMouseUp, true);
    window.addEventListener('blur', onBlur);
    return () => {
      release();
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('mousedown', onMouseDown, true);
      window.removeEventListener('mouseup', onMouseUp, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [bindsKey]);

  // Fora da janela (só no app de desktop).
  useEffect(() => {
    if (!desktop?.setKeyBinds && !desktop?.setGlobalShortcuts) return;
    const { mute: muteKeys, holdKeys, deafen: deafenKeys, stopSounds: stopKeys, soundBinds } = latest.current;
    // O de parar vai antes dos sons: se passar do limite do app, quem fica de fora é o último som.
    const sounds: Bind[] = [...(stopKeys ? [{ id: STOP_SOUNDS_ACTION, keys: stopKeys }] : []), ...soundBinds];
    const accelerators = { mute: toGlobalAccelerator(muteKeys), deafen: toGlobalAccelerator(deafenKeys) };
    let current = true;
    // O app antigo diria que vigia um botão do mouse, mas nunca o veria: melhor o atalho valer só com o Coreto em foco.
    const specOf = (keys: string[] | null) => (keys && usesMouse(keys) && !appReadsMouse ? null : toScanSpec(keys));
    if (desktop.setKeyBinds) {
      // App novo: o leitor de teclado vigia qualquer combinação, e o atalho do Windows fica de reserva.
      const request: Record<string, { spec: string | null; accelerator: string | null }> = {
        mute: { spec: specOf(muteKeys), accelerator: accelerators.mute },
        deafen: { spec: specOf(deafenKeys), accelerator: accelerators.deafen },
      };
      // Segurar precisa do aviso de "soltou", que só o leitor do app novo dá (o atalho do Windows não avisa).
      if (holdKeys && appReadsMouse) request.holdMute = { spec: specOf(holdKeys), accelerator: null };
      for (const bind of sounds) request[bind.id] = { spec: specOf(bind.keys), accelerator: toGlobalAccelerator(bind.keys) };
      void desktop.setKeyBinds(request).then((result) => {
        if (!current) return;
        const next: Record<string, GlobalStatus> = {
          mute: statusOf(result?.mute),
          holdMute: statusOf(result?.holdMute),
          deafen: statusOf(result?.deafen),
        };
        for (const bind of sounds) next[bind.id] = statusOf(result?.[bind.id]);
        setGlobalStatus(next);
      });
    } else {
      // App antigo: só atalho do Windows, só para mutar e ensurdecer, e só com um modificador na combinação.
      void desktop.setGlobalShortcuts?.(accelerators).then((result) => {
        if (!current) return;
        const status = (action: 'mute' | 'deafen'): GlobalStatus => (!accelerators[action] ? 'off' : result?.[action] ? 'active' : 'taken');
        setGlobalStatus({ mute: status('mute'), deafen: status('deafen') });
      });
    }
    const stop = desktop.onShortcut?.((action) => {
      if (keybindRecording.active) return;
      const bind = latest.current.binds.find((b) => b.id === action);
      if (!bind) return;
      // Com o Coreto em foco e você digitando, uma tecla sozinha (ou com Shift) é texto, não atalho: a mesma regra da janela.
      if (document.hasFocus() && isTypingTarget(document.activeElement) && !worksWhileTyping(bind.keys)) return;
      run.current(bind);
    });
    const stopRelease = desktop.onShortcutRelease?.((action) => {
      if (action === 'holdMute') hold.current(false);
    });
    return () => {
      current = false;
      stop?.();
      stopRelease?.();
      hold.current(false); // o app troca os atalhos e não avisa mais que o de antes foi solto
    };
  }, [bindsKey]);

  return null;
}
