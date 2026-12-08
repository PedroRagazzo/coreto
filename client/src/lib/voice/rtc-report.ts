// Leituras de um `RTCStatsReport`, usadas pela qualidade da conexão e pelas estatísticas da transmissão.

import type { QualitySample } from '@shared/connection-quality';

export function codecName(report: RTCStatsReport, codecId: unknown): string | null {
  const codec = typeof codecId === 'string' ? (report.get(codecId) as { mimeType?: string } | undefined) : undefined;
  return codec?.mimeType?.replace(/^video\//, '') ?? null;
}

/** Quanto a rede estima que comporta para enviar (kbps), do par de rede em uso; `null` se o navegador não diz. */
export function availableOutgoing(report: RTCStatsReport): number | null {
  let available: number | null = null;
  report.forEach((stat) => {
    if (stat.type === 'candidate-pair' && stat.nominated && stat.state === 'succeeded' && Number.isFinite(stat.availableOutgoingBitrate)) {
      available = stat.availableOutgoingBitrate / 1000;
    }
  });
  return available;
}

/** Ida e volta (ms) do par de rede em uso. */
export function currentRoundTrip(report: RTCStatsReport): number | null {
  let rtt: number | null = null;
  report.forEach((stat) => {
    if (stat.type === 'candidate-pair' && stat.nominated && stat.state === 'succeeded' && Number.isFinite(stat.currentRoundTripTime)) {
      rtt = stat.currentRoundTripTime * 1000;
    }
  });
  return rtt;
}

/** A conexão em uso passa por um servidor de retransmissão (TURN)? `null` se o navegador não diz. */
function usesRelay(report: RTCStatsReport): boolean | null {
  let relayed: boolean | null = null;
  report.forEach((stat) => {
    if (stat.type !== 'candidate-pair' || !stat.nominated || stat.state !== 'succeeded') return;
    const local = report.get(stat.localCandidateId) as { candidateType?: string } | undefined;
    const remote = report.get(stat.remoteCandidateId) as { candidateType?: string } | undefined;
    if (local?.candidateType || remote?.candidateType) relayed = local?.candidateType === 'relay' || remote?.candidateType === 'relay';
  });
  return relayed;
}

/** O áudio que chega de uma conexão, somado (microfone e som da tela), e a ida e volta da rede; `null` se ainda não há. */
export function audioSample(report: RTCStatsReport): QualitySample | null {
  let received = 0;
  let lost = 0;
  let jitter: number | null = null;
  let seen = false;
  let concealed = 0;
  let samples = 0;
  report.forEach((stat) => {
    if (stat.type !== 'inbound-rtp' || stat.kind !== 'audio') return;
    seen = true;
    concealed += Number(stat.concealedSamples ?? 0);
    samples += Number(stat.totalSamplesReceived ?? 0);
    received += Number(stat.packetsReceived ?? 0);
    // Pode vir negativo (pacotes duplicados): não conta como "ganho".
    lost += Math.max(0, Number(stat.packetsLost ?? 0));
    if (Number.isFinite(stat.jitter)) jitter = Math.max(jitter ?? 0, stat.jitter * 1000);
  });
  const rttMs = currentRoundTrip(report);
  const relayed = usesRelay(report);
  return seen || rttMs !== null ? { received, lost, rttMs, jitterMs: jitter, concealed, samples, ...(relayed && { relayed }) } : null;
}
