// A lógica dos atalhos (teclas, formato, conversão para o Electron) fica em shared/src/keybinds.ts,
// onde os testes alcançam. Aqui ficam só as partes que dependem da página.

import { formatKeybind, type KeybindAction, type KeybindTarget } from '@shared/keybinds';

export * from '@shared/keybinds';

/** O nome de cada ação, como aparece nas configurações. */
export const KEYBIND_ACTION_LABELS: Record<KeybindAction, string> = {
  mute: 'Ativar/desativar microfone',
  holdMute: 'Mutar enquanto segura',
  pushToTalk: 'Apertar para falar',
  deafen: 'Ativar/desativar som',
  stopSounds: 'Parar os sons',
};

/** O aviso de que uma combinação mudou de dono ("F17 saiu de “Palmas”."), ou `null` se ela não era de ninguém. */
export function takenNote(keys: readonly string[], taken: readonly KeybindTarget[], soundName: (id: string) => string | undefined): string | null {
  if (taken.length === 0) return null;
  const names = taken.map((target) => {
    const name = 'action' in target ? KEYBIND_ACTION_LABELS[target.action] : soundName(target.sound);
    return name ? `“${name}”` : 'um som do quadro';
  });
  return `${formatKeybind(keys)} saiu de ${names.join(' e ')}.`;
}

/** Enquanto se grava um atalho novo nas configurações, os atalhos já existentes não disparam. */
export const keybindRecording = { active: false };

/** O alvo do evento é um campo de texto? Atalhos sem Ctrl/Alt/Win não devem atrapalhar quem digita. */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
}
