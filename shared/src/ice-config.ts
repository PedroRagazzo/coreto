// Com que servidores ICE cada conexão da chamada trabalha.

import type { IceServer } from './protocol.js';

/**
 * A partir de quantas falhas seguidas a conexão troca para a retransmissão de reserva. A primeira falha ainda tenta pela
 * principal: quase sempre é uma queda da internet de alguém, e não dela.
 */
export const FALLBACK_AFTER_FAILURES = 2;

export const isTurnServer = (server: IceServer) => [server.urls].flat().some((url) => url.startsWith('turn:') || url.startsWith('turns:'));

export interface PeerIceInput {
  servers: IceServer[];
  /** A retransmissão de reserva, quando o servidor oferece uma. */
  fallback: IceServer[] | undefined;
  /** O que o servidor manda (`relay` para testar o TURN). */
  policy: 'all' | 'relay';
  /** A pessoa pediu para usar sempre a retransmissão. */
  relayOnly: boolean;
  failures: number;
}

export function peerIceConfig({ servers, fallback, policy, relayOnly, failures }: PeerIceInput): { iceServers: IceServer[]; iceTransportPolicy: 'all' | 'relay' } {
  const iceServers = fallback && failures >= FALLBACK_AFTER_FAILURES ? fallback : servers;
  const relay = policy === 'relay' || (relayOnly && iceServers.some(isTurnServer));
  return { iceServers, iceTransportPolicy: relay ? 'relay' : 'all' };
}
