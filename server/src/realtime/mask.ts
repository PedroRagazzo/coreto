// A máscara de conta (ver ../mask.ts) na parte ao vivo: um filtro único em tudo que o servidor distribui pelas salas, o
// envio direto das respostas aos gestos da própria pessoa e o que acontece quando a máscara liga, muda ou acaba.

import type { Id } from '../../../shared/src/models.js';
import type { ServerToClientEvents } from '../../../shared/src/protocol.js';
import { reachesMasked, type Masks } from '../mask.js';
import type { Store } from '../store.js';
import { rooms, type AppSocket, type IO } from './types.js';

/** Quanto tempo a página tem para recarregar sozinha antes de o servidor derrubar a conexão dela. */
const RELOAD_GRACE_MS = 5_000;

/**
 * Passa pelo filtro da máscara todo evento enviado a salas (`io.to`, `io.emit`, `socket.to`). Fica num lugar só para um
 * evento novo não precisar lembrar dela. O envio direto a um socket (`socket.emit`) não passa por aqui.
 */
export function installMaskFilter(io: IO, masks: Masks): void {
  const { adapter } = io.sockets;
  const broadcast = adapter.broadcast.bind(adapter);
  adapter.broadcast = (packet, options) => {
    const [event, payload] = (packet as { data: [string, unknown] }).data;
    const left = masks.activeIds().filter((id) => !reachesMasked(event, payload, id));
    if (left.length === 0) return broadcast(packet, options);
    broadcast(packet, { ...options, except: new Set([...(options.except ?? []), ...left.map(rooms.user)]) });
  };
}

const socketsWhere = (io: IO, matches: (userId: Id) => boolean): AppSocket[] =>
  [...io.sockets.sockets.values()].filter((socket) => matches(socket.data.userId));

/**
 * Se `userId` está com a máscara, manda direto a ela o aviso de um gesto dela mesma (a reação, o voto, a mensagem
 * apagada), que o filtro das salas segura.
 */
export function echoToMasked<E extends keyof ServerToClientEvents>(
  io: IO,
  store: Store,
  userId: Id,
  event: E,
  ...args: Parameters<ServerToClientEvents[E]>
): void {
  if (!store.masks.get(userId)) return;
  for (const socket of socketsWhere(io, (id) => id === userId)) socket.emit(event, ...args);
}

/**
 * A máscara de `userId` ligou, mudou ou acabou: os administradores gerais ficam sabendo, e a conta recarrega a página (o
 * que ela tinha na tela vem de antes; a chamada em andamento volta sozinha, já com ou sem a máscara).
 */
export function applyMaskChange(io: IO, store: Store, userId: Id): void {
  const masks = store.masks.list();
  for (const admin of socketsWhere(io, (id) => store.isSuperAdmin(id))) admin.emit('account:masks', { masks });
  for (const socket of socketsWhere(io, (id) => id === userId)) {
    socket.emit('session:reload');
    // Uma página antiga, que não atende ao pedido, perde a conexão e reconecta sozinha.
    setTimeout(() => {
      if (socket.connected) socket.conn.close();
    }, RELOAD_GRACE_MS).unref();
  }
}
