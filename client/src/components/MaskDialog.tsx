import type { Id } from '@shared/models';
import { MAX_MASK_DAYS } from '@shared/mask';
import { useState, type FormEvent } from 'react';
import { useRealtime } from '../state/realtime';
import { DialogActions, fieldClass, labelClass, Modal } from './Modal';

const DAY_MS = 24 * 60 * 60_000;
const PRESETS = [1, 3, 7, 15, 30];

const dateTime = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' });

/** O valor que o campo `datetime-local` entende, no horário deste computador. */
function toField(time: number): string {
  const local = new Date(time - new Date(time).getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

interface MaskDialogProps {
  userId: Id;
  name: string;
  onClose: () => void;
}

/** Só o administrador geral chega aqui: liga, muda o prazo ou tira a máscara de uma conta. */
export function MaskDialog({ userId, name, onClose }: MaskDialogProps) {
  const { state, actions } = useRealtime();
  const current = state.masks[userId];
  const [until, setUntil] = useState(() => toField(current ? Date.parse(current.until) : Date.now() + 7 * DAY_MS));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function apply(value: string | null) {
    if (busy) return;
    setBusy(true);
    const err = await actions.setMask(userId, value);
    setBusy(false);
    if (err) setError(err);
    else onClose();
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    const time = new Date(until).getTime();
    if (!Number.isFinite(time)) return setError('Escolha até quando a máscara vale.');
    void apply(new Date(time).toISOString());
  }

  return (
    <Modal title="Máscara da conta" onClose={onClose}>
      <form onSubmit={submit}>
        <p className="text-muted">
          Com a máscara, <strong className="text-fg">{name}</strong> vê o Coreto parado: ninguém online, salas de voz vazias e
          nenhuma mensagem nova. Se entrar numa chamada, fica sem ninguém e não aparece para os outros. A página dessa conta
          recarrega ao ligar ou tirar.
        </p>
        {current && (
          <p className="mt-3 text-sm font-semibold text-idle">Ligada até {dateTime.format(new Date(current.until))}.</p>
        )}
        <label htmlFor="mask-until" className={`${labelClass} mt-5`}>
          Vale até (no máximo {MAX_MASK_DAYS} dias)
        </label>
        <input
          id="mask-until"
          data-autofocus
          type="datetime-local"
          value={until}
          onChange={(e) => setUntil(e.target.value)}
          className={fieldClass}
        />
        <div className="mt-2 flex flex-wrap gap-2">
          {PRESETS.map((days) => (
            <button
              key={days}
              type="button"
              onClick={() => setUntil(toField(Date.now() + days * DAY_MS))}
              className="rounded-md bg-rail px-3 py-1.5 text-sm text-muted hover:bg-hover hover:text-fg"
            >
              {days === 1 ? '1 dia' : `${days} dias`}
            </button>
          ))}
        </div>
        {error && (
          <p role="alert" className="mt-3 text-sm text-dnd">
            {error}
          </p>
        )}
        <DialogActions
          onCancel={onClose}
          submitLabel={current ? 'Mudar o prazo' : 'Ligar máscara'}
          disabled={busy}
          leading={
            current && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void apply(null)}
                className="rounded-md px-3 py-2 text-sm font-semibold text-accent hover:bg-hover disabled:opacity-50"
              >
                Tirar a máscara
              </button>
            )
          }
        />
      </form>
    </Modal>
  );
}
