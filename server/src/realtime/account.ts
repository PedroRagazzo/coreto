// A sessão e o PIN da própria conta: trocar o PIN e sair da conta.

import type { Id } from '../../../shared/src/models.js';
import { isValidPin, loginKey } from '../../../shared/src/names.js';
import type { LoginThrottle } from '../auth.js';
import { TOO_FAST, type RateLimits } from '../rate-limit.js';
import type { Store } from '../store.js';
import { isFunction, storageError } from './guards.js';
import { rooms, type AppSocket, type IO } from './types.js';

/** O token de sessão com que esta conexão entrou (o `io.use` do servidor já conferiu que ele existe e é válido). */
const tokenOf = (socket: { handshake: { auth: unknown } }): string => {
  const { token } = (socket.handshake.auth ?? {}) as Record<string, unknown>;
  return typeof token === 'string' ? token : '';
};

/**
 * Avisa e derruba as conexões da conta cujo token passa em `ends` (menos a `exceptSocketId`): quem está lá recebe
 * `session:ended` e volta para a tela de entrar.
 */
async function endConnections(io: IO, userId: Id, ends: (token: string) => boolean, exceptSocketId?: string): Promise<void> {
  for (const other of await io.in(rooms.user(userId)).fetchSockets()) {
    if (other.id === exceptSocketId || !ends(tokenOf(other))) continue;
    other.emit('session:ended');
    other.disconnect(true);
  }
}

export function registerAccount(io: IO, socket: AppSocket, store: Store, limits: RateLimits, throttle: LoginThrottle): void {
  const { userId } = socket.data;
  const token = tokenOf(socket);

  socket.on('account:change-pin', async (req, ack) => {
    if (!isFunction(ack)) return;
    if (!limits.pin.take(userId)) return ack(TOO_FAST);
    const currentPin = typeof req?.currentPin === 'string' ? req.currentPin : '';
    const newPin = typeof req?.newPin === 'string' ? req.newPin : '';
    if (!isValidPin(currentPin) || !isValidPin(newPin)) return ack({ ok: false, error: 'O PIN tem exatamente 4 números.' });
    if (currentPin === newPin) return ack({ ok: false, error: 'O PIN novo é igual ao de agora. Escolha outro.' });
    const accountName = store.accounts.nameOf(userId);
    if (!accountName) return ack({ ok: false, error: 'Essa conta não existe mais.' });

    // Errar o PIN de agora gasta as mesmas tentativas do login: quem pegou uma sessão aberta não adivinha o PIN por aqui.
    const key = loginKey(accountName);
    const lockedMs = throttle.remainingLock(key);
    if (lockedMs > 0) return ack({ ok: false, error: `Muitas tentativas erradas. Tente de novo em ${Math.ceil(lockedMs / 1000)} s.` });
    throttle.recordFailure(key);

    let result;
    try {
      result = await store.accounts.changePin(userId, currentPin, newPin, token);
    } catch (err) {
      throttle.forgive(key);
      return ack(storageError('account:change-pin', err));
    }
    if (result === 'no_pin') {
      throttle.forgive(key);
      return ack({ ok: false, error: 'Essa conta não tem PIN.' });
    }
    if (result === 'wrong_pin') return ack({ ok: false, error: 'O PIN de agora está incorreto.' });
    throttle.recordSuccess(key);

    // Só esta sessão (e as abas que dividem o token dela) continua: o resto da conta teve a sessão apagada.
    await endConnections(io, userId, (other) => other !== token).catch((err: unknown) => console.error('[account:change-pin] conexões', err));
    ack({ ok: true, data: null });
  });

  socket.on('account:logout', async (ack) => {
    if (!isFunction(ack)) return;
    try {
      await store.accounts.endSession(token);
    } catch (err) {
      return ack(storageError('account:logout', err));
    }
    // As outras abas deste navegador dividem o token: sem sessão, voltam para a tela de entrar também.
    await endConnections(io, userId, (other) => other === token, socket.id).catch((err: unknown) => console.error('[account:logout] conexões', err));
    ack({ ok: true, data: null });
    socket.disconnect(true);
  });
}
