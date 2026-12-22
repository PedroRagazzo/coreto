import { describe, expect, it } from 'vitest';
import { clampTopScale, UploadGovernor, type UploadSample } from '../../../shared/src/adaptive-upload.js';
import { screenSfuPlan } from '../../../shared/src/stream-quality.js';

const good: UploadSample = { sending: true, limitedByBandwidth: false, limitedByCpu: false, lossPercent: 0, availableKbps: 12_000 };
const starved = (availableKbps: number | null = 3_000): UploadSample => ({ sending: true, limitedByBandwidth: true, limitedByCpu: false, lossPercent: 0, availableKbps });

/** Anda `n` leituras (cada uma é ~3 s) com a mesma amostra. */
function feed(governor: UploadGovernor, sample: UploadSample, n: number): void {
  for (let i = 0; i < n; i++) governor.observe(sample);
}

/** Passa o aquecimento: nos primeiros segundos a estimativa de rede do navegador ainda está subindo e não vale. */
function warmUp(governor: UploadGovernor): void {
  feed(governor, good, 5);
}

describe('UploadGovernor', () => {
  it('começa no upload escolhido e sem ajuste', () => {
    const governor = new UploadGovernor(20);
    expect(governor.mbps).toBe(20);
    expect(governor.reduced).toBe(false);
  });

  it('nos primeiros segundos ignora a internet "limitada": a estimativa do navegador ainda está subindo', () => {
    const governor = new UploadGovernor(20);
    feed(governor, starved(400), 4);
    expect(governor.mbps).toBe(20);
  });

  it('uma leitura ruim isolada não muda nada; duas seguidas reduzem para o que a internet comporta', () => {
    const governor = new UploadGovernor(20);
    warmUp(governor);
    expect(governor.observe(starved(3_000))).toBe(false);
    expect(governor.mbps).toBe(20);
    expect(governor.observe(starved(3_000))).toBe(true);
    // 3 Mbps de estimativa × 1,2 (a transmissão usa 70% do upload e o resto fica de folga).
    expect(governor.mbps).toBeCloseTo(3.6, 5);
    expect(governor.reduced).toBe(true);
  });

  it('com o computador no limite não volta a subir: imagem maior pediria ainda mais dele', () => {
    const governor = new UploadGovernor(20);
    warmUp(governor);
    feed(governor, starved(3_000), 2);
    feed(governor, { ...good, limitedByCpu: true }, 100);
    expect(governor.mbps).toBeCloseTo(3.6, 5);
    // O computador folgou: sobe como antes.
    feed(governor, good, 7);
    expect(governor.mbps).toBeCloseTo(4.5, 5);
  });

  it('uma leitura boa no meio zera a contagem das ruins', () => {
    const governor = new UploadGovernor(20);
    warmUp(governor);
    governor.observe(starved());
    governor.observe(good);
    governor.observe(starved());
    expect(governor.mbps).toBe(20);
  });

  it('depois de ajustado ao que a estimativa comporta, o aviso "internet limitada" sozinho não reduz de novo (o navegador demora a soltá-lo)', () => {
    const governor = new UploadGovernor(20);
    warmUp(governor);
    feed(governor, starved(3_000), 2);
    expect(governor.mbps).toBeCloseTo(3.6, 5);
    feed(governor, starved(3_000), 20);
    expect(governor.mbps).toBeCloseTo(3.6, 5);
    // Se a estimativa cai de novo, aí reduz.
    feed(governor, starved(1_500), 2);
    expect(governor.mbps).toBeCloseTo(1.8, 5);
  });

  it('perda de pacotes alta também reduz, mesmo sem o navegador dizer que é a internet', () => {
    const governor = new UploadGovernor(20);
    warmUp(governor);
    const lossy: UploadSample = { sending: true, limitedByBandwidth: false, limitedByCpu: false, lossPercent: 8, availableKbps: null };
    feed(governor, lossy, 2);
    expect(governor.mbps).toBeCloseTo(16, 5);
  });

  it('sem estimativa de rede, reduz um quarto', () => {
    const governor = new UploadGovernor(20);
    warmUp(governor);
    feed(governor, starved(null), 2);
    expect(governor.mbps).toBeCloseTo(15, 5);
  });

  it('nunca passa do upload escolhido nem cai abaixo de 1 Mbps', () => {
    const governor = new UploadGovernor(10);
    warmUp(governor);
    feed(governor, starved(100), 2);
    expect(governor.mbps).toBe(1);
    // Estimativa enorme não leva acima do que a pessoa escolheu.
    const other = new UploadGovernor(10);
    warmUp(other);
    feed(other, starved(90_000), 2);
    expect(other.mbps).toBeLessThanOrEqual(10);
  });

  it('volta aos poucos (25% por vez) depois de um bom tempo sem problema, até o escolhido', () => {
    const governor = new UploadGovernor(20);
    warmUp(governor);
    feed(governor, starved(3_000), 2); // 3,6 Mbps
    const reduced = governor.mbps;
    feed(governor, good, 6);
    expect(governor.mbps).toBe(reduced); // ainda esperando
    feed(governor, good, 1);
    expect(governor.mbps).toBeCloseTo(reduced * 1.25, 5);
    // Com tempo suficiente chega ao escolhido e para aí.
    for (let i = 0; i < 40; i++) feed(governor, good, 80);
    expect(governor.mbps).toBe(20);
    expect(governor.reduced).toBe(false);
  });

  it('se o problema volta logo depois de subir, espera mais para tentar subir de novo', () => {
    const governor = new UploadGovernor(20);
    warmUp(governor);
    feed(governor, starved(3_000), 2);
    feed(governor, good, 7); // sobe
    const raised = governor.mbps;
    feed(governor, starved(3_000), 2); // cai de novo
    expect(governor.mbps).toBeLessThan(raised);
    const lowered = governor.mbps;
    feed(governor, good, 7);
    expect(governor.mbps).toBe(lowered); // 7 leituras já não bastam
    feed(governor, good, 7);
    expect(governor.mbps).toBeGreaterThan(lowered);
  });

  it('sem ninguém recebendo, não decide nada e zera as contagens', () => {
    const governor = new UploadGovernor(20);
    warmUp(governor);
    governor.observe(starved());
    feed(governor, { ...starved(), sending: false }, 5);
    governor.observe(starved());
    expect(governor.mbps).toBe(20);
  });

  it('restart volta ao escolhido e ao aquecimento (a transmissão mudou de caminho)', () => {
    const governor = new UploadGovernor(20);
    warmUp(governor);
    feed(governor, starved(3_000), 2);
    expect(governor.reduced).toBe(true);
    governor.restart();
    expect(governor.mbps).toBe(20);
    feed(governor, starved(400), 4);
    expect(governor.mbps).toBe(20);
  });
});

describe('clampTopScale', () => {
  const options = { height: 1080 as const, frameRate: 60 as const, uploadMbps: 50 };
  const published = screenSfuPlan(options, 'smooth', 1920, 1080);

  it('sem camadas extras, deixa a escala como está', () => {
    expect(clampTopScale(3, null)).toBe(3);
    expect(clampTopScale(3, { bitrate: 1, scale: 1, layers: [] })).toBe(3);
  });

  it('com camadas extras, a de cima não encolhe até ficar do tamanho da maior delas', () => {
    expect(published.layers.length).toBeGreaterThan(0);
    // A maior camada extra é metade do tamanho (escala 2): a de cima fica pelo menos 25% maior que ela.
    expect(clampTopScale(1.2, published)).toBe(1.2);
    expect(clampTopScale(3, published)).toBeCloseTo(1.6, 5);
  });

  it('nunca aumenta uma escala que já era maior de propósito (a escala publicada manda)', () => {
    const big = { bitrate: 1, scale: 2, layers: [{ scale: 2 as const, bitrate: 1 }] };
    // Publicada em 2×, a extra está em 4×: a de cima pode ir até 3,2×, mas nunca abaixo do que já estava publicado.
    expect(clampTopScale(5, big)).toBeCloseTo(3.2, 5);
    expect(clampTopScale(2.5, big)).toBe(2.5);
    expect(clampTopScale(1, big)).toBe(1);
  });
});
