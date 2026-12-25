import type { Id, Member, User } from '@shared/models';
import { EyeOff, Trash2, X } from 'lucide-react';
import { useState } from 'react';
import { useRealtime } from '../state/realtime';
import { displayNameOf, roleColorOf } from '../state/selectors';
import { MemberTag } from './MemberTag';
import { Avatar } from './Avatar';
import { DeleteAccountDialog } from './DeleteAccountDialog';
import { MaskDialog } from './MaskDialog';

interface Entry {
  member: Member;
  user: User;
  name: string;
}

export function MemberList({ onClose }: { onClose?: () => void }) {
  const { state, actions } = useRealtime();
  const [error, setError] = useState<string | null>(null);
  const { snapshot } = state;
  if (!snapshot) return null;

  const openDirect = async (userId: Id) => setError(await actions.openDirect(userId));

  const entries: Entry[] = snapshot.members.flatMap((member) => {
    const user = state.users[member.userId];
    return user ? [{ member, user, name: displayNameOf(snapshot, state.users, member.userId) }] : [];
  });
  const byName = (a: Entry, b: Entry) => a.name.localeCompare(b.name, 'pt-BR');
  const online = entries.filter((e) => e.user.status !== 'offline').sort(byName);
  const offline = entries.filter((e) => e.user.status === 'offline').sort(byName);

  return (
    <aside aria-label="Membros" className="min-w-0 flex-1 overflow-y-auto bg-sidebar px-2 py-4 lg:w-60 lg:flex-none lg:shrink-0">
      {onClose && (
        <div className="mb-3 flex items-center justify-between px-2 lg:hidden">
          <h2 className="text-sm font-semibold">Membros</h2>
          <button type="button" onClick={onClose} aria-label="Fechar membros" className="rounded p-1 text-muted hover:bg-hover hover:text-fg">
            <X size={18} />
          </button>
        </div>
      )}
      {error && (
        <p role="alert" className="mb-3 px-2 text-xs text-dnd">
          {error}
        </p>
      )}
      <MemberGroup title="Online" entries={online} onMessage={openDirect} />
      <MemberGroup title="Indisponível" entries={offline} onMessage={openDirect} dimmed />
    </aside>
  );
}

interface MemberGroupProps {
  title: string;
  entries: Entry[];
  onMessage: (userId: Id) => void;
  dimmed?: boolean;
}

function MemberGroup({ title, entries, onMessage, dimmed = false }: MemberGroupProps) {
  const { state } = useRealtime();
  const [deleting, setDeleting] = useState<{ userId: Id; name: string } | null>(null);
  const [masking, setMasking] = useState<{ userId: Id; name: string } | null>(null);
  // Um grupo vazio some, a não ser que ainda haja uma janela aberta a partir dele (a pessoa mudou de grupo).
  if (entries.length === 0 && !deleting && !masking) return null;

  return (
    <section className={entries.length > 0 ? 'mb-5' : undefined}>
      {entries.length > 0 && (
        <h3 className="px-2 pb-1 text-xs font-semibold tracking-wide text-faint uppercase">
          {title} — {entries.length}
        </h3>
      )}
      <ul>
        {entries.map(({ user, name }) => {
          // Clicar em alguém abre a conversa direta; não vale para você mesmo nem para robôs.
          const canMessage = user.id !== state.me?.id && !user.isBot;
          const masked = state.masks[user.id] !== undefined;
          return (
            <li key={user.id} className="group relative">
              <button
                type="button"
                disabled={!canMessage}
                onClick={() => onMessage(user.id)}
                title={canMessage ? `Enviar mensagem para ${name}` : undefined}
                className={`flex w-full items-center gap-3 rounded-md px-2 py-1.5 text-left enabled:hover:bg-hover/60 disabled:cursor-default ${
                  dimmed ? 'opacity-45' : ''
                }`}
              >
                <Avatar name={name} color={user.avatarColor} image={user.avatarId} status={user.status} size="sm" />
                <span className="min-w-0">
                  <span
                    className="block truncate text-[15px] font-medium text-muted"
                    style={{ color: roleColorOf(state.snapshot, user.id) ?? undefined }}
                  >
                    {name}
                  </span>
                  {user.note && (
                    <span className="block truncate text-xs text-faint" title={user.note}>
                      {user.note}
                    </span>
                  )}
                </span>
                <MemberTag user={user} className="shrink-0" />
              </button>
              {/* Só o administrador geral vê: a máscara da conta (ligada, o botão fica sempre à mostra). */}
              {state.superAdmin && canMessage && (
                <button
                  type="button"
                  onClick={() => setMasking({ userId: user.id, name })}
                  aria-label={`Máscara da conta de ${name}${masked ? ' (ligada)' : ''}`}
                  title={masked ? 'Máscara ligada' : 'Máscara da conta'}
                  className={`absolute top-1/2 right-8 -translate-y-1/2 rounded p-1.5 hover:bg-hover hover:text-fg focus:opacity-100 group-hover:opacity-100 touch:opacity-100 ${
                    masked ? 'text-idle opacity-100' : 'text-faint opacity-0'
                  }`}
                >
                  <EyeOff size={14} aria-hidden />
                </button>
              )}
              {/* Só o administrador geral vê: exclui a conta (com confirmação). */}
              {state.superAdmin && canMessage && (
                <button
                  type="button"
                  onClick={() => setDeleting({ userId: user.id, name })}
                  aria-label={`Excluir a conta de ${name}`}
                  title="Excluir a conta"
                  className="absolute top-1/2 right-1 -translate-y-1/2 rounded p-1.5 text-faint opacity-0 hover:bg-dnd/15 hover:text-dnd focus:opacity-100 group-hover:opacity-100 touch:opacity-100"
                >
                  <Trash2 size={14} aria-hidden />
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {deleting && <DeleteAccountDialog userId={deleting.userId} name={deleting.name} onClose={() => setDeleting(null)} />}
      {masking && <MaskDialog userId={masking.userId} name={masking.name} onClose={() => setMasking(null)} />}
    </section>
  );
}
