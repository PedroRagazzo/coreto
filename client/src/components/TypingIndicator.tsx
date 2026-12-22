import type { Id } from '@shared/models';
import { useEffect, useState } from 'react';
import { useRealtime } from '../state/realtime';
import { displayNameOf } from '../state/selectors';

/** Redesenha quando o próximo aviso expirar, para ele sumir sozinho; sem ninguém digitando, nenhum temporizador. */
function useRedrawAt(at: number | null): void {
  const [, setExpired] = useState(0);
  useEffect(() => {
    if (at === null) return;
    const timer = setTimeout(() => setExpired((n) => n + 1), Math.max(0, at - Date.now()) + 20);
    return () => clearTimeout(timer);
  }, [at]);
}

export function TypingIndicator({ channelId }: { channelId: Id }) {
  const { state } = useRealtime();
  const now = Date.now();
  const active = Object.entries(state.typing[channelId] ?? {}).filter(([userId, until]) => until > now && userId !== state.me?.id);
  useRedrawAt(active.length > 0 ? Math.min(...active.map(([, until]) => until)) : null);
  const typists = active.map(([userId]) => displayNameOf(state.snapshot, state.users, userId));

  let text = '';
  if (typists.length === 1) text = `${typists[0]} está digitando…`;
  else if (typists.length === 2) text = `${typists[0]} e ${typists[1]} estão digitando…`;
  else if (typists.length > 2) text = 'Várias pessoas estão digitando…';

  // Altura fixa: o campo de mensagem não pula quando o aviso aparece.
  return (
    <div aria-live="polite" className="h-6 truncate px-4 text-xs leading-6 text-muted">
      {text && <span className="font-medium">{text}</span>}
    </div>
  );
}
