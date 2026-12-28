// A conexão P2P com uma pessoa e o que sai por ela.

import type { IceRecovery } from '@shared/ice-recovery';
import { codecOrderFor } from '@shared/h264';
import type { DirectVoice, RemoteVoice } from './playback';
import type { ScreenShareOptions } from './screen';

export interface Peer {
  pc: RTCPeerConnection;
  /** Reinicia o ICE quando a conexão cai (ver `shared/src/ice-recovery.ts`). */
  recovery: IceRecovery;
  /** "Perfect negotiation": em colisão de ofertas, o lado educado cede. */
  polite: boolean;
  makingOffer: boolean;
  ignoreOffer: boolean;
  voice: RemoteVoice | DirectVoice | null;
  /** O microfone da pessoa, como chega: o fluxo e o receptor dele. */
  voiceSource: { stream: MediaStream; receiver: RTCRtpReceiver } | null;
  /** Seu microfone (e câmera/tela, se houver) já está nesta conexão. */
  sending: boolean;
  /** Ids dos fluxos de câmera e tela do outro lado (sinal `media`). */
  remoteMedia: { camera: string; screen: string } | null;
  /** Fluxos de vídeo recebidos, por id, até saber se são câmera ou tela. */
  remoteVideo: Map<string, MediaStream>;
  /** Transceptores do que você envia: tela (para quem assiste) e câmera (para todos). */
  screenVideo: RTCRtpTransceiver | null;
  screenAudio: RTCRtpTransceiver | null;
  cameraVideo: RTCRtpTransceiver | null;
  /** O codec que a vaga da tela foi preparada para preferir (placa de vídeo = h264, processador = vp8). */
  screenCodec: ScreenShareOptions['codec'] | null;
}

export type Slot = 'screenVideo' | 'screenAudio' | 'cameraVideo';

/**
 * Põe a faixa no transceptor da vaga (criando-o na primeira vez, o que
 * renegocia) ou tira com `null`, sem renegociar.
 */
export function sendTrack(
  peer: Peer,
  slot: Slot,
  track: MediaStreamTrack | null,
  carrier: MediaStream,
  encodings: RTCRtpEncodingParameters[],
): void {
  const transceiver = peer[slot];
  if (!transceiver) {
    if (!track) return;
    peer[slot] = peer.pc.addTransceiver(track, { direction: 'sendonly', streams: [carrier], sendEncodings: encodings });
    return;
  }
  void transceiver.sender.replaceTrack(track).catch((err: unknown) => console.warn('[voz] replaceTrack', err));
  if (track && encodings.length) void updateEncoding(transceiver.sender, encodings[0]);
}

/**
 * Pela malha P2P o navegador escolhe o codec sozinho; aqui a escolha da pessoa (placa de vídeo = H.264 nos perfis que a
 * placa codifica, processador = VP8) vai na frente da lista, e a negociação a respeita. Se a vaga já existia com outra
 * escolha, renegocia para valer.
 */
export function preferScreenCodec(peer: Peer, codec: ScreenShareOptions['codec']): void {
  const transceiver = peer.screenVideo;
  if (!transceiver || peer.screenCodec === codec) return;
  const changed = peer.screenCodec !== null;
  peer.screenCodec = codec;
  try {
    const ordered = codecOrderFor(RTCRtpSender.getCapabilities?.('video')?.codecs ?? [], codec);
    if (ordered) transceiver.setCodecPreferences(ordered);
    if (changed) void (peer.pc.onnegotiationneeded as ((event: Event) => unknown) | null)?.(new Event('negotiationneeded'));
  } catch (err) {
    console.warn('[voz] não deu para preferir o codec escolhido', err);
  }
}

export async function updateEncoding(
  sender: RTCRtpSender,
  encoding: RTCRtpEncodingParameters,
  degradationPreference?: RTCDegradationPreference,
  layer: 'first' | 'top' = 'first',
): Promise<void> {
  const params = sender.getParameters();
  if (!params.encodings?.length) return;
  if (degradationPreference) params.degradationPreference = degradationPreference;
  const target = params.encodings[layer === 'top' ? params.encodings.length - 1 : 0];
  target.maxBitrate = encoding.maxBitrate;
  target.maxFramerate = encoding.maxFramerate;
  if (encoding.scaleResolutionDownBy !== undefined) target.scaleResolutionDownBy = encoding.scaleResolutionDownBy;
  await sender.setParameters(params).catch((err: unknown) => console.warn('[voz] setParameters', err));
}
