// A qualidade da conexão com cada pessoa da chamada, medida no áudio que chega.

import { assess, type ConnectionQuality, ownLevel, type QualitySample } from '@shared/connection-quality';
import type { Id } from '@shared/models';
import { audioSample } from './rtc-report';

/** De quanto em quanto tempo se mede a qualidade da conexão com cada pessoa. */
const QUALITY_POLL_MS = 2000;

/** O que a medição precisa saber da chamada. */
export interface QualityHost {
  selfId: () => Id | null;
  peers: () => ReadonlyMap<Id, { pc: RTCPeerConnection }>;
  isBot: (userId: Id) => boolean | undefined;
  /** A cada mudança; vazio quando a chamada acaba. */
  onQuality: (quality: Record<Id, ConnectionQuality>) => void;
}

export class QualityMonitor {
  /** As últimas leituras de rede de cada pessoa. */
  private readonly samples = new Map<Id, QualitySample[]>();
  private published: Record<Id, ConnectionQuality> = {};
  private timer: ReturnType<typeof setInterval> | null = null;
  private measuring = false;

  constructor(private readonly host: QualityHost) {}

  start(): void {
    this.timer = setInterval(() => void this.measure(), QUALITY_POLL_MS);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.samples.clear();
    this.publish({});
  }

  /** A pessoa saiu: as leituras dela não valem mais. */
  forget(userId: Id): void {
    this.samples.delete(userId);
  }

  /** Lê as estatísticas de cada conexão de voz e avisa a qualidade, quando ela muda. */
  private async measure(): Promise<void> {
    const selfId = this.host.selfId();
    if (this.measuring || !selfId) return;
    this.measuring = true;
    try {
      const quality: Record<Id, ConnectionQuality> = {};
      for (const [peerId, peer] of [...this.host.peers()]) {
        // O bot de música é um programa no servidor: a conexão dele não diz nada sobre a internet de ninguém.
        if (this.host.isBot(peerId)) continue;
        const state = peer.pc.connectionState;
        if (state === 'disconnected' || state === 'failed') {
          quality[peerId] = { level: 'poor', rttMs: null, lossPercent: null, jitterMs: null };
          continue;
        }
        if (state !== 'connected') continue;
        const sample = audioSample(await peer.pc.getStats());
        if (!sample || !this.host.peers().has(peerId)) continue;
        const history = this.samples.get(peerId) ?? [];
        history.push(sample);
        history.splice(0, history.length - 10);
        this.samples.set(peerId, history);
        const assessed = assess(history);
        if (assessed) quality[peerId] = assessed;
      }
      const own = ownLevel(Object.values(quality).map((q) => q.level));
      if (own) quality[selfId] = { level: own, rttMs: null, lossPercent: null, jitterMs: null };
      // Se você saiu da chamada enquanto lia as estatísticas, esta leitura já não vale.
      if (this.host.selfId() === selfId) this.publish(quality);
    } catch (err) {
      console.warn('[voz] falha ao medir a conexão', err);
    } finally {
      this.measuring = false;
    }
  }

  private publish(quality: Record<Id, ConnectionQuality>): void {
    // Só avisa quando algo muda (a tela não precisa refazer-se a cada leitura igual).
    if (JSON.stringify(quality) === JSON.stringify(this.published)) return;
    this.published = quality;
    this.host.onQuality(quality);
  }
}
