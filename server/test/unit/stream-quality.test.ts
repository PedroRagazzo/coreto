import { describe, expect, it } from 'vitest';
import {
  diagnoseStream,
  lightLayer,
  maxBitrate,
  MIN_VIEWER_BITRATE,
  resolutionScale,
  screenCaptureConstraints,
  screenSfuPlan,
  simulcastLayers,
  viewerBitrate,
  type QualityOptions,
  type StreamDiagnosisInput,
} from '../../../shared/src/stream-quality.js';

const options = (patch: Partial<QualityOptions> = {}): QualityOptions => ({ height: 1080, frameRate: 30, uploadMbps: 10, ...patch });

describe('viewerBitrate', () => {
  it('com poucos espectadores, usa o teto da qualidade escolhida', () => {
    expect(viewerBitrate(options(), 1)).toBe(maxBitrate(options()));
    expect(viewerBitrate(options({ height: 720 }), 1)).toBe(2_500_000);
  });

  it('divide o upload entre os espectadores', () => {
    // 10 Mbps × 70% = 7 Mbps: 1080p30 pede 4,5 Mbps (cabe para 1) e passa a 2,33 Mbps para 3.
    expect(viewerBitrate(options(), 1)).toBe(4_500_000);
    expect(viewerBitrate(options(), 3)).toBe(2_333_333);
    expect(viewerBitrate(options(), 6)).toBe(1_166_667);
  });

  it('um upload maior sustenta mais espectadores', () => {
    expect(viewerBitrate(options({ uploadMbps: 50 }), 3)).toBe(4_500_000);
    expect(viewerBitrate(options({ uploadMbps: 5 }), 3)).toBe(1_166_667);
  });

  it('nunca desce abaixo de um mínimo e trata zero espectadores como um', () => {
    expect(viewerBitrate(options({ uploadMbps: 5 }), 50)).toBe(MIN_VIEWER_BITRATE);
    expect(viewerBitrate(options(), 0)).toBe(viewerBitrate(options(), 1));
  });

  it('60 quadros pedem mais bits e 15 pedem menos', () => {
    expect(maxBitrate(options({ frameRate: 60 }))).toBe(6_750_000);
    expect(maxBitrate(options({ frameRate: 15 }))).toBe(2_700_000);
    expect(maxBitrate(options({ height: null }))).toBe(6_000_000);
  });
});

describe('teto pelo servidor de mídia', () => {
  it('é maior que na malha P2P, porque sai uma cópia só', () => {
    expect(maxBitrate(options(), 'sfu')).toBe(6_500_000);
    expect(maxBitrate(options({ frameRate: 60 }), 'sfu')).toBe(9_750_000);
    expect(maxBitrate(options({ height: 720 }), 'sfu')).toBe(3_500_000);
    expect(maxBitrate(options({ height: null }), 'sfu')).toBe(9_000_000);
  });

  it('o 2K (1440p) usa o teto mais alto, e 720p, 1080p e 2K sobem nessa ordem', () => {
    expect(maxBitrate(options({ height: 1440 }), 'sfu')).toBe(9_000_000);
    expect(maxBitrate(options({ height: 1440 }))).toBe(6_000_000);
    const at = (height: 720 | 1080 | 1440) => maxBitrate(options({ height, frameRate: 60 }), 'sfu');
    expect(at(720)).toBeLessThan(at(1080));
    expect(at(1080)).toBeLessThan(at(1440));
  });

  it('o upload informado ainda manda: 70% dele', () => {
    // 10 Mbps × 70% = 7 Mbps: 1080p60 pede 9,75 Mbps, então fica em 7.
    expect(viewerBitrate(options({ frameRate: 60 }), 1, 'sfu')).toBe(7_000_000);
    expect(viewerBitrate(options({ frameRate: 60, uploadMbps: 20 }), 1, 'sfu')).toBe(9_750_000);
  });

  it('sem dizer o caminho, as contas são as da malha P2P', () => {
    expect(viewerBitrate(options(), 1)).toBe(viewerBitrate(options(), 1, 'p2p'));
  });
});

describe('resolutionScale', () => {
  it('não reduz quando o bitrate dá para a resolução da tela', () => {
    expect(resolutionScale(1080, 4_500_000, 30)).toBe(1);
    expect(resolutionScale(720, 2_500_000, 30)).toBe(1);
  });

  it('reduz a imagem, em vez de deixá-la cheia de blocos, quando o bitrate é pouco', () => {
    // 1080p precisa de 3,5 Mbps a 30 fps; com 2 Mbps a imagem vai para 720p.
    expect(resolutionScale(1080, 2_000_000, 30)).toBeCloseTo(1080 / 720);
    // Com 700 kbps, 360p.
    expect(resolutionScale(1080, 700_000, 30)).toBeCloseTo(3);
  });

  it('60 quadros pedem mais bitrate para a mesma altura', () => {
    // 1080p a 60 fps precisa de 5,25 Mbps: com 4,5 Mbps cai para 900p.
    expect(resolutionScale(1080, 4_500_000, 60)).toBeCloseTo(1080 / 900);
  });

  it('jogo e vídeo (Fluidez) pedem mais bitrate por altura: a imagem encolhe antes de virar blocos', () => {
    // 1080p a 60 fps com 7 Mbps: texto ainda cabe em 1080p (5,25), movimento (7,35) não e vai para 900p.
    expect(resolutionScale(1080, 7_000_000, 60, 'sharp')).toBe(1);
    expect(resolutionScale(1080, 7_000_000, 60, 'smooth')).toBeCloseTo(1080 / 900);
    // Com bitrate de sobra, nada muda.
    expect(resolutionScale(1080, 10_000_000, 60, 'smooth')).toBe(1);
  });

  it('nunca aumenta a imagem e tolera altura desconhecida', () => {
    expect(resolutionScale(480, 6_000_000, 30)).toBe(1);
    expect(resolutionScale(0, 1_000_000, 30)).toBe(1);
  });

  it('com muito pouco bitrate, usa o menor degrau', () => {
    expect(resolutionScale(1080, 100_000, 30)).toBeCloseTo(3);
  });
});

describe('diagnoseStream', () => {
  const sending = (patch: Partial<StreamDiagnosisInput> = {}): StreamDiagnosisInput => ({
    role: 'sending',
    via: 'sfu',
    limit: 'none',
    encoder: 'hardware',
    lossPercent: 0,
    rttMs: 40,
    capKbps: 6_750,
    availableKbps: 12_000,
    freezes: 0,
    ...patch,
  });
  const receiving = (patch: Partial<StreamDiagnosisInput> = {}): StreamDiagnosisInput => ({
    ...sending({ role: 'receiving', limit: null, encoder: null, capKbps: null, availableKbps: null }),
    ...patch,
  });

  it('está tudo bem quando nada limita', () => {
    expect(diagnoseStream(sending())).toBeNull();
    expect(diagnoseStream(receiving())).toBeNull();
  });

  it('escolheu a placa de vídeo e o processador codifica: avisa antes de qualquer outro limite', () => {
    expect(diagnoseStream(sending({ wantedEncoder: 'hardware', encoder: 'software' }))).toBe('gpu-not-used');
    expect(diagnoseStream(sending({ wantedEncoder: 'hardware', encoder: 'software', limit: 'cpu', via: 'p2p' }))).toBe('gpu-not-used');
  });

  it('a placa de vídeo codificando, ou o processador escolhido, não gera o aviso', () => {
    expect(diagnoseStream(sending({ wantedEncoder: 'hardware', encoder: 'hardware' }))).toBeNull();
    expect(diagnoseStream(sending({ wantedEncoder: 'hardware', encoder: null }))).toBeNull();
    expect(diagnoseStream(sending({ wantedEncoder: 'software', encoder: 'software' }))).toBeNull();
  });

  it('o computador no limite: sugere H.264 se é o processador que codifica pelo servidor de mídia', () => {
    expect(diagnoseStream(sending({ limit: 'cpu', encoder: 'software' }))).toBe('cpu-software');
    expect(diagnoseStream(sending({ limit: 'cpu', encoder: 'hardware' }))).toBe('cpu');
    expect(diagnoseStream(sending({ limit: 'cpu', encoder: 'software', via: 'p2p' }))).toBe('cpu');
  });

  it('já em H.264 e ainda no processador: não manda trocar de codec, avisa que a placa não está sendo usada', () => {
    expect(diagnoseStream(sending({ limit: 'cpu', encoder: 'software', codec: 'H264' }))).toBe('cpu-software-h264');
    expect(diagnoseStream(sending({ limit: 'cpu', encoder: 'software', codec: 'VP8' }))).toBe('cpu-software');
    expect(diagnoseStream(sending({ limit: 'cpu', encoder: 'software', codec: null }))).toBe('cpu-software');
    expect(diagnoseStream(sending({ limit: 'cpu', encoder: 'hardware', codec: 'H264' }))).toBe('cpu');
  });

  it('a internet no limite, pelo servidor ou direto', () => {
    expect(diagnoseStream(sending({ limit: 'bandwidth' }))).toBe('bandwidth-sfu');
    expect(diagnoseStream(sending({ limit: 'bandwidth', via: 'p2p' }))).toBe('bandwidth-p2p');
  });

  it('a rede comportar bem menos que o teto pedido aponta o caminho como gargalo, mesmo sem aviso do navegador', () => {
    expect(diagnoseStream(sending({ availableKbps: 3_000 }))).toBe('path-limit');
    expect(diagnoseStream(sending({ availableKbps: 6_000 }))).toBeNull();
    expect(diagnoseStream(sending({ availableKbps: null }))).toBeNull();
  });

  it('a captura entregando bem menos quadros que o pedido aponta a origem (jogo, placa), não o codificador nem a rede', () => {
    expect(diagnoseStream(sending({ captureFps: 32, targetFps: 60 }))).toBe('capture-limited');
    expect(diagnoseStream(sending({ captureFps: 58, targetFps: 60 }))).toBeNull();
    expect(diagnoseStream(sending({ captureFps: 42, targetFps: 60 }))).toBeNull(); // 70% do pedido ainda é aceitável
    expect(diagnoseStream(sending({ captureFps: 41, targetFps: 60 }))).toBe('capture-limited');
  });

  it('captura parada (tela sem movimento), ou sem dados, não gera aviso', () => {
    expect(diagnoseStream(sending({ captureFps: 0, targetFps: 60 }))).toBeNull();
    expect(diagnoseStream(sending({ captureFps: null, targetFps: 60 }))).toBeNull();
    expect(diagnoseStream(sending({ captureFps: 20, targetFps: null }))).toBeNull();
  });

  it('o computador ou a internet no limite continuam sendo o aviso, mesmo com a captura baixa', () => {
    expect(diagnoseStream(sending({ limit: 'cpu', captureFps: 20, targetFps: 60 }))).toBe('cpu');
    expect(diagnoseStream(sending({ limit: 'bandwidth', captureFps: 20, targetFps: 60 }))).toBe('bandwidth-sfu');
  });

  it('quem assiste nunca recebe o aviso da captura', () => {
    expect(diagnoseStream(receiving({ captureFps: 10, targetFps: 60 }))).toBeNull();
  });

  it('perda com ida e volta longa explica a travada: retransmitir demora', () => {
    expect(diagnoseStream(sending({ lossPercent: 5, rttMs: 250 }))).toBe('loss-far');
    expect(diagnoseStream(sending({ lossPercent: 5, rttMs: 30 }))).toBe('loss');
    expect(diagnoseStream(sending({ lossPercent: 5, rttMs: null }))).toBe('loss');
  });

  it('quem assiste: travadas com perda é a rede; sem perda, a origem manda poucos quadros', () => {
    expect(diagnoseStream(receiving({ freezes: 3, lossPercent: 2 }))).toBe('freezes-loss');
    expect(diagnoseStream(receiving({ freezes: 3, lossPercent: 0 }))).toBe('freezes-source');
    expect(diagnoseStream(receiving({ freezes: 1 }))).toBeNull();
    expect(diagnoseStream(receiving({ lossPercent: 6 }))).toBe('loss');
  });
});

describe('screenCaptureConstraints', () => {
  it('pede a largura junto com a altura, numa caixa 16:9', () => {
    expect(screenCaptureConstraints(60, 1080)).toEqual({
      frameRate: { ideal: 60, max: 60 },
      width: { ideal: 1920, max: 1920 },
      height: { ideal: 1080, max: 1080 },
    });
    expect(screenCaptureConstraints(30, 720)).toMatchObject({ width: { ideal: 1280, max: 1280 }, height: { ideal: 720, max: 720 } });
    expect(screenCaptureConstraints(60, 1440)).toMatchObject({ width: { ideal: 2560, max: 2560 }, height: { ideal: 1440, max: 1440 } });
  });

  it('Original: só os quadros por segundo, sem limite de tamanho', () => {
    expect(screenCaptureConstraints(60, null)).toEqual({ frameRate: { ideal: 60, max: 60 } });
  });
});

describe('simulcast da tela no servidor de mídia', () => {
  it('imagem pequena demais não ganha camadas extras', () => {
    expect(simulcastLayers(1_000_000, 480)).toEqual([]);
    expect(simulcastLayers(1_000_000, 539)).toEqual([]);
  });

  it('de 540p a 719p ganha uma camada na metade do tamanho, com um quarto dos bits', () => {
    expect(simulcastLayers(2_000_000, 540)).toEqual([{ scale: 2, bitrate: 500_000 }]);
  });

  it('de 720p para cima ganha duas camadas: um quarto e metade do tamanho, em ordem crescente', () => {
    expect(simulcastLayers(8_000_000, 1080)).toEqual([
      { scale: 4, bitrate: 500_000 },
      { scale: 2, bitrate: 2_000_000 },
    ]);
  });

  it('nenhuma camada pede menos que o mínimo', () => {
    const [low] = simulcastLayers(900_000, 720);
    expect(low.bitrate).toBe(150_000);
  });
});

describe('plano da tela no servidor de mídia', () => {
  const plan = (patch: Partial<QualityOptions> = {}, priority: 'sharp' | 'smooth' = 'smooth', height = 1080) =>
    screenSfuPlan(options({ frameRate: 60, uploadMbps: 50, ...patch }), priority, Math.round((height * 16) / 9), height);

  it('com upload de sobra, a camada de cima segue o teto da qualidade, na imagem inteira', () => {
    const result = plan();
    expect(result.bitrate).toBe(9_750_000);
    expect(result.scale).toBe(1);
    expect(result.layers.map((layer) => layer.scale)).toEqual([4, 2]);
  });

  it('com upload justo, a soma das camadas cabe nos 70% do upload (a de cima cede)', () => {
    // 10 Mbps × 70% = 7 Mbps no total; a soma de todas as camadas é 1,3125 vezes a de cima.
    const result = plan({ uploadMbps: 10 });
    const total = result.layers.reduce((sum, layer) => sum + layer.bitrate, result.bitrate);
    expect(total).toBeLessThanOrEqual(7_000_000);
    expect(result.bitrate).toBeGreaterThan(5_000_000);
  });

  it('a imagem encolhida pelo bitrate pequeno decide as camadas de baixo (elas se contam a partir da camada de cima)', () => {
    // Com pouco upload a camada de cima encolhe; as de baixo precisam ser menores que ela.
    const result = plan({ uploadMbps: 2 });
    expect(result.scale).toBeGreaterThan(1);
    const topHeight = 1080 / result.scale;
    for (const layer of result.layers) expect(topHeight / layer.scale).toBeLessThan(topHeight);
  });

  it('um upload muito pequeno deixa a camada de cima pequena demais para ter camadas extras', () => {
    expect(plan({ uploadMbps: 0.5 }).layers).toEqual([]);
  });

  it('sem saber o tamanho da imagem, não há camadas extras', () => {
    expect(screenSfuPlan(options(), 'sharp', 0, 0).layers).toEqual([]);
  });
});

describe('lightLayer (a versão "Leve" de quem assiste)', () => {
  // O servidor de mídia numera as camadas a partir da menor: 0, 1, 2.
  it('é a camada de metade do tamanho, com três ou com duas camadas', () => {
    expect(lightLayer(3)).toBe(1);
    expect(lightLayer(2)).toBe(0);
  });

  it('com um tamanho só, não há versão leve', () => {
    expect(lightLayer(1)).toBeNull();
    expect(lightLayer(0)).toBeNull();
  });
});
