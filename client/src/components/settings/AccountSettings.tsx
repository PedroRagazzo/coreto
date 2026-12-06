import { isValidPin } from '@shared/names';
import { useState, type FormEvent } from 'react';
import { useRealtime } from '../../state/realtime';
import { SettingsGroup } from './SettingsModal';

/** Trocar o PIN e sair da conta. */
export function AccountSettings() {
  return (
    <>
      <PinSettings />
      <SignOutSettings />
    </>
  );
}

const onlyDigits = (value: string) => value.replace(/\D/g, '').slice(0, 4);

function PinField({
  id,
  label,
  value,
  autoComplete,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  autoComplete: 'current-password' | 'new-password';
  onChange: (value: string) => void;
}) {
  return (
    <div>
      <label htmlFor={id} className="block text-xs font-semibold tracking-wide text-muted uppercase">
        {label}
      </label>
      <input
        id={id}
        type="password"
        inputMode="numeric"
        autoComplete={autoComplete}
        value={value}
        // Sem maxLength: ele conta letras que ainda vão ser descartadas e bloquearia os números seguintes.
        onChange={(e) => onChange(onlyDigits(e.target.value))}
        placeholder="••••"
        className="mt-2 w-40 rounded-md bg-rail px-3 py-2.5 tracking-[0.4em] text-fg outline-none focus:ring-2 focus:ring-accent"
      />
    </div>
  );
}

function PinSettings() {
  const { actions } = useRealtime();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const mismatch = again !== '' && again !== next;
  const ready = isValidPin(current) && isValidPin(next) && next === again;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    setSaved(false);
    const failure = await actions.changePin(current, next);
    setBusy(false);
    setError(failure);
    if (!failure) {
      setSaved(true);
      setCurrent('');
      setNext('');
      setAgain('');
    } else if (failure.includes('incorreto')) {
      setCurrent('');
    }
  };

  return (
    <SettingsGroup
      title="Trocar o PIN"
      hint="É o PIN que você digita, junto com o seu usuário, para entrar. Ao trocar, os outros aparelhos e navegadores saem da conta e precisam entrar de novo com o PIN novo. Este continua aberto."
    >
      <form onSubmit={(e) => void submit(e)} className="flex flex-wrap items-end gap-4">
        <PinField id="pin-current" label="PIN de agora" value={current} autoComplete="current-password" onChange={setCurrent} />
        <PinField id="pin-new" label="PIN novo" value={next} autoComplete="new-password" onChange={setNext} />
        <PinField id="pin-again" label="Repita o PIN novo" value={again} autoComplete="new-password" onChange={setAgain} />
        <button
          type="submit"
          disabled={!ready || busy}
          className="rounded-md bg-accent px-4 py-2.5 text-sm font-semibold text-white hover:bg-accent-strong disabled:opacity-50"
        >
          {busy ? 'Trocando…' : 'Trocar o PIN'}
        </button>
      </form>
      {mismatch && !error && <p className="mt-3 text-sm text-faint">Os dois PINs novos precisam ser iguais.</p>}
      {error && (
        <p role="alert" className="mt-3 text-sm text-dnd">
          {error}
        </p>
      )}
      {saved && (
        <p role="status" className="mt-3 text-sm text-muted">
          Pronto, o PIN foi trocado. Os outros aparelhos saíram da conta.
        </p>
      )}
    </SettingsGroup>
  );
}

function SignOutSettings() {
  const { state, actions } = useRealtime();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const accountName = state.accountName || state.me?.displayName || '';

  const signOut = async () => {
    setBusy(true);
    setError(null);
    // Dando certo, o app volta para a tela de entrar e esta tela some: só um erro precisa de resposta aqui.
    const failure = await actions.logout();
    if (failure) {
      setBusy(false);
      setError(failure);
    }
  };

  return (
    <SettingsGroup
      title="Sair da conta"
      hint={`Este aparelho volta para a tela de entrar. A conta, as mensagens e o apelido ficam como estão: para voltar, entre com "${accountName}" e o seu PIN. Sem o PIN, não dá para voltar.`}
    >
      {confirming ? (
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            disabled={busy}
            onClick={() => void signOut()}
            className="rounded-md bg-dnd px-4 py-2.5 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-50"
          >
            {busy ? 'Saindo…' : 'Sim, sair da conta'}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => setConfirming(false)}
            className="rounded-md px-4 py-2.5 text-sm font-medium text-muted hover:text-fg disabled:opacity-50"
          >
            Cancelar
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setConfirming(true)}
          className="rounded-md border border-dnd px-4 py-2.5 text-sm font-semibold text-dnd hover:bg-dnd hover:text-white"
        >
          Sair da conta
        </button>
      )}
      {error && (
        <p role="alert" className="mt-3 text-sm text-dnd">
          {error}
        </p>
      )}
    </SettingsGroup>
  );
}
