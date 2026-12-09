// Escolher o trecho de um áudio antes de mandar para o quadro de som: a onda com um marcador em cada ponta, os tempos para
// digitar e um botão para ouvir só o trecho (neste aparelho; a chamada não ouve).

import { formatTime, isWhole, moveEdge, parseTime, peaks, type Selection } from '@shared/trim';
import { Play, Square } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { readSoundboardVolume } from '../lib/soundboard';
import { useSettings } from '../state/settings';

/** Em quantas barras a onda é desenhada. */
const BARS = 150;
const EDGE_NAMES = { start: 'Início', end: 'Fim' } as const;
type Edge = keyof Selection;

/** Quanto as setas do teclado andam: um décimo de segundo, ou um segundo com Shift. */
const step = (e: KeyboardEvent) => (e.shiftKey ? 1 : 0.1);

export function SoundTrimmer({
  buffer,
  selection,
  onChange,
}: {
  buffer: AudioBuffer;
  selection: Selection;
  onChange: (selection: Selection) => void;
}) {
  const { duration } = buffer;
  const { settings } = useSettings();
  const wave = useRef<HTMLDivElement>(null);
  /** A ponta que está sendo arrastada. */
  const dragging = useRef<Edge | null>(null);
  /** Onde está a escuta do trecho, em segundos; `null` parada. */
  const [playhead, setPlayhead] = useState<number | null>(null);
  const stopRef = useRef<(() => void) | null>(null);

  const bars = useMemo(
    () => peaks(Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i)), BARS),
    [buffer],
  );
  const percent = (seconds: number) => `${(seconds / duration) * 100}%`;
  const move = (edge: Edge, value: number) => onChange(moveEdge(selection, edge, value, duration));

  // Mexer no trecho (ou fechar o quadro) para a escuta.
  useEffect(() => () => stopRef.current?.(), [buffer, selection.start, selection.end]);

  function play() {
    const context = new AudioContext() as AudioContext & { setSinkId?: (id: string) => Promise<void> };
    if (settings.voice.outputDeviceId) void context.setSinkId?.(settings.voice.outputDeviceId).catch(() => {});
    const source = context.createBufferSource();
    const gain = context.createGain();
    source.buffer = buffer;
    gain.gain.value = readSoundboardVolume();
    source.connect(gain).connect(context.destination);
    const began = context.currentTime;
    let frame = 0;
    const tick = () => {
      setPlayhead(Math.min(selection.end, selection.start + context.currentTime - began));
      frame = requestAnimationFrame(tick);
    };
    const stop = () => {
      if (stopRef.current !== stop) return;
      stopRef.current = null;
      cancelAnimationFrame(frame);
      source.onended = null;
      source.stop();
      void context.close();
      setPlayhead(null);
    };
    stopRef.current = stop;
    source.onended = stop;
    source.start(0, selection.start, selection.end - selection.start);
    tick();
  }

  const timeAt = (e: PointerEvent) => {
    const box = wave.current!.getBoundingClientRect();
    return ((e.clientX - box.left) / box.width) * duration;
  };

  function grab(e: PointerEvent) {
    const at = timeAt(e);
    // Um clique na onda puxa a ponta mais próxima.
    dragging.current = Math.abs(at - selection.start) <= Math.abs(at - selection.end) ? 'start' : 'end';
    e.currentTarget.setPointerCapture(e.pointerId);
    move(dragging.current, at);
  }

  function handleKey(edge: Edge, e: KeyboardEvent) {
    const to = {
      ArrowLeft: selection[edge] - step(e),
      ArrowDown: selection[edge] - step(e),
      ArrowRight: selection[edge] + step(e),
      ArrowUp: selection[edge] + step(e),
      Home: 0,
      End: duration,
    }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    move(edge, to);
  }

  return (
    <div className="mt-3">
      <div
        ref={wave}
        onPointerDown={grab}
        onPointerMove={(e) => dragging.current && move(dragging.current, timeAt(e))}
        onPointerUp={() => (dragging.current = null)}
        onPointerCancel={() => (dragging.current = null)}
        className="relative mx-1.5 h-16 cursor-ew-resize touch-none rounded-md bg-rail select-none"
      >
        <svg viewBox={`0 0 ${BARS} 100`} preserveAspectRatio="none" className="absolute inset-0 h-full w-full" aria-hidden>
          {bars.map((peak, i) => {
            const at = ((i + 0.5) / BARS) * duration;
            const height = Math.max(2, peak * 92);
            return (
              <rect
                key={i}
                x={i + 0.15}
                width={0.7}
                y={(100 - height) / 2}
                height={height}
                className={at >= selection.start && at <= selection.end ? 'fill-accent-text' : 'fill-faint/40'}
              />
            );
          })}
        </svg>
        <div
          className="pointer-events-none absolute inset-y-0 bg-accent/20"
          style={{ left: percent(selection.start), width: percent(selection.end - selection.start) }}
        />
        {playhead !== null && <div className="pointer-events-none absolute inset-y-0 w-px bg-fg" style={{ left: percent(playhead) }} />}
        {(['start', 'end'] as const).map((edge) => (
          <div
            key={edge}
            role="slider"
            tabIndex={0}
            aria-label={`${EDGE_NAMES[edge]} do trecho`}
            aria-valuemin={0}
            aria-valuemax={Math.round(duration * 10) / 10}
            aria-valuenow={Math.round(selection[edge] * 10) / 10}
            aria-valuetext={formatTime(selection[edge])}
            onKeyDown={(e) => handleKey(edge, e)}
            className="absolute inset-y-0 -ml-1.5 w-3 rounded-sm border-x border-black/40 bg-accent-text focus-visible:outline-2 focus-visible:outline-fg"
            style={{ left: percent(selection[edge]) }}
          />
        ))}
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
        {(['start', 'end'] as const).map((edge) => (
          <TimeField key={edge} label={EDGE_NAMES[edge]} value={selection[edge]} onCommit={(value) => move(edge, value)} />
        ))}
        <button
          type="button"
          onClick={playhead === null ? play : () => stopRef.current?.()}
          className="flex items-center gap-1 rounded-md bg-elevated px-2.5 py-1.5 font-medium text-muted hover:bg-hover hover:text-fg"
        >
          {playhead === null ? <Play size={13} aria-hidden /> : <Square size={13} aria-hidden />}
          {playhead === null ? 'Ouvir o trecho' : 'Parar a escuta'}
        </button>
      </div>
      <p className="mt-1 text-xs text-faint">
        {isWhole(selection, duration) ? (
          <>Vai o áudio todo ({formatTime(duration)}). Para cortar, arraste as pontas ou digite os tempos.</>
        ) : (
          <>
            Vai só o trecho escolhido: {(selection.end - selection.start).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} s.{' '}
            <button type="button" onClick={() => onChange({ start: 0, end: duration })} className="underline hover:text-fg">
              Usar o áudio todo
            </button>
          </>
        )}
      </p>
    </div>
  );
}

/** Um tempo que dá para digitar (`1:23.4` ou só segundos); as setas andam um décimo. */
function TimeField({ label, value, onCommit }: { label: string; value: number; onCommit: (value: number) => void }) {
  /** O que está sendo digitado; `null` mostra o valor atual. */
  const [draft, setDraft] = useState<string | null>(null);

  function commit() {
    if (draft === null) return;
    const seconds = parseTime(draft);
    setDraft(null);
    if (seconds !== null) onCommit(seconds);
  }

  return (
    <label className="flex items-center gap-1.5 text-muted">
      {label}
      <input
        value={draft ?? formatTime(value)}
        inputMode="decimal"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            // Enter só confirma o tempo; não envia o som.
            e.preventDefault();
            commit();
          } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault();
            setDraft(null);
            onCommit(value + (e.key === 'ArrowUp' ? step(e) : -step(e)));
          }
        }}
        className="w-18 rounded-md bg-rail px-2 py-1 text-center tabular-nums text-fg outline-none focus:ring-2 focus:ring-accent"
      />
    </label>
  );
}
