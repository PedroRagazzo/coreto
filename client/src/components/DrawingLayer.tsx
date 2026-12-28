import type { Id } from '@shared/models';
import { containRect, DRAW_FLUSH_MS, MAX_DRAW_POINTS, STROKE_HOLD_MS, strokeOpacity, type Stroke } from '@shared/stream-drawing';
import { useEffect, useRef, type PointerEvent, type RefObject } from 'react';
import { drawingsOn } from '../lib/stream-drawings';
import { useElementSize } from '../lib/useElementSize';
import { useRealtime } from '../state/realtime';
import { displayNameOf } from '../state/selectors';

/** Movimento menor que isto (em fração da imagem) não vira ponto novo. */
const MIN_STEP = 0.002;

/**
 * Os desenhos por cima de uma transmissão, exatamente em cima da imagem (sem as faixas pretas). Com `drawing`, o mouse, a
 * caneta ou o dedo risca; sem, os cliques passam direto. Cada pessoa risca com a cor dela e o nome aparece na ponta do traço.
 */
export function DrawingLayer({
  streamerId,
  boxRef,
  image,
  drawing,
}: {
  streamerId: Id;
  boxRef: RefObject<HTMLElement | null>;
  image: { width: number; height: number };
  drawing: boolean;
}) {
  const { state, actions } = useRealtime();
  const box = useElementSize(boxRef);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rect = box && containRect(box, image);
  const width = Math.round(rect?.width ?? 0);
  const height = Math.round(rect?.height ?? 0);

  const describe = (from: Id) => ({
    color: state.users[from]?.avatarColor ?? '#ffffff',
    name: from === state.me?.id ? null : displayNameOf(state.snapshot, state.users, from),
  });
  const describeRef = useRef(describe);
  describeRef.current = describe;

  // Só redesenha quando chega traço novo ou enquanto algum está sumindo: parado, não gasta nada.
  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx || !width || !height) return;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const board = drawingsOn(streamerId);
    let frame = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      clearTimeout(timer);
      frame ||= requestAnimationFrame(paint);
    };
    const paint = () => {
      frame = 0;
      const now = Date.now();
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.clearRect(0, 0, width, height);
      const strokes = board.visible(now);
      for (const stroke of strokes) {
        ctx.globalAlpha = strokeOpacity(stroke, now);
        paintStroke(ctx, stroke, width, height, describeRef.current(stroke.from));
      }
      if (strokes.length === 0) return;
      const wait = Math.min(...strokes.map((s) => s.at)) + STROKE_HOLD_MS - now;
      if (wait > 0) timer = setTimeout(schedule, wait);
      else schedule();
    };
    const stop = board.subscribe(schedule);
    schedule();
    return () => {
      stop();
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [streamerId, width, height]);

  /** O traço que está sendo feito agora e os pontos que ainda não foram mandados. */
  const current = useRef<{ stroke: number; pointer: number; last: [number, number]; pending: number[] } | null>(null);
  const flushTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const flush = () => {
    clearTimeout(flushTimer.current);
    flushTimer.current = undefined;
    const now = current.current;
    if (!now) return;
    while (now.pending.length > 0) {
      actions.drawOnStream(streamerId, { stroke: now.stroke, points: now.pending.splice(0, MAX_DRAW_POINTS * 2) });
    }
  };
  useEffect(() => () => clearTimeout(flushTimer.current), []);

  const pointAt = (e: PointerEvent<HTMLCanvasElement>): [number, number] => {
    const area = e.currentTarget.getBoundingClientRect();
    const part = (value: number, size: number) => Math.round(Math.min(1, Math.max(0, value / size)) * 10_000) / 10_000;
    return [part(e.clientX - area.left, area.width), part(e.clientY - area.top, area.height)];
  };
  const push = (point: [number, number]) => {
    const now = current.current;
    if (!now) return;
    now.last = point;
    now.pending.push(...point);
    flushTimer.current ??= setTimeout(flush, DRAW_FLUSH_MS);
  };
  const finish = (e: PointerEvent<HTMLCanvasElement>) => {
    if (current.current?.pointer !== e.pointerId) return;
    flush();
    current.current = null;
  };

  return (
    <canvas
      ref={canvasRef}
      data-drawings
      aria-hidden
      onPointerDown={(e) => {
        if (!drawing || e.button !== 0 || current.current) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        const point = pointAt(e);
        // O relógio como número: recarregar a página não continua um traço de antes.
        current.current = { stroke: Date.now(), pointer: e.pointerId, last: point, pending: [] };
        push(point);
      }}
      onPointerMove={(e) => {
        const now = current.current;
        if (now?.pointer !== e.pointerId) return;
        const point = pointAt(e);
        if (Math.hypot(point[0] - now.last[0], point[1] - now.last[1]) >= MIN_STEP) push(point);
      }}
      onPointerUp={finish}
      onPointerCancel={finish}
      style={{ left: rect?.left, top: rect?.top, width, height }}
      className={`absolute ${drawing ? 'cursor-crosshair touch-none' : 'pointer-events-none'}`}
    />
  );
}

function paintStroke(ctx: CanvasRenderingContext2D, stroke: Stroke, width: number, height: number, who: { color: string; name: string | null }) {
  const { points } = stroke;
  const line = Math.max(2, width / 250);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(points[0]! * width, points[1]! * height);
  // Um clique só também vale: a linha de tamanho zero, com a ponta redonda, é um ponto.
  if (points.length === 2) ctx.lineTo(points[0]! * width, points[1]! * height);
  for (let i = 2; i < points.length; i += 2) ctx.lineTo(points[i]! * width, points[i + 1]! * height);
  // O contorno escuro deixa o traço à vista em qualquer fundo.
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.6)';
  ctx.lineWidth = line + 3;
  ctx.stroke();
  ctx.strokeStyle = who.color;
  ctx.lineWidth = line;
  ctx.stroke();
  if (!who.name || width < 400) return;
  ctx.font = '600 13px sans-serif';
  const x = Math.min(points[points.length - 2]! * width + 10, width - ctx.measureText(who.name).width - 6);
  const y = Math.max(points[points.length - 1]! * height - 8, 16);
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.75)';
  ctx.lineWidth = 3;
  ctx.strokeText(who.name, x, y);
  ctx.fillStyle = '#ffffff';
  ctx.fillText(who.name, x, y);
}
