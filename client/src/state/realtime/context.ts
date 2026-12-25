// O que as ações e os eventos do socket compartilham: o `dispatch` do reducer e as referências (sempre atuais) ao
// estado, ao socket, ao gerenciador de voz e à sessão. Tudo aqui é estável: criar as ações uma vez basta.

import type { Id } from '@shared/models';
import type { Ack } from '@shared/protocol';
import type { Dispatch, MutableRefObject } from 'react';
import type { Identity } from '../../lib/identity';
import type { Settings } from '../../lib/settings';
import type { AppSocket } from '../../lib/socket';
import type { VoiceManager } from '../../lib/voice';
import type { RealtimeState } from './state';
import type { Action } from './types';

export interface ActionContext {
  dispatch: Dispatch<Action>;
  /** O estado de agora (as ações rodam fora da renderização e não podem usar o `state` de uma renderização antiga). */
  stateRef: MutableRefObject<RealtimeState>;
  socketRef: MutableRefObject<AppSocket | null>;
  voiceRef: MutableRefObject<VoiceManager | null>;
  identityRef: MutableRefObject<Identity>;
  /** As configurações deste aparelho, sempre as de agora. */
  settingsRef: MutableRefObject<Settings>;
  /** Último aviso de "digitando" enviado, para não mandar um a cada tecla. */
  lastTypingRef: MutableRefObject<{ channelId: Id | null; at: number }>;
  /** Links cujo cartão já foi pedido (um pedido por link, mesmo que ele apareça em várias mensagens). */
  previewsAskedRef: MutableRefObject<Set<string>>;
  /** Volta para a tela de entrar (a sessão acabou: a pessoa saiu da conta, ou o servidor a encerrou). */
  onSessionInvalidRef: MutableRefObject<() => void>;
}

/** Faz um pedido ao servidor e devolve o erro para mostrar (ou `null` se deu certo). */
export async function ask(ctx: ActionContext, send: (socket: AppSocket) => Promise<Ack<unknown>>): Promise<string | null> {
  const socket = ctx.socketRef.current;
  if (!socket) return 'Sem conexão com o servidor.';
  try {
    const res = await send(socket);
    return res.ok ? null : res.error;
  } catch {
    return 'O servidor não respondeu. Tente de novo.';
  }
}

/**
 * Espera a resposta de um pedido; se o socket cair ou o servidor não responder a tempo, devolve um erro em vez de
 * rejeitar. Sem isto, um diálogo que espera o resultado (salvar, apagar) ficaria com o botão travado.
 */
export async function settle<R extends Ack<unknown>>(pending: Promise<R>): Promise<R | { ok: false; error: string }> {
  try {
    return await pending;
  } catch {
    return { ok: false, error: 'O servidor não respondeu. Tente de novo.' };
  }
}
