import type { SoundClip } from '@shared/models';
import { cleanSoundEmoji, cleanSoundName, MAX_SOUND_BYTES, MAX_SOUND_NAME, MAX_SOUNDS_PER_SPACE } from '@shared/sounds';
import { encodeWav, isWhole, maxCutSeconds, wavSize, type Selection } from '@shared/trim';
import { Check, DoorOpen, Keyboard, Music2, Play, Square, Trash2, Upload, Volume2, X } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { assignKeybind, formatKeybind, takenNote, type KeybindTarget } from '../lib/keybinds';
import { SOUND_GAIN_RANGE } from '../lib/settings';
import { openSound, SOUNDBOARD_VOLUME_KEY } from '../lib/soundboard';
import { useKeybindRecorder } from '../lib/useKeybindRecorder';
import { useRealtime } from '../state/realtime';
import { useSettings } from '../state/settings';
import { fieldClass, Modal } from './Modal';
import { SoundTrimmer } from './SoundTrimmer';

/** O alvo da gravação quando o atalho é o de parar os sons (nenhum som tem esse id). */
const STOP_TARGET = ':parar';

/** Preferência só deste computador (o volume do quadro). */
function usePref<T>(key: string, fallback: T): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : (JSON.parse(raw) as T);
    } catch {
      return fallback;
    }
  });
  return [
    value,
    (next) => {
      setValue(next);
      try {
        localStorage.setItem(key, JSON.stringify(next));
      } catch {
        // sem armazenamento: vale só até fechar
      }
    },
  ];
}

const nameFromFile = (file: File) => cleanSoundName(file.name.replace(/\.[^.]+$/, '')) ?? '';

/** O quadro de som do espaço: um clique toca o som para a chamada toda, pelo seu microfone. */
export function SoundboardDialog({ onClose }: { onClose: () => void }) {
  const { state, actions } = useRealtime();
  const spaceId = state.snapshot?.space.id;
  const clips = spaceId ? (state.sounds[spaceId] ?? []) : [];
  const inCall = Boolean(state.myVoice.channelId);
  const deafened = state.myVoice.deafened;
  const [volume, setVolume] = usePref(SOUNDBOARD_VOLUME_KEY, 0.8);
  const [error, setError] = useState<string | null>(null);
  /** Aviso de que um atalho mudou de dono. */
  const [note, setNote] = useState<string | null>(null);
  const { settings, update } = useSettings();
  const binds = settings.soundKeybinds;
  const gains = settings.soundVolumes;
  const entrance = spaceId ? settings.entranceSounds[spaceId] : undefined;
  /** O som cujo volume está sendo ajustado agora. */
  const [adjusting, setAdjusting] = useState<string | null>(null);
  /** O som cujo atalho está sendo gravado agora (ou `STOP_TARGET`). */
  const [target, setTarget] = useState<string | null>(null);
  const stopBind = settings.keybinds.stopSounds;

  useEffect(() => {
    if (spaceId) void actions.loadSounds(spaceId).then(setError);
  }, [actions, spaceId]);

  /** Grava (ou tira, com `null`) o atalho de um som, ou o de parar os sons (`STOP_TARGET`). */
  function setBind(clipId: string, keys: string[] | null) {
    const target: KeybindTarget = clipId === STOP_TARGET ? { action: 'stopSounds' } : { sound: clipId };
    // Se a combinação já era de outro atalho, ela muda de dono sem perguntar; o aviso só diz de quem saiu.
    const { taken } = assignKeybind(settings, target, keys);
    const soundName = (id: string) => Object.values(state.sounds).flat().find((clip) => clip.id === id)?.name;
    setError(null);
    setNote(keys ? takenNote(keys, taken, soundName) : null);
    update((s) => {
      const { keybinds, soundKeybinds } = assignKeybind(s, target, keys);
      return { ...s, keybinds, soundKeybinds };
    });
  }

  const recorder = useKeybindRecorder((keys) => target && setBind(target, keys), setError);
  const recordingStop = recorder.recording && target === STOP_TARGET;

  /** Começa a gravar o atalho de um som (ou o de parar); no mesmo alvo, cancela. */
  function record(id: string) {
    setError(null);
    setNote(null);
    if (recorder.recording && target === id) return recorder.setRecording(false);
    setTarget(id);
    recorder.setRecording(true);
  }

  async function play(clip: SoundClip) {
    setError(null);
    setError(await actions.playSound(clip, volume * (gains[clip.id] ?? 1)));
  }

  function setGain(clipId: string, gain: number) {
    update((s) => {
      const next = { ...s.soundVolumes };
      if (gain === 1) delete next[clipId];
      else next[clipId] = gain;
      return { ...s, soundVolumes: next };
    });
  }

  /** Escolhe (ou tira, no mesmo) o som que toca quando você entra numa chamada deste espaço. */
  function toggleEntrance(clipId: string) {
    if (!spaceId) return;
    update((s) => {
      const next = { ...s.entranceSounds };
      if (next[spaceId] === clipId) delete next[spaceId];
      else next[spaceId] = clipId;
      return { ...s, entranceSounds: next };
    });
  }

  /** O som saiu do quadro: o atalho e o volume dele não servem mais. */
  function forget(clipId: string) {
    update((s) => {
      const keybinds = { ...s.soundKeybinds };
      const volumes = { ...s.soundVolumes };
      delete keybinds[clipId];
      delete volumes[clipId];
      const entranceSounds = Object.fromEntries(Object.entries(s.entranceSounds).filter(([, id]) => id !== clipId));
      return { ...s, soundKeybinds: keybinds, soundVolumes: volumes, entranceSounds };
    });
  }

  return (
    <Modal title="Quadro de som" description="Um clique toca o som para todo mundo na chamada." onClose={onClose}>
      {!inCall && <p className="mb-3 rounded-md bg-rail px-3 py-2 text-sm text-muted">Entre em uma chamada para tocar os sons.</p>}
      {inCall && deafened && <p className="mb-3 rounded-md bg-rail px-3 py-2 text-sm text-muted">Ative o som para tocar os sons.</p>}

      {clips.length === 0 ? (
        <p className="rounded-md bg-rail px-3 py-6 text-center text-sm text-muted">Nenhum som ainda. Acrescente o primeiro abaixo.</p>
      ) : (
          <ul className="grid max-h-64 grid-cols-3 gap-2 overflow-y-auto">
            {clips.map((clip) => (
              <ClipButton
                key={clip.id}
                clip={clip}
                disabled={!inCall || deafened}
                mine={clip.uploaderId === state.me?.id}
                onPlay={() => void play(clip)}
                bind={binds[clip.id] ?? null}
                recording={recorder.recording && target === clip.id}
                held={recorder.held}
                onRecord={() => record(clip.id)}
                onClearBind={() => setBind(clip.id, null)}
                onForget={() => forget(clip.id)}
                entrance={entrance === clip.id}
                onEntrance={() => toggleEntrance(clip.id)}
                gain={gains[clip.id] ?? 1}
                adjusting={adjusting === clip.id}
                onAdjust={() => setAdjusting((current) => (current === clip.id ? null : clip.id))}
                onGain={(gain) => setGain(clip.id, gain)}
              />
            ))}
          </ul>
      )}
      {clips.length > 0 && (
        <p className="mt-2 text-xs text-faint">
          Em cada som, o ícone de teclado cria um atalho para tocá-lo sem abrir o quadro, o de volume acerta o quanto ele toca e a porta faz dele o seu som de entrada: toca
          para todos quando você entra numa chamada (até 6 segundos). Tudo isso vale só neste aparelho.
        </p>
      )}

      <div className="mt-4 flex items-center gap-3">
        <label htmlFor="sound-volume" className="shrink-0 text-xs font-semibold tracking-wide text-muted uppercase">
          Volume
        </label>
        <input
          id="sound-volume"
          type="range"
          min={0.1}
          max={1}
          step={0.05}
          value={volume}
          onChange={(e) => setVolume(Number(e.target.value))}
          className="min-w-0 flex-1 accent-[var(--color-accent)]"
        />
        <button
          type="button"
          onClick={actions.stopSounds}
          disabled={!inCall}
          className="flex shrink-0 items-center gap-1 rounded-md bg-elevated px-2.5 py-1.5 text-sm font-medium text-muted hover:bg-hover hover:text-fg disabled:opacity-50"
        >
          <Square size={13} aria-hidden /> Parar
        </button>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
        <span className="text-muted">Atalho para parar:</span>
        <span
          aria-live="polite"
          className={`rounded-md px-2 py-1 text-xs font-semibold ${
            recordingStop ? 'bg-accent/20 text-accent-text ring-2 ring-accent' : stopBind ? 'bg-rail text-fg' : 'bg-rail text-faint'
          }`}
        >
          {recordingStop ? (recorder.held.length ? formatKeybind(recorder.held) : 'Aperte as teclas…') : stopBind ? formatKeybind(stopBind) : 'Sem atalho'}
        </span>
        <button
          type="button"
          onClick={() => record(STOP_TARGET)}
          aria-label={`${recordingStop ? 'Cancelar o atalho' : stopBind ? 'Mudar o atalho' : 'Dar um atalho'} para parar os sons`}
          className="rounded-md bg-elevated px-2.5 py-1 font-medium text-muted hover:bg-hover hover:text-fg"
        >
          {recordingStop ? 'Cancelar' : stopBind ? 'Mudar' : 'Gravar'}
        </button>
        {stopBind && !recordingStop && (
          <button
            type="button"
            onClick={() => setBind(STOP_TARGET, null)}
            aria-label="Remover o atalho para parar os sons"
            title="Remover o atalho"
            className="rounded-md p-1 text-muted hover:bg-hover hover:text-fg"
          >
            <X size={14} />
          </button>
        )}
      </div>

      {note && (
        <p role="status" className="mt-3 text-sm text-muted">
          {note}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-3 text-sm text-dnd">
          {error}
        </p>
      )}

      {spaceId && clips.length < MAX_SOUNDS_PER_SPACE ? (
        <AddSound spaceId={spaceId} />
      ) : (
        <p className="mt-4 text-xs text-faint">O quadro está cheio ({MAX_SOUNDS_PER_SPACE} sons). Remova algum para acrescentar outro.</p>
      )}

      <div className="mt-5 flex justify-end">
        <button type="button" onClick={onClose} className="rounded-md px-4 py-2 text-sm font-medium text-muted hover:text-fg">
          Fechar
        </button>
      </div>
    </Modal>
  );
}

function ClipButton({
  clip,
  disabled,
  mine,
  onPlay,
  bind,
  recording,
  held,
  onRecord,
  onClearBind,
  onForget,
  entrance,
  onEntrance,
  gain,
  adjusting,
  onAdjust,
  onGain,
}: {
  clip: SoundClip;
  disabled: boolean;
  mine: boolean;
  onPlay: () => void;
  /** O atalho deste som, se tem. */
  bind: string[] | null;
  /** Está gravando o atalho deste som agora. */
  recording: boolean;
  /** As teclas que estão apertadas durante a gravação. */
  held: string[];
  onRecord: () => void;
  onClearBind: () => void;
  /** O som foi removido do quadro. */
  onForget: () => void;
  /** É o seu som de entrada neste espaço. */
  entrance: boolean;
  onEntrance: () => void;
  /** O volume deste som (1 = como veio). */
  gain: number;
  /** Está ajustando o volume deste som agora. */
  adjusting: boolean;
  onAdjust: () => void;
  onGain: (gain: number) => void;
}) {
  const { actions } = useRealtime();
  const [removing, setRemoving] = useState(false);
  const iconButton = 'rounded p-1 text-faint hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-accent';
  return (
    <li className="group relative">
      {adjusting ? (
        <div className="flex h-16 w-full flex-col justify-center gap-1 rounded-md bg-accent/20 px-2 ring-2 ring-accent">
          <span className="truncate pr-6 text-xs font-medium">{clip.name}</span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={onPlay}
              disabled={disabled}
              aria-label={`Ouvir o som ${clip.name}`}
              title="Ouvir com este volume"
              className="shrink-0 rounded p-0.5 hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Play size={12} />
            </button>
            <input
              type="range"
              min={SOUND_GAIN_RANGE.min * 100}
              max={SOUND_GAIN_RANGE.max * 100}
              step={5}
              value={Math.round(gain * 100)}
              onChange={(e) => onGain(Number(e.target.value) / 100)}
              aria-label={`Volume do som ${clip.name}`}
              className="min-w-0 flex-1 accent-[var(--color-accent)]"
            />
            <span className="w-9 shrink-0 text-right text-[10px] tabular-nums">{Math.round(gain * 100)}%</span>
          </div>
        </div>
      ) : (
        <button
          type="button"
          onClick={onPlay}
          disabled={disabled}
          title={bind ? `${clip.name} (atalho: ${formatKeybind(bind)})` : clip.name}
          className={`flex h-16 w-full flex-col items-center justify-center gap-0.5 rounded-md bg-rail px-1 text-center hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50 ${
            recording ? 'bg-accent/20 ring-2 ring-accent' : ''
          }`}
        >
          {clip.emoji ? <span className="text-xl leading-none">{clip.emoji}</span> : <Music2 size={18} className="text-muted" aria-hidden />}
          <span className="w-full truncate text-xs font-medium">{recording ? (held.length ? formatKeybind(held) : 'Aperte as teclas…') : clip.name}</span>
          {(bind || gain !== 1 || entrance) && !recording && (
            <span className="flex items-center gap-1">
              {entrance && (
                <span className="flex items-center rounded bg-black/30 px-1.5 py-0.5 text-accent-text" title="Seu som de entrada">
                  <DoorOpen size={12} aria-hidden />
                </span>
              )}
              {bind && (
                <span className="flex items-center gap-1 rounded bg-black/30 px-1.5 text-[10px] leading-4 font-semibold text-muted">
                  <Keyboard size={10} aria-hidden />
                  {formatKeybind(bind)}
                </span>
              )}
              {gain !== 1 && (
                <span className="flex items-center gap-0.5 rounded bg-black/30 px-1.5 text-[10px] leading-4 font-semibold text-muted">
                  <Volume2 size={10} aria-hidden />
                  {Math.round(gain * 100)}%
                </span>
              )}
            </span>
          )}
        </button>
      )}
      <div className={`absolute top-0.5 right-0.5 flex rounded ${adjusting ? '' : 'bg-elevated opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 touch:opacity-100'}`}>
        <button
          type="button"
          onClick={onAdjust}
          aria-label={`${adjusting ? 'Fechar o volume' : 'Ajustar o volume'} do som ${clip.name}`}
          title={adjusting ? 'Pronto' : 'Ajustar o volume deste som'}
          className={iconButton}
        >
          {adjusting ? <Check size={12} /> : <Volume2 size={12} />}
        </button>
        {!adjusting && (
          <>
            <button
              type="button"
              onClick={onRecord}
              aria-label={`${recording ? 'Cancelar o atalho' : bind ? 'Mudar o atalho' : 'Dar um atalho'} do som ${clip.name}`}
              title={recording ? 'Cancelar' : bind ? 'Mudar o atalho' : 'Dar um atalho'}
              className={iconButton}
            >
              <Keyboard size={12} />
            </button>
            <button
              type="button"
              onClick={onEntrance}
              aria-pressed={entrance}
              aria-label={`Usar ${clip.name} como som de entrada`}
              title={entrance ? 'Deixar de ser o seu som de entrada' : 'Usar como som de entrada'}
              className={`${iconButton} ${entrance ? 'text-accent-text' : ''}`}
            >
              <DoorOpen size={12} />
            </button>
            {bind && !recording && (
              <button type="button" onClick={onClearBind} aria-label={`Remover o atalho do som ${clip.name}`} title="Remover o atalho" className={iconButton}>
                <X size={12} />
              </button>
            )}
            {mine && (
              <button
                type="button"
                disabled={removing}
                onClick={() => {
                  setRemoving(true);
                  void actions
                    .removeSound(clip.id)
                    .then((problem) => {
                      if (!problem) onForget();
                    })
                    .finally(() => setRemoving(false));
                }}
                aria-label={`Remover o som ${clip.name}`}
                title="Remover"
                className="rounded p-1 text-faint hover:bg-dnd/20 hover:text-dnd focus-visible:outline-2 focus-visible:outline-accent"
              >
                <Trash2 size={12} />
              </button>
            )}
          </>
        )}
      </div>
    </li>
  );
}

function AddSound({ spaceId }: { spaceId: string }) {
  const { actions } = useRealtime();
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState('');
  const [emoji, setEmoji] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** O áudio já aberto e o trecho escolhido dele. */
  const [source, setSource] = useState<{ buffer: AudioBuffer; selection: Selection } | null>(null);
  /** O último arquivo escolhido: um anterior que termine de abrir depois não vale. */
  const latest = useRef<File | null>(null);

  const cleanName = cleanSoundName(name);
  const cleanEmoji = cleanSoundEmoji(emoji);

  /** Com o trecho menor que o áudio, vai um WAV só do trecho; com o áudio todo, o arquivo como veio. */
  const cut = source !== null && !isWhole(source.selection, source.buffer.duration);
  const size = source && cut ? wavSize(source.selection, source.buffer.sampleRate, source.buffer.numberOfChannels) : (file?.size ?? 0);
  const tooBig = source !== null && size > MAX_SOUND_BYTES;
  const longestCut = source ? Math.floor(maxCutSeconds(MAX_SOUND_BYTES, source.buffer.sampleRate, source.buffer.numberOfChannels)) : 0;

  function pick(picked: File | null) {
    latest.current = picked;
    setError(null);
    setFile(picked);
    setSource(null);
    if (!picked) return;
    if (!name) setName(nameFromFile(picked));
    openSound(picked).then(
      (buffer) => {
        if (latest.current === picked) setSource({ buffer, selection: { start: 0, end: buffer.duration } });
      },
      (problem: unknown) => {
        if (latest.current !== picked) return;
        setFile(null);
        setError(problem instanceof Error ? problem.message : 'Não foi possível abrir o áudio.');
      },
    );
  }

  /** O que vai ser enviado. */
  function chosen(original: File): File {
    if (!source || !cut) return original;
    const { buffer, selection } = source;
    const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
    return new File([encodeWav(channels, buffer.sampleRate, selection)], 'trecho.wav', { type: 'audio/wav' });
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!file || !source || !cleanName || busy || tooBig) return;
    setBusy(true);
    const err = await actions.addSound(spaceId, chosen(file), cleanName, cleanEmoji);
    setBusy(false);
    if (err) return setError(err);
    setFile(null);
    setSource(null);
    setName('');
    setEmoji('');
    setError(null);
  }

  return (
    <form onSubmit={submit} className="mt-4 border-t border-line pt-4">
      <p className="text-xs font-semibold tracking-wide text-muted uppercase">Acrescentar um som</p>
      <div className="mt-2 flex items-center gap-2">
        <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md bg-rail px-3 py-2 text-sm hover:bg-hover">
          <Upload size={15} className="shrink-0 text-muted" aria-hidden />
          <span className="truncate">{file ? file.name : 'Escolher áudio (MP3, OGG, WAV…)'}</span>
          <input
            type="file"
            accept="audio/*,.mp3,.ogg,.wav,.m4a,.webm"
            hidden
            onChange={(e) => {
              const picked = e.target.files?.[0] ?? null;
              e.target.value = '';
              pick(picked);
            }}
          />
        </label>
      </div>
      {file && !source && <p className="mt-2 text-sm text-muted">Abrindo o áudio…</p>}
      {source && (
        <>
          <SoundTrimmer
            key={file?.name}
            buffer={source.buffer}
            selection={source.selection}
            onChange={(selection) => setSource({ buffer: source.buffer, selection })}
          />
          {tooBig && (
            <p className="mt-2 text-sm text-idle">
              {cut ? 'Esse trecho passa do tamanho máximo.' : `O arquivo passa de ${MAX_SOUND_BYTES / 1024 / 1024} MB.`} Cortado, um som pode ter até{' '}
              {longestCut} segundos.
            </p>
          )}
        </>
      )}
      {file && (
        <div className="mt-2 flex gap-2">
          <input
            value={emoji}
            onChange={(e) => setEmoji(e.target.value)}
            aria-label="Emoji (opcional)"
            placeholder="😀"
            maxLength={16}
            className="w-14 rounded-md bg-rail px-2 py-2 text-center text-fg outline-none placeholder:text-faint focus:ring-2 focus:ring-accent"
          />
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            aria-label="Nome do som"
            placeholder="Nome do som"
            maxLength={MAX_SOUND_NAME}
            className={`${fieldClass} mt-0 min-w-0 flex-1 py-2`}
          />
          <button
            type="submit"
            disabled={!cleanName || !source || tooBig || busy}
            className="shrink-0 rounded-md bg-accent px-4 py-2 text-sm font-semibold text-white hover:bg-accent-strong disabled:opacity-50"
          >
            {busy ? 'Enviando…' : 'Acrescentar'}
          </button>
        </div>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-dnd">
          {error}
        </p>
      )}
    </form>
  );
}
