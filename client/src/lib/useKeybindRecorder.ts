import { useEffect, useRef, useState } from 'react';
import { isUsableKeybind, keybindRecording, KeyTracker, keyOf, mouseCode, orderKeys } from './keybinds';

/** No máximo quantas teclas apertadas juntas formam um atalho. */
export const MAX_KEYS = 4;

/**
 * Grava um atalho: enquanto `recording` está ligado, as teclas (e os botões do meio e laterais do mouse) não fazem o que fariam normalmente, e a
 * combinação vale quando todas são soltas. Esc cancela. `onDone` recebe a combinação pronta; `onProblem`, o motivo de
 * ela não servir (só modificadores, teclas demais).
 */
export function useKeybindRecorder(onDone: (keys: string[]) => void, onProblem: (message: string) => void) {
  const [recording, setRecording] = useState(false);
  const [held, setHeld] = useState<string[]>([]);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  const onProblemRef = useRef(onProblem);
  onProblemRef.current = onProblem;

  useEffect(() => {
    if (!recording) return;
    keybindRecording.active = true;
    const tracker = new KeyTracker();
    // Tudo que foi segurado desde a primeira tecla; vale quando todas são soltas.
    const combo = new Set<string>();
    const finish = () => {
      const result = orderKeys(combo);
      setRecording(false);
      if (result.length === 0) return;
      if (result.length === 1 && result[0] === 'Escape') return; // Esc cancela
      if (!isUsableKeybind(result)) onProblemRef.current('Use também uma tecla comum, não só Shift, Ctrl, Alt ou Win.');
      else if (result.length > MAX_KEYS) onProblemRef.current(`No máximo ${MAX_KEYS} teclas juntas.`);
      else onDoneRef.current(result);
    };
    // Enquanto grava, nenhuma tecla faz o que faria normalmente (Tab, Esc, F5, o "voltar" do mouse...).
    const down = (event: Event, code: string) => {
      event.preventDefault();
      event.stopPropagation();
      tracker.press({ code });
      combo.add(keyOf({ code }));
      setHeld(orderKeys(combo));
    };
    const up = (event: Event, code: string) => {
      event.preventDefault();
      event.stopPropagation();
      if (tracker.release({ code }).length === 0) finish();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.repeat) return down(event, event.code);
      event.preventDefault();
      event.stopPropagation();
    };
    const onKeyUp = (event: KeyboardEvent) => up(event, event.code);
    // O clique esquerdo segue normal: é ele que aperta "Cancelar".
    const onMouseDown = (event: MouseEvent) => {
      const code = mouseCode(event.button);
      if (code) down(event, code);
    };
    const onMouseUp = (event: MouseEvent) => {
      const code = mouseCode(event.button);
      if (code) up(event, code);
    };
    const cancel = () => setRecording(false);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('mouseup', onMouseUp, true);
    window.addEventListener('blur', cancel);
    return () => {
      keybindRecording.active = false;
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('mousedown', onMouseDown, true);
      window.removeEventListener('mouseup', onMouseUp, true);
      window.removeEventListener('blur', cancel);
      setHeld([]);
    };
  }, [recording]);

  return { recording, held, setRecording };
}
