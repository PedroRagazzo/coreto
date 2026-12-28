// Configurações deste aparelho (navegador ou app de desktop): dispositivos de
// voz e vídeo e aparência. Ficam no localStorage, não no servidor: o microfone
// do notebook não é o mesmo do celular.

import { orderKeys } from './keybinds';

/** Volume de uma pessoa específica, só para você (clique direito nela na chamada). */
export interface UserVolume {
  /** 0 a 2 (1 = 100%). */
  volume: number;
  /** "Silenciar para mim". */
  muted: boolean;
}

export const USER_VOLUME_MAX = 2;
/** O volume geral das chamadas vai até 200%, como o do Discord (acima de 100% é ganho no Web Audio). */
export const OUTPUT_VOLUME_MAX = 2;
export const DEFAULT_USER_VOLUME: UserVolume = { volume: 1, muted: false };

/** Faixa do medidor e do controle de sensibilidade do microfone, em dB (0 = o mais alto possível). */
export const SENSITIVITY_RANGE = { min: -100, max: 0 } as const;

export interface VoicePrefs {
  /** `null` = o padrão do sistema. */
  inputDeviceId: string | null;
  outputDeviceId: string | null;
  cameraDeviceId: string | null;
  /** Ganho do microfone: 0 a 2 (1 = 100%). */
  inputVolume: number;
  /** Volume das vozes e da tela de quem você assiste: 0 a 1. */
  outputVolume: number;
  echoCancellation: boolean;
  noiseSuppression: boolean;
  /** Cancelamento de ruído com IA (RNNoise), mais forte que o do navegador; quando ligado, substitui `noiseSuppression`. */
  aiNoiseSuppression: boolean;
  /** Sempre passar pela retransmissão, para quem tem rota ruim na conexão direta. */
  relayOnly: boolean;
  /** Assistir às transmissões na versão leve (metade do tamanho), quando há, para quem tem internet fraca. */
  lightStreams: boolean;
  /** Ligado: o microfone fica sempre aberto. Desligado: só passa o que está acima de `inputSensitivity`. */
  autoSensitivity: boolean;
  /** Nível mínimo (dB) para o microfone abrir, como o controle de sensibilidade do Discord. */
  inputSensitivity: number;
  /** Ajuste de volume por pessoa, pelo id do usuário. */
  userVolumes: Record<string, UserVolume>;
}

/** As configurações de voz como valem agora: com o modo leve ligado, ele passa por cima das escolhas que pesam. */
export interface ActiveVoicePrefs extends VoicePrefs {
  /** Modo leve: as vozes tocam pelo caminho mais barato. */
  light: boolean;
}

export interface AppearancePrefs {
  /** Tamanho do texto das mensagens, em px. */
  messageFontSize: number;
  /** Mensagens em uma linha, sem avatar (como o modo compacto do Discord). */
  compact: boolean;
  /** Mostra o cartão de pré-visualização dos links (título, descrição e imagem da página, ou a imagem do link). */
  linkPreviews: boolean;
}

/** Sons da chamada (entrar, sair, mutar...). */
export interface SoundPrefs {
  enabled: boolean;
  /** 0 a 1. */
  volume: number;
}

/**
 * Atalhos de teclado: as teclas seguradas ao mesmo tempo (ver keybinds.ts), por exemplo
 * `['Shift', 'KeyV']`. `null` = sem atalho.
 */
export interface Keybinds {
  mute: string[] | null;
  /** Fecha o microfone só enquanto está apertado. */
  holdMute: string[] | null;
  /** Com uma combinação gravada, o microfone só abre enquanto ela está apertada. */
  pushToTalk: string[] | null;
  deafen: string[] | null;
  /** Corta os sons do quadro de som que você está tocando. */
  stopSounds: string[] | null;
}

/** Notificações do sistema para mensagens diretas, menções e respostas (ver shared/src/notify.ts). */
export interface NotificationPrefs {
  enabled: boolean;
  /** Mostra o texto da mensagem na notificação. */
  preview: boolean;
  /** Canais silenciados (ids): não notificam nem aparecem como não lidos; o número de menções continua. */
  mutedChannels: string[];
}

export interface Settings {
  /** Modo leve: gasta menos do computador (ver `activeVoicePrefs`). As escolhas de cada parte continuam guardadas. */
  lightMode: boolean;
  voice: VoicePrefs;
  appearance: AppearancePrefs;
  sounds: SoundPrefs;
  notifications: NotificationPrefs;
  keybinds: Keybinds;
  /** Atalho de cada som do quadro de som, pelo id do som (cada um é só deste aparelho). */
  soundKeybinds: Record<string, string[]>;
  /** Volume de cada som do quadro de som, pelo id do som (1 = como veio; só guarda o que difere). Só deste aparelho. */
  soundVolumes: Record<string, number>;
  /** O som que toca quando você entra numa chamada, por espaço (id do espaço → id do som). Só deste aparelho. */
  entranceSounds: Record<string, string>;
  /** De quem são as transmissões em que você escondeu os desenhos (ids). Só deste aparelho. */
  hiddenDrawings: string[];
}

/** Quanto o volume de um som do quadro pode ser mexido (acima de 1 é ganho). */
export const SOUND_GAIN_RANGE = { min: 0.1, max: 2 } as const;

export const MESSAGE_FONT_SIZES = { min: 12, max: 20 } as const;

export const DEFAULT_SETTINGS: Settings = {
  lightMode: false,
  voice: {
    inputDeviceId: null,
    outputDeviceId: null,
    cameraDeviceId: null,
    inputVolume: 1,
    outputVolume: 1,
    echoCancellation: true,
    noiseSuppression: true,
    aiNoiseSuppression: true,
    relayOnly: false,
    lightStreams: false,
    autoSensitivity: true,
    inputSensitivity: -50,
    userVolumes: {},
  },
  appearance: { messageFontSize: 15, compact: false, linkPreviews: true },
  sounds: { enabled: true, volume: 0.5 },
  notifications: { enabled: true, preview: true, mutedChannels: [] },
  keybinds: { mute: null, holdMute: null, pushToTalk: null, deafen: null, stopSounds: null },
  soundKeybinds: {},
  soundVolumes: {},
  entranceSounds: {},
  hiddenDrawings: [],
};

const STORAGE_KEY = 'coreto.settings';

const clamp = (value: unknown, min: number, max: number, fallback: number) =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
const bool = (value: unknown, fallback: boolean) => (typeof value === 'boolean' ? value : fallback);
const deviceId = (value: unknown) => (typeof value === 'string' && value ? value : null);

const idList = (value: unknown): string[] =>
  Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 64))].slice(0, 500) : [];

const MAX_KEYBIND_KEYS = 4;

/** Uma combinação válida: de 1 a 4 códigos de tecla, sem repetição, em ordem fixa. */
function sanitizeKeybind(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const keys = [...new Set(value.filter((k): k is string => typeof k === 'string' && k.length > 0 && k.length <= 24))];
  return keys.length > 0 && keys.length <= MAX_KEYBIND_KEYS ? orderKeys(keys) : null;
}

/** Os atalhos dos sons: id do som → combinação válida (descarta o que estiver fora do esperado). */
function soundKeybinds(value: unknown): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  if (!value || typeof value !== 'object') return result;
  for (const [id, keys] of Object.entries(value).slice(0, 200)) {
    const bind = sanitizeKeybind(keys);
    if (bind && id.length > 0 && id.length <= 64) result[id] = bind;
  }
  return result;
}

/** O volume de cada som: id do som → ganho dentro do limite (o que é igual ao padrão não precisa ficar guardado). */
function soundVolumes(value: unknown): Record<string, number> {
  const result: Record<string, number> = {};
  if (!value || typeof value !== 'object') return result;
  for (const [id, gain] of Object.entries(value).slice(0, 200)) {
    const g = clamp(gain, SOUND_GAIN_RANGE.min, SOUND_GAIN_RANGE.max, 1);
    if (g !== 1 && id.length > 0 && id.length <= 64) result[id] = g;
  }
  return result;
}

/** O som de entrada de cada espaço: id do espaço → id do som. */
function entranceSounds(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object') return {};
  return Object.fromEntries(
    Object.entries(value)
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length > 0 && entry[1].length <= 64)
      .slice(0, 200),
  );
}

function userVolumes(value: unknown): Record<string, UserVolume> {
  const result: Record<string, UserVolume> = {};
  if (!value || typeof value !== 'object') return result;
  for (const [id, entry] of Object.entries(value)) {
    const e = entry as Partial<UserVolume> | null;
    const volume = clamp(e?.volume, 0, USER_VOLUME_MAX, 1);
    const muted = bool(e?.muted, false);
    // Só guarda o que difere do padrão, para a lista não crescer à toa.
    if (volume !== 1 || muted) result[id] = { volume, muted };
  }
  return result;
}

/** Lê o que foi guardado, descartando valores fora do esperado (versões antigas, edição manual). */
export function loadSettings(): Settings {
  let raw: Partial<{
    lightMode: unknown;
    voice: Partial<VoicePrefs>;
    appearance: Partial<AppearancePrefs>;
    sounds: Partial<SoundPrefs>;
    notifications: Partial<NotificationPrefs>;
    keybinds: Partial<Keybinds>;
    soundKeybinds: unknown;
    soundVolumes: unknown;
    entranceSounds: unknown;
    hiddenDrawings: unknown;
  }> = {};
  try {
    raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') ?? {};
  } catch {
    // armazenamento indisponível ou corrompido: valores padrão
  }
  const v = raw.voice ?? {};
  const a = raw.appearance ?? {};
  const so = raw.sounds ?? {};
  const n = raw.notifications ?? {};
  const k = raw.keybinds ?? {};
  const d = DEFAULT_SETTINGS;
  return {
    lightMode: bool(raw.lightMode, d.lightMode),
    voice: {
      inputDeviceId: deviceId(v.inputDeviceId),
      outputDeviceId: deviceId(v.outputDeviceId),
      cameraDeviceId: deviceId(v.cameraDeviceId),
      inputVolume: clamp(v.inputVolume, 0, 2, d.voice.inputVolume),
      outputVolume: clamp(v.outputVolume, 0, OUTPUT_VOLUME_MAX, d.voice.outputVolume),
      echoCancellation: bool(v.echoCancellation, d.voice.echoCancellation),
      noiseSuppression: bool(v.noiseSuppression, d.voice.noiseSuppression),
      aiNoiseSuppression: bool(v.aiNoiseSuppression, d.voice.aiNoiseSuppression),
      relayOnly: bool(v.relayOnly, d.voice.relayOnly),
      lightStreams: bool(v.lightStreams, d.voice.lightStreams),
      autoSensitivity: bool(v.autoSensitivity, d.voice.autoSensitivity),
      inputSensitivity: Math.round(
        clamp(v.inputSensitivity, SENSITIVITY_RANGE.min, SENSITIVITY_RANGE.max, d.voice.inputSensitivity),
      ),
      userVolumes: userVolumes(v.userVolumes),
    },
    appearance: {
      messageFontSize: Math.round(
        clamp(a.messageFontSize, MESSAGE_FONT_SIZES.min, MESSAGE_FONT_SIZES.max, d.appearance.messageFontSize),
      ),
      compact: bool(a.compact, d.appearance.compact),
      linkPreviews: bool(a.linkPreviews, d.appearance.linkPreviews),
    },
    sounds: { enabled: bool(so.enabled, d.sounds.enabled), volume: clamp(so.volume, 0, 1, d.sounds.volume) },
    notifications: {
      enabled: bool(n.enabled, d.notifications.enabled),
      preview: bool(n.preview, d.notifications.preview),
      mutedChannels: idList(n.mutedChannels),
    },
    keybinds: {
      mute: sanitizeKeybind(k.mute),
      holdMute: sanitizeKeybind(k.holdMute),
      pushToTalk: sanitizeKeybind(k.pushToTalk),
      deafen: sanitizeKeybind(k.deafen),
      stopSounds: sanitizeKeybind(k.stopSounds),
    },
    soundKeybinds: soundKeybinds(raw.soundKeybinds),
    soundVolumes: soundVolumes(raw.soundVolumes),
    entranceSounds: entranceSounds(raw.entranceSounds),
    hiddenDrawings: idList(raw.hiddenDrawings),
  };
}

export function saveSettings(settings: Settings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // sem armazenamento, vale só até recarregar
  }
}

/** O que vale para a chamada. No modo leve: sem a IA de ruído (fica o filtro do navegador) e as transmissões na versão leve. */
export function activeVoicePrefs({ voice, lightMode }: Pick<Settings, 'voice' | 'lightMode'>): ActiveVoicePrefs {
  return lightMode ? { ...voice, aiNoiseSuppression: false, lightStreams: true, light: true } : { ...voice, light: false };
}

/** Restrições do getUserMedia para o microfone escolhido. */
export function microphoneConstraints(prefs: VoicePrefs): MediaTrackConstraints {
  return {
    ...(prefs.inputDeviceId && { deviceId: { exact: prefs.inputDeviceId } }),
    echoCancellation: prefs.echoCancellation,
    // Com a IA ligada, só ela limpa o ruído: dois supressores em sequência estragam a voz.
    noiseSuppression: prefs.noiseSuppression && !prefs.aiNoiseSuppression,
    // Sempre desligado, e dito com todas as letras: sem isto o navegador liga sozinho e mexe no volume da voz.
    autoGainControl: false,
  };
}

/** Aplica a aparência no documento (variáveis CSS usadas pelas mensagens). */
export function applyAppearance(prefs: AppearancePrefs): void {
  document.documentElement.style.setProperty('--message-font-size', `${prefs.messageFontSize}px`);
}
