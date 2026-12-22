// Os números do painel de estatísticas da transmissão (e da resolução adaptável), lidos do WebRTC.

import { encoderKindOf } from '@shared/h264';
import { LossMeter } from '@shared/loss-meter';
import type { Id } from '@shared/models';
import { networkPath, worstPath, type NetworkPath } from '@shared/network-path';
import { viewerBitrate } from '@shared/stream-quality';
import type { Peer } from './peer';
import { availableOutgoing, codecName, currentRoundTrip } from './rtc-report';
import { sfuPlan, sizingOptions, supportsH264, type ScreenState } from './screen';

/** Como uma transmissão de tela está indo, no último segundo. */
export interface StreamStats {
  role: 'sending' | 'receiving';
  width: number;
  height: number;
  fps: number;
  /** Quilobits por segundo (somando os espectadores, quando você transmite). */
  kbps: number;
  lossPercent: number;
  rttMs: number | null;
  codec: string | null;
  /** Só ao transmitir: o que está limitando a qualidade (`cpu` = seu computador, `bandwidth` = sua internet). */
  limit: 'none' | 'bandwidth' | 'cpu' | 'other' | null;
  /** Só ao transmitir: para quantas pessoas o vídeo está indo. */
  viewers: number;
  /** Por onde a imagem passa: pelo servidor de mídia (uma cópia só) ou direto entre os navegadores (uma cópia por espectador). */
  via: 'sfu' | 'p2p';
  /** Só ao transmitir: quem codifica o vídeo, a placa de vídeo ou o processador (`null` se o navegador não diz). */
  encoder: 'hardware' | 'software' | null;
  /** Só ao transmitir: o teto de bitrate pedido ao codificador, para cada espectador (kbps). */
  capKbps: number | null;
  /** Só ao transmitir: quanto a rede estima que comporta até o servidor (ou até o espectador), em kbps; `null` se o navegador não diz. */
  availableKbps: number | null;
  /** Só ao transmitir: quadros por segundo que a captura da tela entrega, antes do codificador (`null` se o navegador não diz). */
  captureFps: number | null;
  /** Só ao transmitir: os quadros por segundo pedidos nas configurações. */
  targetFps: number | null;
  /** Só ao transmitir: quem a pessoa escolheu para codificar, a placa de vídeo ou o processador. */
  wantedEncoder: 'hardware' | 'software' | null;
  /** Só ao transmitir: o tamanho que a captura da tela entrega, antes do codificador (`null` se o navegador não diz). */
  captureSize: { width: number; height: number } | null;
  /** O que está sendo capturado, como o sistema informa: tela inteira, janela ou aba (`null` se não informa). */
  captureSurface: 'monitor' | 'window' | 'browser' | null;
  /** Só ao transmitir: quanto o envio reduz a imagem da captura (1 = sem redução), como está nos parâmetros do emissor. */
  scaleDown: number | null;
  /**
   * Só ao transmitir pelo servidor de mídia: os tamanhos (altura, do maior para o menor) em que a tela sai agora, e quantas
   * camadas estão em pausa porque ninguém precisa delas. `null` se a tela sai num tamanho só.
   */
  layers: { heights: number[]; paused: number } | null;
  /** Só ao transmitir: o upload que a resolução adaptável usa nas contas (Mbps) e o que foi escolhido; `null` se não está reduzido. */
  autoUpload: { mbps: number; chosenMbps: number } | null;
  /** UDP ou TCP, direto ou pela retransmissão; `null` se o navegador não diz. */
  path: NetworkPath | null;
  /** Só ao assistir: quantas vezes a imagem congelou nos últimos 30 segundos. */
  freezes: number;
}

/** O tipo de captura que o sistema informa para a faixa (`displaySurface`). */
function surfaceOf(track: MediaStreamTrack | undefined): StreamStats['captureSurface'] {
  const surface = (track?.getSettings() as { displaySurface?: string } | undefined)?.displaySurface;
  return surface === 'monitor' || surface === 'window' || surface === 'browser' ? surface : null;
}

/** O que a leitura de quem transmite precisa saber. */
export interface SendingInput {
  /** Pelo servidor de mídia há um emissor só; pela malha, um por espectador. */
  via: 'sfu' | 'p2p';
  senders: { key: string; sender: RTCRtpSender }[];
  /** A transmissão no ar (`null` se acabou). */
  screen: () => ScreenState | null;
  /** Quantas pessoas assistem, pela lista da sala (pelo servidor de mídia o emissor não diz). */
  sfuViewers: () => number;
}

export class StreamStatsReader {
  /** Última leitura de bytes e quadros, para calcular por segundo. */
  private readonly statSamples = new Map<string, { at: number; bytes: number; frames: number }>();

  private rate(key: string, bytes: number, frames: number): { kbps: number; fps: number } {
    const at = performance.now();
    const before = this.statSamples.get(key);
    this.statSamples.set(key, { at, bytes, frames });
    if (!before || at <= before.at) return { kbps: 0, fps: 0 };
    const seconds = (at - before.at) / 1000;
    return { kbps: Math.max(0, ((bytes - before.bytes) * 8) / 1000 / seconds), fps: Math.max(0, (frames - before.frames) / seconds) };
  }

  /** A perda recente de cada caminho (os contadores do WebRTC são desde o começo). */
  private readonly loss = new LossMeter();

  /** Janelas de leituras de um contador que só cresce, para saber quanto ele subiu nos últimos segundos. */
  private readonly counterWindows = new Map<string, { at: number; value: number }[]>();

  private recentIncrease(key: string, value: number, windowMs = 30_000): number {
    const now = performance.now();
    const window = this.counterWindows.get(key) ?? [];
    window.push({ at: now, value });
    while (window.length > 1 && now - window[1].at >= windowMs) window.shift();
    this.counterWindows.set(key, window);
    return Math.max(0, value - window[0].value);
  }

  /** O que chega de quem você assiste: `sfuReceiver` se vem do servidor de mídia, senão pela conexão com `peer`. */
  async receiving(userId: Id, sfuReceiver: RTCRtpReceiver | null, peer: Peer | undefined): Promise<StreamStats | null> {
    const screenId = peer?.remoteMedia?.screen;
    const track = screenId ? peer?.remoteVideo.get(screenId)?.getVideoTracks()[0] : undefined;
    const receiver = sfuReceiver ?? (track && peer?.pc.getReceivers().find((r) => r.track === track));
    if (!receiver || (!sfuReceiver && !peer)) return null;

    const report = await receiver.getStats();
    const all = sfuReceiver || !peer ? report : await peer.pc.getStats();
    let inbound: Record<string, unknown> | undefined;
    report.forEach((stat) => {
      if (stat.type === 'inbound-rtp' && stat.kind === 'video') inbound = stat;
    });
    if (!inbound) return null;
    const received = Number(inbound['packetsReceived'] ?? 0);
    const lost = Number(inbound['packetsLost'] ?? 0);
    const { kbps, fps } = this.rate(`in:${userId}`, Number(inbound['bytesReceived'] ?? 0), Number(inbound['framesDecoded'] ?? 0));
    return {
      role: 'receiving',
      width: Number(inbound['frameWidth'] ?? 0),
      height: Number(inbound['frameHeight'] ?? 0),
      fps,
      kbps,
      lossPercent: this.loss.percent(`in:${userId}:${String(inbound['ssrc'] ?? '')}`, lost, received + lost, performance.now()),
      rttMs: currentRoundTrip(all),
      codec: codecName(report, inbound['codecId']),
      limit: null,
      viewers: 0,
      via: sfuReceiver ? 'sfu' : 'p2p',
      encoder: null,
      capKbps: null,
      availableKbps: null,
      captureFps: null,
      targetFps: null,
      wantedEncoder: null,
      captureSize: null,
      captureSurface: null,
      scaleDown: null,
      layers: null,
      autoUpload: null,
      path: networkPath(all),
      freezes: this.recentIncrease(`freeze:${userId}`, Number(inbound['freezeCount'] ?? 0)),
    };
  }

  /**
   * `quiet` lê sem mexer nas amostras de taxa (quadros e bits por segundo ficam em zero): é a leitura do ajuste automático, que não
   * pode encurtar a janela de medida do painel de estatísticas nem ser encurtada por ele.
   */
  async sending(input: SendingInput, quiet = false): Promise<StreamStats | null> {
    const { via, senders } = input;
    let width = 0;
    let height = 0;
    let fps = 0;
    let kbps = 0;
    let loss = 0;
    let rtt: number | null = null;
    let codec: string | null = null;
    let encoder: StreamStats['encoder'] = null;
    let worst = 0; // índice em `limits`: o pior limite entre os espectadores
    let viewers = 0;
    let available: number | null = null; // a menor estimativa da rede entre os caminhos
    let captureFps: number | null = null; // da captura da tela (a mesma para todos os caminhos)
    let captureSize: StreamStats['captureSize'] = null;
    let scaleDown: number | null = null;
    let layers: { heights: number[]; paused: number } | null = null;
    const limits = ['none', 'other', 'bandwidth', 'cpu'] as const;
    let path: NetworkPath | null = null;

    for (const { key, sender } of senders) {
      const report = await sender.getStats();
      // Com simulcast há uma linha por camada (e por camada também o retorno de quem recebe); sem, uma só.
      const outbounds: Record<string, unknown>[] = [];
      const remotes: Record<string, unknown>[] = [];
      report.forEach((stat) => {
        if (stat.type === 'outbound-rtp' && stat.kind === 'video') outbounds.push(stat);
        if (stat.type === 'remote-inbound-rtp' && stat.kind === 'video') remotes.push(stat);
        // A fonte de mídia é a própria faixa da captura: o que ela entrega, antes de o codificador receber.
        if (stat.type === 'media-source' && stat.kind === 'video' && Number.isFinite(stat.framesPerSecond)) {
          captureFps = Math.max(captureFps ?? 0, Number(stat.framesPerSecond));
        }
        if (stat.type === 'media-source' && stat.kind === 'video' && Number(stat['width']) > 0 && Number(stat['height']) > 0) {
          captureSize = { width: Number(stat['width']), height: Number(stat['height']) };
        }
      });
      // A escala que está valendo no emissor (a pedida por nós, a do LiveKit ou a que o navegador pôs sozinho): a da camada de
      // cima, que é a última quando há simulcast.
      const encodingList = sender.getParameters().encodings ?? [];
      const applied = Number(encodingList[encodingList.length - 1]?.scaleResolutionDownBy ?? 1);
      if (Number.isFinite(applied)) scaleDown = Math.max(scaleDown ?? 1, applied);
      // Camadas que o servidor de mídia pausou (ninguém recebe) ficam de fora, para não somarem imagem parada.
      const live = outbounds.filter((stat) => stat['active'] !== false);
      if (outbounds.length > 1) {
        layers = {
          heights: live.map((stat) => Number(stat['frameHeight'] ?? 0)).filter((h) => h > 0).sort((a, b) => b - a),
          paused: outbounds.length - live.length,
        };
      }
      if (live.length === 0) continue;
      viewers++;
      let topOutbound = live[0];
      for (const outbound of live) {
        const rate = quiet
          ? { kbps: 0, fps: 0 }
          : this.rate(`${key}:${String(outbound['ssrc'] ?? '')}`, Number(outbound['bytesSent'] ?? 0), Number(outbound['framesEncoded'] ?? 0));
        kbps += rate.kbps;
        fps = Math.max(fps, rate.fps);
        width = Math.max(width, Number(outbound['frameWidth'] ?? 0));
        height = Math.max(height, Number(outbound['frameHeight'] ?? 0));
        if (Number(outbound['frameWidth'] ?? 0) > Number(topOutbound['frameWidth'] ?? 0)) topOutbound = outbound;
        const reason = String(outbound['qualityLimitationReason'] ?? 'none');
        worst = Math.max(worst, reason === 'none' ? 0 : reason === 'cpu' ? 3 : reason === 'bandwidth' ? 2 : 1);
        const remote = remotes.find((stat) => stat['ssrc'] === outbound['ssrc']) ?? (remotes.length === 1 ? remotes[0] : undefined);
        if (remote) {
          const sent = Number(outbound['packetsSent'] ?? 0);
          const lost = Number(remote['packetsLost'] ?? 0);
          loss = Math.max(loss, this.loss.percent(`${key}:${String(outbound['ssrc'] ?? '')}`, lost, sent, performance.now()));
          const round = Number(remote['roundTripTime'] ?? NaN);
          if (Number.isFinite(round)) rtt = Math.max(rtt ?? 0, round * 1000);
        }
      }
      codec ??= codecName(report, topOutbound['codecId']);
      encoder ??= encoderKindOf(topOutbound);
      path = worstPath(path, networkPath(report));
      const estimate = availableOutgoing(report);
      if (estimate !== null) available = Math.min(available ?? estimate, estimate);
    }
    // No servidor de mídia o emissor é um só, então quem assiste vem da lista da sala.
    if (via === 'sfu' && viewers > 0) viewers = input.sfuViewers();
    const screen = input.screen();
    if (!screen) return null; // a transmissão acabou durante a leitura
    // Pelo servidor de mídia o teto é o da camada de cima (as camadas extras saem do mesmo upload, já descontadas).
    const sizing = sizingOptions(screen);
    const capBitrate = via === 'sfu' ? sfuPlan(sizing, screen.stream.getVideoTracks()[0], screen.publishedPlan).bitrate : viewerBitrate(sizing, viewers, via);
    const capKbps = viewers > 0 ? capBitrate / 1000 : null;
    return {
      role: 'sending',
      width,
      height,
      fps,
      kbps,
      lossPercent: loss,
      rttMs: rtt,
      codec,
      limit: limits[worst],
      viewers,
      via,
      encoder,
      capKbps,
      availableKbps: available,
      captureFps,
      targetFps: screen.options.frameRate,
      wantedEncoder: screen.options.codec === 'h264' && supportsH264() ? 'hardware' : 'software',
      captureSize,
      captureSurface: surfaceOf(screen.stream.getVideoTracks()[0]),
      scaleDown,
      layers,
      autoUpload: screen.adapt.reduced ? { mbps: screen.adapt.mbps, chosenMbps: screen.options.uploadMbps } : null,
      path,
      freezes: 0,
    };
  }
}
