import { describe, expect, it } from 'vitest';
import {
  assignKeybind,
  formatKeybind,
  hasCommandModifier,
  isUsableKeybind,
  keybindActionName,
  keyOf,
  KeyTracker,
  MAX_SOUND_BINDS,
  mouseCode,
  MuteHold,
  orderKeys,
  sameKeys,
  soundActionName,
  STOP_SOUNDS_ACTION,
  toGlobalAccelerator,
  toScanSpec,
  usesMouse,
} from '../../../shared/src/keybinds.js';

const press = (tracker: KeyTracker, ...codes: string[]) => codes.forEach((code) => tracker.press({ code }));

describe('teclas', () => {
  it('não distingue o lado dos modificadores', () => {
    expect(keyOf({ code: 'ShiftLeft' })).toBe('Shift');
    expect(keyOf({ code: 'ShiftRight' })).toBe('Shift');
    expect(keyOf({ code: 'ControlRight' })).toBe('Ctrl');
    expect(keyOf({ code: 'AltLeft' })).toBe('Alt');
    expect(keyOf({ code: 'MetaLeft' })).toBe('Meta');
    expect(keyOf({ code: 'KeyV' })).toBe('KeyV');
  });

  it('põe os modificadores primeiro, sempre na mesma ordem', () => {
    expect(orderKeys(['KeyV', 'Shift', 'Ctrl'])).toEqual(['Ctrl', 'Shift', 'KeyV']);
    expect(orderKeys(['Meta', 'KeyB', 'KeyA', 'Alt'])).toEqual(['Alt', 'Meta', 'KeyA', 'KeyB']);
  });

  it('compara combinações sem ligar para a ordem', () => {
    expect(sameKeys(['Shift', 'KeyV'], ['KeyV', 'Shift'])).toBe(true);
    expect(sameKeys(['KeyV'], ['Shift', 'KeyV'])).toBe(false);
    expect(sameKeys(['KeyV'], ['KeyB'])).toBe(false);
  });

  it('mostra a combinação de forma legível', () => {
    expect(formatKeybind(['KeyV'])).toBe('V');
    expect(formatKeybind(['KeyV', 'Shift'])).toBe('Shift + V');
    expect(formatKeybind(['Digit1', 'Ctrl', 'Alt'])).toBe('Ctrl + Alt + 1');
    expect(formatKeybind(['Meta', 'F9'])).toBe('Win + F9');
    expect(formatKeybind(['Space'])).toBe('Espaço');
    expect(formatKeybind(['Numpad5'])).toBe('Num 5');
  });

  it('só aceita combinação com uma tecla que não seja modificador', () => {
    expect(isUsableKeybind(['KeyV'])).toBe(true);
    expect(isUsableKeybind(['Shift', 'KeyV'])).toBe(true);
    expect(isUsableKeybind(['Shift'])).toBe(false);
    expect(isUsableKeybind(['Ctrl', 'Alt'])).toBe(false);
  });

  it('só deixa disparar digitando quando há Ctrl, Alt ou Win', () => {
    expect(hasCommandModifier(['KeyV'])).toBe(false);
    expect(hasCommandModifier(['Shift', 'KeyV'])).toBe(false);
    expect(hasCommandModifier(['Ctrl', 'KeyM'])).toBe(true);
    expect(hasCommandModifier(['Alt', 'Shift', 'KeyM'])).toBe(true);
  });
});

describe('KeyTracker', () => {
  it('sabe o que está segurado e o que foi solto', () => {
    const tracker = new KeyTracker();
    press(tracker, 'ShiftLeft', 'KeyV');
    expect(tracker.keys()).toEqual(['Shift', 'KeyV']);
    expect(tracker.release({ code: 'KeyV' })).toEqual(['Shift']);
    expect(tracker.release({ code: 'ShiftLeft' })).toEqual([]);
  });

  it('Shift + V não dispara o atalho "V" sozinho, e "V" sozinho não dispara Shift + V', () => {
    const plain = ['KeyV'];
    const shifted = ['Shift', 'KeyV'];
    const tracker = new KeyTracker();

    press(tracker, 'ShiftLeft', 'KeyV');
    expect(sameKeys(tracker.keys(), shifted)).toBe(true);
    expect(sameKeys(tracker.keys(), plain)).toBe(false);

    tracker.clear();
    press(tracker, 'KeyV');
    expect(sameKeys(tracker.keys(), plain)).toBe(true);
    expect(sameKeys(tracker.keys(), shifted)).toBe(false);
  });

  it('esquece tudo quando a janela perde o foco', () => {
    const tracker = new KeyTracker();
    press(tracker, 'ControlLeft', 'KeyM');
    tracker.clear();
    expect(tracker.keys()).toEqual([]);
  });
});

describe('toScanSpec', () => {
  it('traduz uma tecla sozinha para o código de varredura', () => {
    expect(toScanSpec(['KeyV'])).toBe('2F');
    expect(toScanSpec(['F13'])).toBe('64');
    expect(toScanSpec(['Space'])).toBe('39');
    expect(toScanSpec(['Digit0'])).toBe('0B');
    expect(toScanSpec(['Numpad5'])).toBe('4C');
  });

  it('as teclas estendidas levam o prefixo E0', () => {
    expect(toScanSpec(['ArrowUp'])).toBe('E048');
    expect(toScanSpec(['NumpadEnter'])).toBe('E01C');
    expect(toScanSpec(['Delete'])).toBe('E053');
  });

  it('um modificador vale pelos dois lados do teclado, e a ordem é a de sempre', () => {
    expect(toScanSpec(['KeyV', 'Shift', 'Ctrl'])).toBe('1D|E01D+2A|36+2F');
    expect(toScanSpec(['Meta', 'KeyM'])).toBe('E05B|E05C+32');
    expect(toScanSpec(['Alt', 'F9'])).toBe('38|E038+43');
  });

  it('serve para combinações que o Electron não aceita como atalho global (sem modificador, várias teclas)', () => {
    expect(toGlobalAccelerator(['KeyV'])).toBeNull();
    expect(toScanSpec(['KeyV'])).toBe('2F');
    expect(toGlobalAccelerator(['KeyA', 'KeyB'])).toBeNull();
    expect(toScanSpec(['KeyA', 'KeyB'])).toBe('1E+30');
  });

  it('recusa o que não tem código conhecido, ou não é uma combinação', () => {
    expect(toScanSpec(['Pause'])).toBeNull();
    expect(toScanSpec(['PrintScreen'])).toBeNull();
    expect(toScanSpec(['Ctrl', 'Pause'])).toBeNull();
    expect(toScanSpec(null)).toBeNull();
    expect(toScanSpec([])).toBeNull();
  });

  it('todo código gerado é aceito pelo leitor: hexadecimal de 2 a 4 dígitos, separadores + e |', () => {
    const format = /^[0-9A-F]{2,4}(\|[0-9A-F]{2,4})*(\+[0-9A-F]{2,4}(\|[0-9A-F]{2,4})*)*$/;
    for (const code of ['KeyA', 'Digit5', 'F1', 'F24', 'Numpad0', 'NumpadEnter', 'Insert', 'Backquote', 'IntlBackslash']) {
      expect(toScanSpec(['Ctrl', code])).toMatch(format);
    }
  });
});

describe('toGlobalAccelerator', () => {
  it('converte modificador + tecla para o formato do Electron', () => {
    expect(toGlobalAccelerator(['Ctrl', 'Shift', 'KeyM'])).toBe('Ctrl+Shift+M');
    expect(toGlobalAccelerator(['Alt', 'Digit5'])).toBe('Alt+5');
    expect(toGlobalAccelerator(['Ctrl', 'Alt', 'Shift', 'F9'])).toBe('Ctrl+Alt+Shift+F9');
    expect(toGlobalAccelerator(['Meta', 'ArrowUp'])).toBe('Super+Up');
    expect(toGlobalAccelerator(['Ctrl', 'Numpad3'])).toBe('Ctrl+num3');
    expect(toGlobalAccelerator(['Ctrl', 'Backquote'])).toBe('Ctrl+`');
  });

  it('recusa o que não pode valer no sistema todo', () => {
    // Uma tecla sozinha (ou só com Shift) pararia de funcionar em todos os outros programas.
    expect(toGlobalAccelerator(['KeyV'])).toBeNull();
    expect(toGlobalAccelerator(['F9'])).toBeNull();
    // Duas teclas comuns: o Electron só aceita uma.
    expect(toGlobalAccelerator(['Ctrl', 'KeyA', 'KeyB'])).toBeNull();
    expect(toGlobalAccelerator(['Ctrl'])).toBeNull();
    expect(toGlobalAccelerator(['Ctrl', 'MediaPlayPause'])).toBeNull();
    expect(toGlobalAccelerator(null)).toBeNull();
  });
});

describe('atalhos dos sons do quadro de som', () => {
  it('dá a cada som um nome que o app de desktop e o leitor nativo aceitam', () => {
    // O app confere o nome com /^(mute|deafen|snd\d{1,2})$/ e o leitor aceita até 32 caracteres.
    const accepted = /^snd\d{1,2}$/;
    for (let i = 0; i < MAX_SOUND_BINDS; i++) {
      expect(soundActionName(i)).toMatch(accepted);
      expect(soundActionName(i).length).toBeLessThanOrEqual(32);
    }
    expect(soundActionName(0)).toBe('snd0');
    expect(new Set(Array.from({ length: MAX_SOUND_BINDS }, (_, i) => soundActionName(i))).size).toBe(MAX_SOUND_BINDS);
  });

  it('o atalho de parar os sons usa um nome que o app já instalado aceita e que nenhum som usa', () => {
    // O app de desktop que já está instalado só aceita /^(mute|deafen|snd\d{1,2})$/.
    expect(STOP_SOUNDS_ACTION).toMatch(/^snd\d{1,2}$/);
    expect(Array.from({ length: MAX_SOUND_BINDS }, (_, i) => soundActionName(i))).not.toContain(STOP_SOUNDS_ACTION);
    expect(keybindActionName('stopSounds')).toBe(STOP_SOUNDS_ACTION);
    expect(keybindActionName('mute')).toBe('mute');
    expect(keybindActionName('deafen')).toBe('deafen');
  });
});

describe('dar um atalho que já está em uso', () => {
  const current = {
    keybinds: { mute: ['KeyM'], holdMute: null, pushToTalk: null, deafen: null, stopSounds: ['F13'] },
    soundKeybinds: { palmas: ['Shift', 'KeyU'], buzina: ['F14'] },
  };

  it('tira a combinação do outro som e a dá ao novo, em qualquer ordem das teclas', () => {
    const next = assignKeybind(current, { sound: 'buzina' }, ['KeyU', 'Shift']);
    expect(next.soundKeybinds).toEqual({ buzina: ['KeyU', 'Shift'] });
    expect(next.keybinds).toEqual(current.keybinds);
    expect(next.taken).toEqual([{ sound: 'palmas' }]);
    expect(current.soundKeybinds).toEqual({ palmas: ['Shift', 'KeyU'], buzina: ['F14'] }); // não mexe no original
  });

  it('vale também entre os sons e as ações (parar, microfone), nos dois sentidos', () => {
    const toSound = assignKeybind(current, { sound: 'palmas' }, ['F13']);
    expect(toSound.keybinds.stopSounds).toBeNull();
    expect(toSound.soundKeybinds).toEqual({ palmas: ['F13'], buzina: ['F14'] });
    expect(toSound.taken).toEqual([{ action: 'stopSounds' }]);

    const toAction = assignKeybind(current, { action: 'deafen' }, ['F14']);
    expect(toAction.keybinds).toEqual({ mute: ['KeyM'], holdMute: null, pushToTalk: null, deafen: ['F14'], stopSounds: ['F13'] });
    expect(toAction.soundKeybinds).toEqual({ palmas: ['Shift', 'KeyU'] });
    expect(toAction.taken).toEqual([{ sound: 'buzina' }]);
  });

  it('sem conflito (ou repetindo o próprio atalho) não tira nada de ninguém', () => {
    expect(assignKeybind(current, { sound: 'palmas' }, ['Shift', 'KeyU']).taken).toEqual([]);
    expect(assignKeybind(current, { action: 'mute' }, ['KeyM']).taken).toEqual([]);
    expect(assignKeybind(current, { sound: 'novo' }, ['F15']).soundKeybinds).toEqual({ ...current.soundKeybinds, novo: ['F15'] });
  });

  it('com null só remove o atalho do alvo', () => {
    expect(assignKeybind(current, { sound: 'buzina' }, null).soundKeybinds).toEqual({ palmas: ['Shift', 'KeyU'] });
    const noMute = assignKeybind(current, { action: 'mute' }, null);
    expect(noMute.keybinds).toEqual({ mute: null, holdMute: null, pushToTalk: null, deafen: null, stopSounds: ['F13'] });
    expect(noMute.soundKeybinds).toEqual(current.soundKeybinds);
    expect(noMute.taken).toEqual([]);
  });
});

describe('botões do mouse', () => {
  it('aceita o do meio e os laterais, nunca o esquerdo nem o direito', () => {
    expect([0, 1, 2, 3, 4, 5].map(mouseCode)).toEqual([null, 'Mouse3', null, 'Mouse4', 'Mouse5', null]);
  });

  it('mostra o nome do botão, sozinho ou com teclas', () => {
    expect(formatKeybind(['Mouse3'])).toBe('Botão do meio');
    expect(formatKeybind(['Mouse4'])).toBe('Mouse 4');
    expect(formatKeybind(['Mouse5', 'Ctrl'])).toBe('Ctrl + Mouse 5');
    expect(isUsableKeybind(['Mouse4'])).toBe(true);
  });

  it('sabe quando a combinação usa o mouse', () => {
    expect(usesMouse(['Mouse4'])).toBe(true);
    expect(usesMouse(['Ctrl', 'Mouse5'])).toBe(true);
    expect(usesMouse(['KeyV'])).toBe(false);
  });

  it('tem um código próprio para o leitor nativo, e nunca vira atalho do Windows', () => {
    expect(toScanSpec(['Mouse3'])).toBe('F003');
    expect(toScanSpec(['Mouse4'])).toBe('F004');
    expect(toScanSpec(['Ctrl', 'Mouse5'])).toBe('1D|E01D+F005');
    expect(toGlobalAccelerator(['Ctrl', 'Mouse4'])).toBeNull();
  });
});

describe('MuteHold (mutar enquanto segura)', () => {
  const open = { channelId: 'sala', canSpeak: true, muted: false };

  it('fecha o microfone ao apertar e abre ao soltar', () => {
    const hold = new MuteHold();
    expect(hold.press(open)).toBe(true);
    expect(hold.release({ channelId: 'sala', deafened: false })).toBe(true);
    expect(hold.release({ channelId: 'sala', deafened: false })).toBe(false); // só uma vez
  });

  it('quem já estava mutado continua mutado ao soltar', () => {
    const hold = new MuteHold();
    expect(hold.press({ ...open, muted: true })).toBe(false);
    expect(hold.release({ channelId: 'sala', deafened: false })).toBe(false);
  });

  it('não faz nada fora de uma chamada nem onde não se pode falar', () => {
    const hold = new MuteHold();
    expect(hold.press({ ...open, channelId: null })).toBe(false);
    expect(hold.press({ ...open, canSpeak: false })).toBe(false);
    expect(hold.release({ channelId: null, deafened: false })).toBe(false);
  });

  it('não abre o microfone em outra sala, nem de quem ensurdeceu enquanto segurava', () => {
    const hold = new MuteHold();
    hold.press(open);
    expect(hold.release({ channelId: 'outra', deafened: false })).toBe(false);
    hold.press(open);
    expect(hold.release({ channelId: 'sala', deafened: true })).toBe(false);
  });

  it('se a pessoa mexeu no microfone enquanto segurava, vale o que ela escolheu', () => {
    const hold = new MuteHold();
    hold.press(open);
    hold.cancel();
    expect(hold.release({ channelId: 'sala', deafened: false })).toBe(false);
  });
});
