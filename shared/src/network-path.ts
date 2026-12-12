// Por onde os pacotes de uma conexão estão passando: UDP ou TCP, direto ou pelo servidor de retransmissão (TURN).
//
// Importa para as travadas: por TCP, um pacote perdido segura tudo o que vem atrás até chegar de novo, e o vídeo
// congela; por UDP o que se perdeu é pedido de novo sem parar o resto. Um aparelho só cai em TCP quando o UDP não passa.

export interface NetworkPath {
  protocol: 'udp' | 'tcp' | 'tls';
  /** Passa pelo servidor de retransmissão (de um dos dois lados). */
  relayed: boolean;
}

/** O pedaço de um `RTCStatsReport` que se lê aqui. */
export interface StatsLike {
  forEach(callback: (stat: unknown) => void): void;
  get(id: string): unknown;
}

interface Stat {
  type?: string;
  state?: string;
  nominated?: boolean;
  selectedCandidatePairId?: string;
  localCandidateId?: string;
  remoteCandidateId?: string;
  candidateType?: string;
  protocol?: string;
  relayProtocol?: string;
}

const isProtocol = (value: unknown): value is NetworkPath['protocol'] => value === 'udp' || value === 'tcp' || value === 'tls';

/** O caminho em uso; `null` se o navegador ainda não sabe ou não diz. */
export function networkPath(report: StatsLike): NetworkPath | null {
  let selected: string | undefined;
  let nominated: Stat | undefined;
  report.forEach((entry) => {
    const stat = entry as Stat;
    if (stat.type === 'transport' && stat.selectedCandidatePairId) selected = stat.selectedCandidatePairId;
    if (stat.type === 'candidate-pair' && stat.nominated && stat.state === 'succeeded') nominated = stat;
  });
  const pair = (selected ? (report.get(selected) as Stat | undefined) : undefined) ?? nominated;
  if (!pair) return null;
  const local = pair.localCandidateId ? (report.get(pair.localCandidateId) as Stat | undefined) : undefined;
  const remote = pair.remoteCandidateId ? (report.get(pair.remoteCandidateId) as Stat | undefined) : undefined;
  // Num canal de retransmissão, `protocol` é o do canal aberto lá; o que interessa é como o aparelho fala com ele.
  const protocol = local?.candidateType === 'relay' ? (local.relayProtocol ?? local.protocol) : local?.protocol;
  if (!isProtocol(protocol)) return null;
  return { protocol, relayed: local?.candidateType === 'relay' || remote?.candidateType === 'relay' };
}

const weight = (path: NetworkPath) => (path.protocol === 'udp' ? 0 : 2) + (path.relayed ? 1 : 0);

/** Entre os caminhos de quem transmite para várias pessoas, o que mais atrapalha. */
export function worstPath(a: NetworkPath | null, b: NetworkPath | null): NetworkPath | null {
  if (!a) return b;
  if (!b) return a;
  return weight(b) > weight(a) ? b : a;
}

/** A linha do painel de estatísticas. TLS é TCP com criptografia: para quem usa, é a mesma coisa. */
export function describeNetworkPath(path: NetworkPath): string {
  const udp = path.protocol === 'udp';
  return `caminho: ${udp ? 'UDP' : 'TCP'}${path.relayed ? ', pela retransmissão' : ''}${udp ? '' : ' (trava mais se a internet falhar)'}`;
}
