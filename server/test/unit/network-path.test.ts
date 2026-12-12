import { describe, expect, it } from 'vitest';
import { describeNetworkPath, networkPath, worstPath } from '../../../shared/src/network-path.js';

type Stat = Record<string, unknown>;
const report = (...stats: Stat[]) => new Map(stats.map((s) => [s['id'] as string, s]));

const pair = (id: string, extra: Stat = {}): Stat => ({ id, type: 'candidate-pair', localCandidateId: `${id}-l`, remoteCandidateId: `${id}-r`, nominated: true, state: 'succeeded', ...extra });
const candidate = (id: string, candidateType: string, protocol: string, extra: Stat = {}): Stat => ({ id, candidateType, protocol, ...extra });

describe('networkPath', () => {
  it('direto: o protocolo é o do endereço local', () => {
    expect(networkPath(report(pair('a'), candidate('a-l', 'host', 'udp'), candidate('a-r', 'host', 'udp')))).toEqual({ protocol: 'udp', relayed: false });
    expect(networkPath(report(pair('a'), candidate('a-l', 'prflx', 'tcp'), candidate('a-r', 'host', 'tcp')))).toEqual({ protocol: 'tcp', relayed: false });
  });

  it('pela retransmissão: vale como o aparelho fala com ela, não o protocolo do canal', () => {
    const relay = candidate('a-l', 'relay', 'udp', { relayProtocol: 'tcp' });
    expect(networkPath(report(pair('a'), relay, candidate('a-r', 'host', 'udp')))).toEqual({ protocol: 'tcp', relayed: true });
  });

  it('retransmissão só do outro lado: o seu protocolo continua valendo', () => {
    expect(networkPath(report(pair('a'), candidate('a-l', 'srflx', 'udp'), candidate('a-r', 'relay', 'udp')))).toEqual({ protocol: 'udp', relayed: true });
  });

  it('o par escolhido pelo transporte vence os outros que também deram certo', () => {
    const stats = report(
      { id: 't', type: 'transport', selectedCandidatePairId: 'b' },
      pair('a'),
      candidate('a-l', 'host', 'udp'),
      candidate('a-r', 'host', 'udp'),
      pair('b'),
      candidate('b-l', 'host', 'tcp'),
      candidate('b-r', 'host', 'tcp'),
    );
    expect(networkPath(stats)).toEqual({ protocol: 'tcp', relayed: false });
  });

  it('sem par em uso ou sem saber o protocolo: null', () => {
    expect(networkPath(report(pair('a', { state: 'in-progress' }), candidate('a-l', 'host', 'udp')))).toBeNull();
    expect(networkPath(report(pair('a')))).toBeNull();
  });
});

describe('worstPath e describeNetworkPath', () => {
  it('entre vários caminhos, mostra o que mais atrapalha', () => {
    const udp = { protocol: 'udp', relayed: false } as const;
    const relayed = { protocol: 'udp', relayed: true } as const;
    const tcp = { protocol: 'tcp', relayed: false } as const;
    expect(worstPath(null, udp)).toEqual(udp);
    expect(worstPath(udp, relayed)).toEqual(relayed);
    expect(worstPath(relayed, tcp)).toEqual(tcp);
    expect(worstPath(tcp, udp)).toEqual(tcp);
    expect(worstPath(udp, null)).toEqual(udp);
  });

  it('escreve o caminho em palavras', () => {
    expect(describeNetworkPath({ protocol: 'udp', relayed: false })).toBe('caminho: UDP');
    expect(describeNetworkPath({ protocol: 'udp', relayed: true })).toBe('caminho: UDP, pela retransmissão');
    expect(describeNetworkPath({ protocol: 'tcp', relayed: false })).toBe('caminho: TCP (trava mais se a internet falhar)');
    expect(describeNetworkPath({ protocol: 'tls', relayed: true })).toBe('caminho: TCP, pela retransmissão (trava mais se a internet falhar)');
  });
});
