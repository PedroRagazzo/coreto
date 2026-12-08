// A tela do lado de quem transmite: as opções, a captura e as contas do tamanho da imagem.

import { clampTopScale, type UploadGovernor } from '@shared/adaptive-upload';
import { screenCaptureConstraints, screenSfuPlan, type QualityOptions, type ScreenSfuPlan } from '@shared/stream-quality';
import { AppAudioFeed } from '../app-audio';
import { desktop } from '../desktop';
import type { ScreenPublishOptions } from '../sfu';
import type { PreviewCapture } from '../stream-preview';

/** Qualidade da transmissão de tela, como no seletor do Discord. */
export interface ScreenShareOptions {
  /** Altura máxima em pixels (1440 = "2K"); `null` = resolução original da tela. */
  height: 720 | 1080 | 1440 | null;
  frameRate: 15 | 30 | 60;
  /** Pede também o som (o Chrome oferece para abas e para a tela inteira no Windows). */
  audio: boolean;
  /**
   * O que sacrificar quando a internet ou o computador não dão conta: `sharp` mantém a
   * imagem nítida e deixa os quadros caírem (texto, código); `smooth` mantém a fluidez e
   * deixa a imagem perder resolução (jogos, vídeos).
   */
  priority: 'sharp' | 'smooth';
  /** Velocidade de envio (upload) da sua internet em Mbps, dividida entre quem assiste. */
  uploadMbps: 5 | 10 | 20 | 50;
  /**
   * Como o vídeo é codificado no servidor de mídia: H.264 costuma usar a placa de vídeo (60 fps estável em
   * 1080p); VP8 usa o processador. Pela malha P2P o navegador escolhe sozinho.
   */
  codec: 'h264' | 'vp8';
}

/** O que as contas do tamanho da imagem usam: as opções da tela com o upload que a internet comporta (não só o escolhido). */
export type SizingOptions = QualityOptions & { priority: 'sharp' | 'smooth' };

/**
 * A transmissão que está no ar.
 * `transport` diz por onde a tela sai: `pending` enquanto tenta o servidor de mídia (ninguém recebe
 * pela malha nesse meio-tempo, para a imagem não chegar duas vezes), `sfu` quando já está lá, `p2p`
 * quando não há servidor de mídia ou ele falhou.
 */
export interface ScreenState {
  stream: MediaStream;
  options: ScreenShareOptions;
  feed: AppAudioFeed | null;
  preview: PreviewCapture;
  transport: 'pending' | 'sfu' | 'p2p';
  /** O servidor de mídia caiu por um instante e a tela está na malha até ele voltar. */
  sfuInterrupted?: boolean;
  /** Ajusta o upload das contas do tamanho da imagem conforme a internet de verdade (ver `adaptScreen`). */
  adapt: UploadGovernor;
  /** Por onde a leitura da internet passou da última vez: ao mudar de caminho o ajuste recomeça. */
  adaptRoute?: 'sfu' | 'p2p';
  /** As camadas que a tela publicou no servidor de mídia por último: a de cima não encolhe até ficar do tamanho delas. */
  publishedPlan?: ScreenSfuPlan;
}

/** Este navegador sabe codificar H.264 para transmissão? */
export function supportsH264(): boolean {
  try {
    return (RTCRtpSender.getCapabilities?.('video')?.codecs ?? []).some((c) => c.mimeType.toLowerCase() === 'video/h264');
  } catch {
    return false;
  }
}

/**
 * O nome do que está sendo compartilhado, para a lista da sala: no app de desktop vem do seletor
 * ("Tela 1", o título da janela); no navegador, do rótulo da faixa, quando ele diz alguma coisa.
 */
export async function captureTitle(video: MediaStreamTrack): Promise<string> {
  const fromApp = await desktop?.getCaptureName?.().catch(() => null);
  if (fromApp) return fromApp;
  const label = video.label.trim();
  return label && !/^(screen|window|web-contents-media-stream|browser):/i.test(label) ? label : 'Tela compartilhada';
}

/** Abre o seletor de tela do navegador e devolve a captura (imagem e, se pedido, som). */
export async function captureScreen(options: ScreenShareOptions): Promise<{ stream: MediaStream; feed: AppAudioFeed | null; audioFailed: boolean }> {
  const constraints: MediaTrackConstraints = screenCaptureConstraints(options.frameRate, options.height);
  let stream: MediaStream;
  let audioFailed = false;
  // No app de desktop do Windows o som vem do helper (só o do programa escolhido), não do navegador.
  let feed = options.audio && desktop?.appAudio ? new AppAudioFeed(desktop.appAudio) : null;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: constraints, audio: options.audio });
  } catch (err) {
    feed?.close();
    feed = null;
    // Alguns sistemas não liberam o som (no app de desktop, "Could not start audio source"):
    // em vez de falhar, transmite só a imagem.
    if (!options.audio || !(err instanceof DOMException) || err.name !== 'NotReadableError') throw err;
    stream = await navigator.mediaDevices.getDisplayMedia({ video: constraints, audio: false });
    audioFailed = true;
  }
  if (feed) {
    try {
      const session = stream.getAudioTracks().length === 0 ? await desktop?.appAudio?.active() : null;
      if (session == null) {
        feed.close();
        feed = null;
        audioFailed = true;
      } else {
        feed.sessionId = session;
        stream.addTrack(await feed.track());
      }
    } catch (err) {
      // A captura já abriu: sem isto ela ficaria ativa (a borda amarela do Windows) sem ninguém para parar.
      stream.getTracks().forEach((track) => track.stop());
      feed?.close();
      throw err;
    }
  }
  return { stream, feed, audioFailed };
}

/** As opções da tela para as contas do tamanho da imagem: o upload é o que a internet comporta agora, não só o escolhido. */
export function sizingOptions(screen: ScreenState): SizingOptions {
  return { ...screen.options, uploadMbps: screen.adapt.mbps };
}

/**
 * Como a tela sai pelo servidor de mídia (camada de cima e camadas extras), para o tamanho que a captura tem agora. Com camadas
 * já publicadas (`published`), a de cima não encolhe até ficar do tamanho da maior camada extra.
 */
export function sfuPlan(options: SizingOptions, video: MediaStreamTrack | undefined, published?: ScreenSfuPlan): ScreenSfuPlan {
  const { width = 0, height = 0 } = video?.getSettings() ?? {};
  const plan = screenSfuPlan(options, options.priority, width, height);
  return { ...plan, scale: clampTopScale(plan.scale, published ?? null) };
}

export function sfuPublishOptions(screen: ScreenState, video: MediaStreamTrack | undefined): ScreenPublishOptions {
  const options = screen.options;
  const plan = sfuPlan(sizingOptions(screen), video);
  screen.publishedPlan = plan;
  return {
    plan,
    maxFramerate: options.frameRate,
    priority: options.priority,
    codec: options.codec === 'h264' && supportsH264() ? 'h264' : 'vp8',
  };
}
