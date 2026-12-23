import { describe, expect, it } from 'vitest';
import { FALLBACK_AFTER_FAILURES, peerIceConfig } from '../../../shared/src/ice-config.js';

const primary = [{ urls: 'stun:s' }, { urls: ['turn:perto:3478'], username: 'u', credential: 'c' }];
const fallback = [{ urls: 'stun:s' }, { urls: 'turn:coturn:3490', username: 'v', credential: 'd' }];
const base = { servers: primary, fallback, policy: 'all' as const, relayOnly: false, failures: 0 };

describe('peerIceConfig', () => {
  it('começa pela retransmissão principal, e a primeira falha ainda tenta por ela', () => {
    expect(peerIceConfig(base)).toEqual({ iceServers: primary, iceTransportPolicy: 'all' });
    expect(peerIceConfig({ ...base, failures: FALLBACK_AFTER_FAILURES - 1 }).iceServers).toBe(primary);
  });

  it('falhando de novo, passa para a reserva; sem reserva, segue na principal', () => {
    expect(peerIceConfig({ ...base, failures: FALLBACK_AFTER_FAILURES }).iceServers).toBe(fallback);
    expect(peerIceConfig({ ...base, fallback: undefined, failures: 5 }).iceServers).toBe(primary);
  });

  it('quem pede só retransmissão a usa, desde que exista um TURN (sem ele a chamada não ligaria)', () => {
    expect(peerIceConfig({ ...base, relayOnly: true }).iceTransportPolicy).toBe('relay');
    expect(peerIceConfig({ ...base, relayOnly: true, servers: [{ urls: 'stun:s' }] }).iceTransportPolicy).toBe('all');
    expect(peerIceConfig({ ...base, policy: 'relay' }).iceTransportPolicy).toBe('relay');
  });
});
