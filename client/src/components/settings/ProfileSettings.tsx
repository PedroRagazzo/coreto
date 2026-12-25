import { MAX_DISPLAY_NAME, MAX_NOTE, normalizeDisplayName, normalizeNote } from '@shared/names';
import { useRef, useState, type FormEvent } from 'react';
import { useRealtime } from '../../state/realtime';
import { Avatar } from '../Avatar';
import { SettingsGroup } from './SettingsModal';

export function ProfileSettings() {
  return (
    <>
      <NicknameSettings />
      <NoteSettings />
      <PhotoSettings />
    </>
  );
}

/** O apelido: o nome que os outros veem. O usuário (o nome de entrar) não muda. */
function NicknameSettings() {
  const { state, actions } = useRealtime();
  // `null`: o campo mostra o nome atual (que também muda quando a troca vem de outra janela).
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const me = state.me;
  if (!me) return null;

  const accountName = state.accountName || me.displayName;
  const value = draft ?? me.displayName;
  const hasNickname = me.displayName !== accountName;
  const unchanged = normalizeDisplayName(value) === me.displayName;

  const save = async (name: string) => {
    setBusy(true);
    setError(null);
    setSaved(false);
    const failure = await actions.setNickname(name);
    setBusy(false);
    setError(failure);
    if (!failure) {
      setDraft(null);
      setSaved(true);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!busy && !unchanged) void save(value);
  };

  return (
    <SettingsGroup
      title="Apelido"
      hint={`É o nome que todo mundo vê no lugar do seu usuário. Você continua entrando como "${accountName}", e o PIN é o mesmo.`}
    >
      <form onSubmit={submit} className="flex flex-wrap items-end gap-3">
        <div className="min-w-56 flex-1">
          <label htmlFor="nickname" className="block text-xs font-semibold tracking-wide text-muted uppercase">
            Como você aparece
          </label>
          <input
            id="nickname"
            value={value}
            maxLength={MAX_DISPLAY_NAME}
            autoComplete="off"
            onChange={(e) => {
              setDraft(e.target.value);
              setSaved(false);
            }}
            className="mt-2 w-full rounded-md bg-rail px-3 py-2.5 text-fg outline-none focus:ring-2 focus:ring-accent"
            placeholder={accountName}
          />
        </div>
        <button
          type="submit"
          disabled={busy || unchanged}
          className="rounded-md bg-accent px-4 py-2.5 text-sm font-semibold text-white hover:bg-accent-strong disabled:opacity-50"
        >
          {busy ? 'Salvando…' : 'Salvar apelido'}
        </button>
        {hasNickname && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void save('')}
            className="rounded-md px-4 py-2.5 text-sm font-medium text-muted hover:text-fg disabled:opacity-50"
          >
            Voltar a {accountName}
          </button>
        )}
      </form>
      {error && (
        <p role="alert" className="mt-3 text-sm text-dnd">
          {error}
        </p>
      )}
      {saved && (
        <p role="status" className="mt-3 text-sm text-muted">
          Pronto, é assim que você aparece agora.
        </p>
      )}
    </SettingsGroup>
  );
}

/** O recado: a frase curta que os outros veem embaixo do seu nome. */
function NoteSettings() {
  const { state, actions } = useRealtime();
  // `null`: o campo mostra o recado de agora.
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const me = state.me;
  if (!me) return null;

  const value = draft ?? me.note ?? '';
  const unchanged = normalizeNote(value) === me.note;

  const save = async (note: string) => {
    setBusy(true);
    const failure = await actions.setNote(note);
    setBusy(false);
    setError(failure);
    if (!failure) setDraft(null);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!busy && !unchanged) void save(value);
  };

  return (
    <SettingsGroup title="Recado" hint="Uma frase curta que todo mundo vê embaixo do seu nome. Fica até você trocar ou tirar.">
      <form onSubmit={submit} className="flex flex-wrap items-center gap-3">
        <input
          value={value}
          maxLength={MAX_NOTE}
          autoComplete="off"
          aria-label="Recado"
          placeholder="Volto às 20h"
          onChange={(e) => setDraft(e.target.value)}
          className="min-w-56 flex-1 rounded-md bg-rail px-3 py-2.5 text-fg outline-none focus:ring-2 focus:ring-accent"
        />
        <button
          type="submit"
          disabled={busy || unchanged}
          className="rounded-md bg-accent px-4 py-2.5 text-sm font-semibold text-white hover:bg-accent-strong disabled:opacity-50"
        >
          {busy ? 'Salvando…' : 'Salvar recado'}
        </button>
        {me.note && (
          <button type="button" disabled={busy} onClick={() => void save('')} className="rounded-md px-4 py-2.5 text-sm font-medium text-muted hover:text-fg disabled:opacity-50">
            Tirar recado
          </button>
        )}
      </form>
      {error && (
        <p role="alert" className="mt-3 text-sm text-dnd">
          {error}
        </p>
      )}
    </SettingsGroup>
  );
}

function PhotoSettings() {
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
