import { Keyboard, X } from 'lucide-react';
import { useState } from 'react';
import { desktop } from '../../lib/desktop';
import {
  assignKeybind,
  formatKeybind,
  KEYBIND_ACTION_LABELS,
  keybindActionName,
  takenNote,
  toGlobalAccelerator,
  usesMouse,
  type KeybindAction,
} from '../../lib/keybinds';
import { useKeybindRecorder } from '../../lib/useKeybindRecorder';
import { useRealtime } from '../../state/realtime';
import { useSettings } from '../../state/settings';
import { useGlobalShortcutStatus, type GlobalStatus } from '../VoiceEffects';
import { SettingsGroup } from './SettingsModal';

const ROWS: { action: KeybindAction; description: string }[] = [
  { action: 'mute', description: 'Liga e desliga o seu microfone na chamada.' },
  {
    action: 'holdMute',
    description: 'Fecha o seu microfone só enquanto você segura o botão ou a tecla. Ao soltar, ele volta como estava.',
  },
  {
    action: 'pushToTalk',
    description: 'Com uma tecla gravada, o seu microfone fica fechado e só abre enquanto você a segura. Remova o atalho para voltar ao normal.',
  },
  { action: 'deafen', description: 'Liga e desliga o som da chamada (desativar o som também muta o microfone).' },
  { action: 'stopSounds', description: 'Corta na hora os sons do quadro de som que você está tocando (o mesmo que o botão Parar).' },
];

export function ShortcutSettings() {
  const { settings, update } = useSettings();
  const status = useGlobalShortcutStatus();
  const { state } = useRealtime();
  /** Aviso de que um atalho mudou de dono. */
  const [note, setNote] = useState<string | null>(null);
  const keybinds = settings.keybinds;
  const canGlobal = Boolean(desktop?.setKeyBinds || desktop?.setGlobalShortcuts);
  /** O app tem o leitor de teclado: qualquer combinação vale em qualquer programa, inclusive jogos em tela cheia. */
  const watcher = Boolean(desktop?.setKeyBinds);

  // Se a combinação já era de outro atalho (ou de um som), ela muda de dono sem perguntar; o aviso diz de quem saiu.
  const setBind = (action: KeybindAction, keys: string[] | null) => {
    const { taken } = assignKeybind(settings, { action }, keys);
    const soundName = (id: string) => Object.values(state.sounds).flat().find((clip) => clip.id === id)?.name;
    setNote(keys ? takenNote(keys, taken, soundName) : null);
    update((s) => {
      const { keybinds, soundKeybinds } = assignKeybind(s, { action }, keys);
      return { ...s, keybinds, soundKeybinds };
    });
  };

  return (
    <SettingsGroup
      title="Atalhos de teclado e mouse"
      hint="Clique em Gravar e aperte a tecla, as teclas juntas (como Shift + V) ou um botão do mouse: o do meio ou os laterais. Os atalhos só funcionam durante uma chamada."
    >
      {ROWS.map(({ action, description }) => (
        <KeybindRow
          key={action}
          label={KEYBIND_ACTION_LABELS[action]}
          description={description}
          keys={keybinds[action]}
          global={canGlobal ? (status[keybindActionName(action)] ?? 'off') : null}
          watcher={watcher}
          needsNewApp={!desktop?.onShortcutRelease && (action === 'holdMute' || action === 'pushToTalk' || usesMouse(keybinds[action] ?? []))}
          unused={action === 'holdMute' && keybinds.pushToTalk ? 'Não vale enquanto o Apertar para falar tem uma tecla gravada.' : null}
          onChange={(keys) => setBind(action, keys)}
        />
      ))}
      {note && (
        <p role="status" className="mt-2 text-sm text-muted">
          {note}
        </p>
      )}
      <p className="mt-4 text-xs text-faint">
        {watcher
          ? 'No app de desktop, qualquer combinação (até uma tecla sozinha, como V) funciona em qualquer programa, inclusive jogos em tela cheia. Se o jogo roda como administrador, abra o Coreto como administrador também, senão o Windows não deixa o Coreto ver as teclas.'
          : canGlobal
            ? 'No app de desktop, combinações com Ctrl, Alt, Shift ou Win também funcionam com o Coreto em segundo plano. Uma tecla sozinha, como V, só funciona com o Coreto em foco. Atualize o app para os atalhos valerem também em jogos em tela cheia.'
            : 'No navegador, os atalhos só funcionam com a aba do Coreto em foco. O app de desktop faz os atalhos valerem em qualquer programa, inclusive jogos em tela cheia.'}
      </p>
    </SettingsGroup>
  );
}

function globalNote(keys: string[], global: GlobalStatus | null, watcher: boolean, needsNewApp: boolean): string | null {
  if (global === null) return null;
  if (needsNewApp) return 'Só vale com o Coreto em foco. Atualize o app para valer em qualquer programa, inclusive jogos.';
  if (global === 'game') return 'Vale em qualquer programa, inclusive jogos em tela cheia.';
  if (global === 'active') return 'Vale também com o Coreto em segundo plano.';
  if (global === 'taken') return 'Outro programa já usa esta combinação: ela só vale com o Coreto em foco.';
  if (watcher) return 'Esta tecla não pode valer fora do Coreto. Escolha outra.';
  return toGlobalAccelerator(keys)
    ? null
    : 'Só vale com o Coreto em foco. Para valer fora dele, use um modificador (Ctrl, Alt, Shift ou Win) mais uma tecla.';
}

function KeybindRow({
  label,
  description,
  keys,
  global,
  watcher,
  needsNewApp,
  unused,
  onChange,
}: {
  label: string;
  description: string;
  keys: string[] | null;
  global: GlobalStatus | null;
  watcher: boolean;
  /** O app instalado ainda não lê o mouse nem avisa quando o atalho é solto. */
  needsNewApp: boolean;
  /** Por que este atalho está gravado mas não vale agora. */
  unused: string | null;
  onChange: (keys: string[] | null) => void;
}) {
  const [hint, setHint] = useState<string | null>(null);
  const { recording, held, setRecording } = useKeybindRecorder(
    (result) => {
      setHint(null);
      onChange(result);
    },
    setHint,
  );

  const shown = recording
    ? held.length
      ? formatKeybind(held)
      : 'Aperte a tecla ou o botão…'
    : keys
      ? formatKeybind(keys)
      : 'Sem atalho';
  const note = !recording && keys ? unused ?? globalNote(keys, global, watcher, needsNewApp) : null;

  return (
    <div className="border-b border-line py-3 first:pt-0 last:border-0">
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1 basis-56">
          <p className="font-medium">{label}</p>
          <p className="text-sm text-faint">{description}</p>
        </div>
        <span
          aria-live="polite"
          className={`flex w-48 shrink-0 items-center justify-center gap-2 rounded-md px-3 py-2 text-sm font-semibold ${
            recording ? 'bg-accent/20 text-accent-text ring-2 ring-accent' : keys ? 'bg-rail text-fg' : 'bg-rail text-faint'
          }`}
        >
          <Keyboard size={16} aria-hidden />
          {shown}
        </span>
        <button
          type="button"
          onClick={() => {
            setHint(null);
            setRecording((r) => !r);
          }}
          className="rounded-md bg-elevated px-3 py-2 text-sm font-semibold hover:bg-hover"
        >
          {recording ? 'Cancelar' : keys ? 'Mudar' : 'Gravar'}
        </button>
        {keys && !recording && (
          <button
            type="button"
            aria-label={`Remover o atalho de ${label}`}
            title="Remover atalho"
            onClick={() => onChange(null)}
            className="rounded-md p-2 text-muted hover:bg-hover hover:text-fg"
          >
            <X size={16} />
          </button>
        )}
      </div>
      {hint && (
        <p role="alert" className="mt-2 text-sm text-dnd">
          {hint}
        </p>
      )}
      {note && <p className="mt-2 text-xs text-faint">{note}</p>}
    </div>
  );
}
