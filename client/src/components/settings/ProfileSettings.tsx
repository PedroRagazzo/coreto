import { useRef, useState } from 'react';
import { useRealtime } from '../../state/realtime';
import { Avatar } from '../Avatar';
import { SettingsGroup } from './SettingsModal';

export function ProfileSettings() {
  const { state, actions } = useRealtime();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const me = state.me;
  if (!me) return null;

  const save = async (file: File | null) => {
    setBusy(true);
    setError(null);
    setError(await actions.setAvatar(file));
    setBusy(false);
  };

  return (
    <SettingsGroup title="Foto de perfil" hint="Todo mundo vê no lugar da sua letra. Se a imagem não for quadrada, fica o meio dela.">
      <div className="flex flex-wrap items-center gap-4">
        <Avatar name={me.displayName} color={me.avatarColor} image={me.avatarId} size="lg" />
        <button
          type="button"
          disabled={busy}
          onClick={() => input.current?.click()}
          className="rounded-md bg-accent px-4 py-2 text-sm font-semibold text-white hover:bg-accent-strong disabled:opacity-50"
        >
          {busy ? 'Enviando…' : 'Escolher foto'}
        </button>
        {me.avatarId && (
          <button type="button" disabled={busy} onClick={() => void save(null)} className="rounded-md px-4 py-2 text-sm font-medium text-muted hover:text-fg disabled:opacity-50">
            Remover foto
          </button>
        )}
        <input
          ref={input}
          type="file"
          accept="image/*"
          aria-label="Arquivo da foto de perfil"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            // Zera para escolher o mesmo arquivo de novo também disparar.
            e.target.value = '';
            if (file) void save(file);
          }}
        />
      </div>
      {error && (
        <p role="alert" className="mt-3 text-sm text-dnd">
          {error}
        </p>
      )}
    </SettingsGroup>
  );
}
