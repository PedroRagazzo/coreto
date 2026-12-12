// Quanto de qualidade cabe numa transmissão de tela, dado o upload de quem transmite e
// quantas pessoas assistem. No Coreto cada espectador recebe uma cópia do vídeo (malha
// P2P), então o upload se divide entre eles.

export interface QualityOptions {
  /** Altura máxima em pixels (1440 = "2K"); `null` = resolução original da tela. */
  height: 720 | 1080 | 1440 | null;
  frameRate: 15 | 30 | 60;
  /** Velocidade de envio (upload) da internet de quem transmite, em Mbps. */
  uploadMbps: number;
}

/** 60 quadros pedem mais bits; 15, menos. */
const fpsFactor = (frameRate: number) => (frameRate === 60 ? 1.5 : frameRate === 15 ? 0.6 : 1);

/** Por onde a imagem vai: pelo servidor de mídia (uma cópia só) ou direto entre os navegadores (uma por espectador). */
export type StreamRoute = 'sfu' | 'p2p';

/**
 * Teto de bits por segundo do vídeo de cada espectador, por altura × quadros. Pelo servidor de mídia o upload não se
 * divide, então o teto é maior: jogo rápido muda a imagem toda a cada quadro e fica cheio de blocos com pouco bitrate.
 */
export function maxBitrate({ height, frameRate }: Pick<QualityOptions, 'height' | 'frameRate'>, via: StreamRoute = 'p2p'): number {
  const base =
    via === 'sfu'
      ? height === 720 ? 3_500_000 : height === 1080 ? 6_500_000 : 9_000_000
      : height === 720 ? 2_500_000 : height === 1080 ? 4_500_000 : 6_000_000;
  // 1440 ("2K") e a resolução original usam o teto mais alto.
  return fpsFactor(frameRate) * base;
}

/** Fração do upload usada pela transmissão: o resto fica para voz, câmera e o resto da casa. */
const UPLOAD_SHARE = 0.7;
export const MIN_VIEWER_BITRATE = 400_000;

/**
 * Bitrate de cada espectador: o teto da qualidade escolhida, ou a parte dele no upload disponível,
 * o que for menor. Sem esta divisão, três ou quatro cópias brigam pela mesma internet e todas
 * ficam ruins.
 */
export function viewerBitrate(options: QualityOptions, viewers: number, via: StreamRoute = 'p2p'): number {
  const share = (options.uploadMbps * 1_000_000 * UPLOAD_SHARE) / Math.max(1, viewers);
  return Math.round(Math.max(MIN_VIEWER_BITRATE, Math.min(maxBitrate(options, via), share)));
}

/** Quanto de bitrate cada altura pede para ficar nítida a 30 quadros por segundo (texto e telas). */
const HEIGHT_LADDER = [
  { height: 1440, bitrate: 6_000_000 },
  { height: 1080, bitrate: 3_500_000 },
  { height: 900, bitrate: 2_600_000 },
  { height: 720, bitrate: 1_800_000 },
  { height: 540, bitrate: 1_000_000 },
  { height: 360, bitrate: 600_000 },
] as const;

/** Imagem em movimento (jogo, vídeo) pede mais bits por pixel que tela parada: a escada acima vale para texto. */
const MOTION_FACTOR = 1.4;

/** O que pedir à captura de tela (`getDisplayMedia` e `applyConstraints`). */
export interface ScreenCaptureConstraints {
  frameRate: { ideal: number; max: number };
  width?: { ideal: number; max: number };
  height?: { ideal: number; max: number };
}

/**
 * A captura de tela dentro de uma caixa 16:9 de `height` de altura, com a largura pedida junto. Só com a altura, o Chromium
 * escolhe a largura sozinho, e no app de um amigo isso deu 1080×608 com o 1080p escolhido (a largura saiu igual à altura);
 * já a opção "Original" (sem limite nenhum) entregou 1920×1080. Com os dois lados pedidos não há o que escolher. Uma tela
 * 16:9 sai em `height`, uma mais larga (21:9) cabe na caixa e sai um pouco menor, sem distorcer. O Chromium nunca amplia.
 * `null` (Original): sem limite de tamanho, a captura sai do tamanho da tela.
 */
export function screenCaptureConstraints(frameRate: number, height: number | null): ScreenCaptureConstraints {
  const constraints: ScreenCaptureConstraints = { frameRate: { ideal: frameRate, max: frameRate } };
  if (height) {
    const width = Math.round((height * 16) / 9);
    constraints.width = { ideal: width, max: width };
    constraints.height = { ideal: height, max: height };
  }
  return constraints;
}

/**
 * Quanto reduzir a imagem para ela caber no bitrate disponível. Com pouco bitrate, uma imagem
 * menor e nítida é melhor que uma grande e cheia de blocos. 1 = sem redução. Na prioridade `smooth`
 * (jogos e vídeos) cada altura pede mais bitrate, então a imagem encolhe antes de virar blocos.
 */
export function resolutionScale(sourceHeight: number, bitrate: number, frameRate: number, priority: 'sharp' | 'smooth' = 'sharp'): number {
  if (!sourceHeight) return 1;
  const need = fpsFactor(frameRate) * (priority === 'smooth' ? MOTION_FACTOR : 1);
  const fits = HEIGHT_LADDER.find((step) => step.bitrate * need <= bitrate) ?? HEIGHT_LADDER[HEIGHT_LADDER.length - 1];
  return Math.max(1, sourceHeight / Math.min(fits.height, sourceHeight));
}

// ── Simulcast no servidor de mídia ───────────────────────────────────────────
// Quem transmite manda a tela em mais de um tamanho; o servidor entrega a cada espectador o que a internet dele aguenta.
// Sem isso, quem tem download fraco ou perde pacotes recebe a mesma imagem pesada de quem tem fibra, e trava.

/** Uma camada extra, mais leve que a de cima: `scale` é quantas vezes ela é menor (2 = metade da largura e da altura). */
export interface SimulcastLayer {
  scale: 2 | 4;
  bitrate: number;
}

/** Nenhuma camada pede menos que isto: abaixo, o codificador entrega só blocos. */
const MIN_LAYER_BITRATE = 150_000;

/**
 * As camadas extras para uma camada de cima com `topHeight` de altura e `topBitrate` de bits: a metade do tamanho (um quarto
 * dos bits) e, se a imagem é grande, também um quarto do tamanho. Em ordem crescente. Imagem abaixo de 540p já é pequena:
 * fica uma camada só.
 */
export function simulcastLayers(topBitrate: number, topHeight: number): SimulcastLayer[] {
  if (topHeight < 540) return [];
  const layer = (scale: 2 | 4): SimulcastLayer => ({ scale, bitrate: Math.max(MIN_LAYER_BITRATE, Math.round(topBitrate / scale ** 2)) });
  return topHeight >= 720 ? [layer(4), layer(2)] : [layer(2)];
}

export interface ScreenSfuPlan {
  /** Bitrate da camada de cima. */
  bitrate: number;
  /** Quanto a camada de cima é reduzida em relação à captura (1 = tamanho inteiro). */
  scale: number;
  /** As camadas extras, em ordem crescente; vazio = uma camada só. */
  layers: SimulcastLayer[];
}

/**
 * Como a tela sai pelo servidor de mídia: o bitrate e o tamanho da camada de cima e as camadas extras. As camadas extras
 * também gastam upload, então a de cima cede o necessário para a soma de todas caber nos 70% do upload (se o upload
 * sobra, ela segue o teto da qualidade escolhida). `sourceHeight` 0 (tamanho desconhecido) deixa uma camada só.
 */
export function screenSfuPlan(options: QualityOptions, priority: 'sharp' | 'smooth', sourceWidth: number, sourceHeight: number): ScreenSfuPlan {
  const settle = (bitrate: number) => {
    const scale = resolutionScale(sourceHeight, bitrate, options.frameRate, priority);
    return { bitrate, scale, layers: sourceHeight > 0 && sourceWidth > 0 ? simulcastLayers(bitrate, sourceHeight / scale) : [] };
  };
  // O número de camadas depende do tamanho da de cima, que depende do bitrate, que depende do número de camadas:
  // um primeiro palpite com o bitrate inteiro e uma segunda conta com o desconto das camadas.
  const guess = settle(viewerBitrate(options, 1, 'sfu'));
  const overhead = guess.layers.reduce((sum, layer) => sum + 1 / layer.scale ** 2, 1);
  return settle(viewerBitrate(options, overhead, 'sfu'));
}

/**
 * A camada que a opção "Leve" de quem assiste pede ao servidor de mídia: a de metade do tamanho. O servidor numera a partir
 * da menor (0, 1, 2), então com três camadas é a do meio e com duas é a de baixo. `null` se a tela sai num tamanho só.
 */
export function lightLayer(layerCount: number): 0 | 1 | null {
  if (layerCount >= 3) return 1;
  return layerCount === 2 ? 0 : null;
}

// ── Diagnóstico em palavras ──────────────────────────────────────────────────

/** Os números de uma transmissão que o diagnóstico lê (as estatísticas do painel, mais o teto e a estimativa da rede). */
export interface StreamDiagnosisInput {
  role: 'sending' | 'receiving';
  via: StreamRoute;
  /** Só ao transmitir: o que o navegador diz que limita a qualidade. */
  limit: 'none' | 'bandwidth' | 'cpu' | 'other' | null;
  /** Só ao transmitir: quem codifica o vídeo. */
  encoder: 'hardware' | 'software' | null;
  /** O codec em uso (H264, VP8...), se o navegador diz. */
  codec?: string | null;
  lossPercent: number;
  rttMs: number | null;
  /** Só ao transmitir: o teto de bitrate pedido ao codificador, para cada espectador (kbps). */
  capKbps: number | null;
  /** Só ao transmitir: quanto a rede estima que comporta até o servidor (ou até o espectador), em kbps. */
  availableKbps: number | null;
  /** Só ao transmitir: quantos quadros por segundo a captura da tela entrega, antes do codificador (`null` se o navegador não diz). */
  captureFps?: number | null;
  /** Só ao transmitir: os quadros por segundo pedidos nas configurações. */
  targetFps?: number | null;
  /** Só ao transmitir: quem a pessoa escolheu para codificar (placa de vídeo ou processador). */
  wantedEncoder?: 'hardware' | 'software' | null;
  /** Só ao assistir: quantas vezes a imagem congelou nos últimos 30 segundos. */
  freezes: number;
}

export type StreamAdvice =
  | 'gpu-not-used'
  | 'capture-limited'
  | 'cpu-software'
  | 'cpu-software-h264'
  | 'cpu'
  | 'bandwidth-sfu'
  | 'bandwidth-p2p'
  | 'path-limit'
  | 'loss-far'
  | 'loss'
  | 'freezes-loss'
  | 'freezes-source';

/** Perda de pacotes a partir da qual vale avisar. */
const LOSS_ALERT_PERCENT = 3;
/** Ida e volta (ms) a partir da qual uma retransmissão já aparece como travada. */
const FAR_RTT_MS = 150;
/** A rede comporta menos que esta fração do teto pedido: o caminho é o gargalo, não o computador. */
const PATH_LIMIT_RATIO = 0.75;
/** Travadas em 30 s a partir das quais vale avisar (uma só passa despercebida). */
const FREEZE_ALERT = 2;
/** A captura entrega menos que esta fração dos quadros pedidos: o limite vem da origem (jogo, placa), não do codificador nem da rede. */
const CAPTURE_SHORT_RATIO = 0.7;

/** A principal causa de uma imagem ruim, a partir dos números; `null` se está tudo bem. */
export function diagnoseStream(input: StreamDiagnosisInput): StreamAdvice | null {
  if (input.role === 'sending') {
    // Escolheu a placa de vídeo e o navegador mesmo assim codifica no processador: vale avisar antes de qualquer outro limite.
    if (input.wantedEncoder === 'hardware' && input.encoder === 'software') return 'gpu-not-used';
    if (input.limit === 'cpu') {
      if (input.encoder !== 'software' || input.via !== 'sfu') return 'cpu';
      // Já em H.264 e mesmo assim no processador: trocar de codec não adianta, o navegador não está usando a placa.
      return input.codec?.toLowerCase() === 'h264' ? 'cpu-software-h264' : 'cpu-software';
    }
    if (input.limit === 'bandwidth') return input.via === 'sfu' ? 'bandwidth-sfu' : 'bandwidth-p2p';
    // Captura parada (0) é tela sem movimento, não defeito: só avisa quando ela entrega quadros, mas bem menos que o pedido.
    const { captureFps, targetFps } = input;
    if (captureFps != null && targetFps != null && captureFps > 0 && captureFps < targetFps * CAPTURE_SHORT_RATIO) return 'capture-limited';
    if (input.availableKbps !== null && input.capKbps !== null && input.availableKbps < input.capKbps * PATH_LIMIT_RATIO) return 'path-limit';
    if (input.lossPercent > LOSS_ALERT_PERCENT) return input.rttMs !== null && input.rttMs > FAR_RTT_MS ? 'loss-far' : 'loss';
    return null;
  }
  if (input.freezes >= FREEZE_ALERT) return input.lossPercent > 1 ? 'freezes-loss' : 'freezes-source';
  if (input.lossPercent > LOSS_ALERT_PERCENT) return 'loss';
  return null;
}
