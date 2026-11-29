// Atalhos para os testes do site: criar uma pessoa (contexto de navegador próprio, já logada), a tela simulada para
// transmitir e o que se repete nas conversas.

import { expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { CHANGELOG } from '../../shared/src/changelog.js';

export const PIN = '4827';
let counter = 0;

/** Um nome único por pessoa: os testes dividem o mesmo banco. */
export const uniqueName = (label: string) => `${label} ${Date.now().toString(36).slice(-4)}${++counter}`;

export interface Person {
  name: string;
  context: BrowserContext;
  page: Page;
}

/**
 * `getDisplayMedia` falso: uma tela de `width`×`height` desenhada num canvas, no lugar do seletor de tela do sistema,
 * que um teste automático não consegue operar.
 */
const FAKE_SCREEN = ({
  label,
  color,
  width,
  height,
  after,
}: {
  label: string;
  color: string;
  width: number;
  height: number;
  after?: { width: number; height: number };
}) => {
  let captures = 0;
  navigator.mediaDevices.getDisplayMedia = async () => {
    // Da segunda captura em diante (trocar de janela no meio da transmissão), o tamanho pode ser outro.
    const size = captures++ > 0 && after ? after : { width, height };
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const ctx = canvas.getContext('2d')!;
    let tick = 0;
    const draw = () => {
      tick++;
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, size.width, size.height);
      ctx.fillStyle = '#fff';
      ctx.font = '64px sans-serif';
      ctx.fillText(label, 60, 140);
      ctx.fillRect((tick * 8) % (size.width - 100), size.height - 140, 100, 100);
    };
    draw();
    setInterval(draw, 66);
    return canvas.captureStream(15);
  };
};

/**
 * A resposta do navegador sobre a placa de vídeo, fixa: o que o computador que roda o teste tem não pode mudar o resultado.
 * `ate-1080p60` imita uma placa que o Chromium usa até 1080p a 60 quadros e, acima disso, só a 30 (como uma RTX no Windows).
 */
const FAKE_GPU = ({ mode }: { mode: 'nenhuma' | 'ate-1080p60' }) => {
  if (typeof VideoEncoder === 'undefined') return;
  VideoEncoder.isConfigSupported = async (config: VideoEncoderConfig) => {
    const rate = config.width * config.height * (config.framerate ?? 30);
    return { supported: mode === 'ate-1080p60' && rate <= 1920 * 1088 * 60, config };
  };
};

/** Guarda cada conexão WebRTC que a página abre, para os testes lerem as estatísticas (a voz chegou de verdade?). */
const TRACK_PEERS = () => {
  const Original = window.RTCPeerConnection;
  const all: RTCPeerConnection[] = [];
  (window as unknown as { __peers: RTCPeerConnection[] }).__peers = all;
  window.RTCPeerConnection = new Proxy(Original, {
    construct(target, args: ConstructorParameters<typeof RTCPeerConnection>) {
      const pc = new target(...args);
      all.push(pc);
      return pc;
    },
  });
};

export interface FakeScreen {
  label?: string;
  color?: string;
  width?: number;
  height?: number;
  /** O tamanho da tela a partir da segunda captura: simula trocar de janela com a transmissão no ar. */
  after?: { width: number; height: number };
}

/** Abre o site numa janela nova, cria a conta (ou entra nela) e espera o app abrir. */
export async function openPerson(
  browser: Browser,
  label: string,
  options: {
    viewport?: { width: number; height: number };
    screen?: FakeScreen;
    name?: string;
    gpu?: 'nenhuma' | 'ate-1080p60';
    touch?: boolean;
    /** Para conta que já existe: sem isto, a janelinha "O que há de novo" abre por cima do que o teste vai clicar. */
    newsSeen?: boolean;
  } = {},
): Promise<Person> {
  const name = options.name ?? uniqueName(label);
  const context = await browser.newContext({
    viewport: options.viewport ?? { width: 1280, height: 800 },
    locale: 'pt-BR',
    acceptDownloads: true,
    // Celular de verdade: sem mouse (hover: none), com toque.
    ...(options.touch && { hasTouch: true, isMobile: true }),
  });
  await context.addInitScript(TRACK_PEERS);
  if (options.newsSeen) await context.addInitScript((id) => localStorage.setItem('coreto.news.seen', id), CHANGELOG[0]!.id);
  await context.addInitScript(FAKE_GPU, { mode: options.gpu ?? 'nenhuma' });
  if (options.screen) {
    const { label: screenLabel = `Tela de ${name}`, color = '#7a2d9e', width = 1280, height = 720, after } = options.screen;
    await context.addInitScript(FAKE_SCREEN, { label: screenLabel, color, width, height, after });
  }
  const page = await context.newPage();
  await signIn(page, name);
  return { name, context, page };
}

/** Entra com nome e PIN (cria a conta na primeira vez). */
export async function signIn(page: Page, name: string, pin = PIN): Promise<void> {
  await page.goto('/');
  await page.getByPlaceholder('Seu nome').fill(name);
  await page.getByPlaceholder('••••').fill(pin);
  await page.getByRole('button', { name: 'Entrar', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Mensagem para #geral' })).toBeVisible();
}

/** Escreve e envia uma mensagem no canal aberto. */
export async function send(page: Page, text: string): Promise<void> {
  const box = page.getByRole('textbox', { name: /^Mensagem para / });
  await box.fill(text);
  await box.press('Enter');
}

/**
 * A linha de uma mensagem na conversa, achada pelo texto. Uma resposta também cita o texto da original: `.first()` é a
 * original, que vem antes.
 */
export const messageRow = (page: Page, text: string) => page.locator('[data-message-id]').filter({ hasText: text });

/** Passa o mouse na mensagem (os botões de ação só aparecem assim) e devolve a linha dela. */
export async function hoverMessage(page: Page, text: string) {
  const row = messageRow(page, text).first();
  await row.hover();
  return row;
}

/** Entra na sala de voz "Sala de estar" e espera a chamada conectar. */
export async function joinCall(page: Page): Promise<void> {
  // O "Entrar em…" do botão é só uma dica (title): o nome dele é o do canal.
  await page.getByRole('button', { name: 'Sala de estar', exact: true }).click();
  await expect(page.getByText('Voz conectada')).toBeVisible();
}

/** Começa a transmitir a tela (a falsa, se a pessoa foi aberta com `screen`) e espera a prévia abrir no palco. */
export async function startScreen(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Tela', exact: true }).click();
  await page.getByRole('button', { name: 'Escolher tela' }).click();
  await expect(page.getByRole('region', { name: 'Sua tela' })).toBeVisible();
}

/**
 * O nível (em dB) de um tom de `hz` em cada lado do áudio que a página recebe das outras pessoas: o maior entre as
 * faixas recebidas. Silêncio vem como -200. Se o áudio chegar em mono, os dois lados vêm iguais.
 */
export function receivedToneLevels(page: Page, hz: number): Promise<{ left: number; right: number }> {
  return page.evaluate(async (frequency) => {
    const peers = (window as unknown as { __peers?: RTCPeerConnection[] }).__peers ?? [];
    const tracks = peers
      .filter((pc) => pc.connectionState === 'connected')
      .flatMap((pc) => pc.getReceivers().map((receiver) => receiver.track))
      .filter((track) => track.kind === 'audio' && track.readyState === 'live');
    const context = new AudioContext({ sampleRate: 48000 });
    await context.resume();
    const meters = tracks.map((track) => {
      const stream = new MediaStream([track]);
      // O Chrome só entrega o áudio remoto ao Web Audio se o fluxo também estiver ligado a um elemento.
      const element = new Audio();
      element.muted = true;
      element.srcObject = stream;
      void element.play().catch(() => {});
      // Força dois canais antes de separar: o que chega em mono aparece igual nos dois lados.
      const both = context.createGain();
      both.channelCount = 2;
      both.channelCountMode = 'explicit';
      context.createMediaStreamSource(stream).connect(both);
      const split = context.createChannelSplitter(2);
      both.connect(split);
      const analysers = [0, 1].map((channel) => {
        const analyser = context.createAnalyser();
        analyser.fftSize = 4096;
        analyser.smoothingTimeConstant = 0;
        split.connect(analyser, channel);
        return analyser;
      });
      return { element, analysers };
    });
    await new Promise((resolve) => setTimeout(resolve, 600));
    const level = (analyser: AnalyserNode) => {
      const data = new Float32Array(analyser.frequencyBinCount);
      analyser.getFloatFrequencyData(data);
      const bin = Math.round(frequency / (context.sampleRate / analyser.fftSize));
      return Math.max(-200, ...data.slice(bin - 3, bin + 4));
    };
    const side = (channel: number) => Math.max(-200, ...meters.map((meter) => level(meter.analysers[channel]!)));
    const result = { left: side(0), right: side(1) };
    for (const meter of meters) meter.element.srcObject = null;
    await context.close();
    return result;
  }, hz);
}

/**
 * Conta os sons que saem na caixa de quem os toca: um áudio decodificado (o do quadro de som) ligado, por um ganho, à
 * saída do Web Audio. Chame antes de a página carregar (`context.addInitScript`) e leia com `ownSoundsHeard`.
 */
export const TRACK_OWN_SOUNDS = () => {
  const scope = window as unknown as { __ownSounds: number };
  scope.__ownSounds = 0;
  const fedByClip = new WeakSet<AudioNode>();
  const connect = AudioNode.prototype.connect as (this: AudioNode, ...args: unknown[]) => unknown;
  AudioNode.prototype.connect = function (this: AudioNode, ...args: unknown[]) {
    const [target] = args;
    if (this instanceof AudioBufferSourceNode && target instanceof AudioNode) fedByClip.add(target);
    if (fedByClip.has(this) && target instanceof AudioDestinationNode) scope.__ownSounds++;
    return connect.apply(this, args);
  } as typeof AudioNode.prototype.connect;
};

export function ownSoundsHeard(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { __ownSounds: number }).__ownSounds);
}

/** Quantos bytes de voz a página já recebeu de outras pessoas (de todas as conexões WebRTC dela). */
export function audioBytesReceived(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const peers = (window as unknown as { __peers?: RTCPeerConnection[] }).__peers ?? [];
    let bytes = 0;
    for (const pc of peers) {
      (await pc.getStats()).forEach((report) => {
        if (report.type === 'inbound-rtp' && report.kind === 'audio') bytes += report.bytesReceived ?? 0;
      });
    }
    return bytes;
  });
}
