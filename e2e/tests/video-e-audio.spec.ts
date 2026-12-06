import { expect, test, type Page } from '@playwright/test';
import { messageRow, openPerson, uniqueName } from '../support/app';
import { silentWav } from '../support/files';

/** Grava 1 segundo de um canvas no navegador e devolve um WebM de verdade (o que qualquer navegador toca). */
async function recordWebm(page: Page): Promise<Buffer> {
  const base64 = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 90;
    const ctx = canvas.getContext('2d')!;
    const stream = canvas.captureStream(15);
    const recorder = new MediaRecorder(stream, { mimeType: 'video/webm' });
    const chunks: Blob[] = [];
    recorder.ondataavailable = (e) => chunks.push(e.data);
    const stopped = new Promise<void>((resolve) => (recorder.onstop = () => resolve()));
    recorder.start();
    let tick = 0;
    const timer = setInterval(() => {
      ctx.fillStyle = tick % 2 ? '#c0392b' : '#2980b9';
      ctx.fillRect(0, 0, 160, 90);
      tick++;
    }, 50);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    clearInterval(timer);
    recorder.stop();
    await stopped;
    const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
    let binary = '';
    for (const b of bytes) binary += String.fromCharCode(b);
    return btoa(binary);
  });
  return Buffer.from(base64, 'base64');
}

async function sendFile(page: Page, file: { name: string; mimeType: string; buffer: Buffer }, text: string) {
  await page.locator('input[type=file]').setInputFiles(file);
  const box = page.getByRole('textbox', { name: /^Mensagem para / });
  await box.fill(text);
  await box.press('Enter');
}

test.describe('vídeo e áudio na conversa', () => {
  test('o áudio toca na própria mensagem, e continua dando para baixar', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno');
    const text = uniqueName('escuta esse recado');
    await sendFile(ana.page, { name: 'recado.wav', mimeType: 'audio/wav', buffer: silentWav(2) }, text);

    const row = messageRow(bruno.page, text);
    const audio = row.locator('audio');
    await expect(audio).toHaveCount(1);
    await expect(audio).toHaveAttribute('controls', '');
    // Não é um cartão de arquivo: toca aqui mesmo (o navegador consegue ler o tamanho do áudio entregue pelo servidor).
    await expect(row.getByRole('link', { name: /Baixar/ })).toBeVisible();
    const duration = await audio.evaluate(
      (el: HTMLAudioElement) =>
        new Promise<number>((resolve, reject) => {
          el.addEventListener('loadedmetadata', () => resolve(el.duration), { once: true });
          el.addEventListener('error', () => reject(new Error('o áudio não carregou')), { once: true });
          el.preload = 'metadata';
          el.load();
        }),
    );
    expect(duration).toBeGreaterThan(1.5);
    expect(duration).toBeLessThan(2.5);

    await ana.context.close();
    await bruno.context.close();
  });

  test('o vídeo aparece na conversa com os controles, no tamanho que a gravação tem', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno');
    const text = uniqueName('olha o lance');
    await sendFile(ana.page, { name: 'lance.webm', mimeType: 'video/webm', buffer: await recordWebm(ana.page) }, text);

    const video = messageRow(bruno.page, text).locator('video');
    await expect(video).toHaveCount(1);
    await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.videoWidth), { timeout: 10_000 }).toBe(160);
    await expect(video).toHaveAttribute('controls', '');

    await ana.context.close();
    await bruno.context.close();
  });

  test('um arquivo com nome de vídeo que não toca volta a ser um cartão para baixar', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno');
    const text = uniqueName('esse não abre');
    await sendFile(ana.page, { name: 'quebrado.mp4', mimeType: 'video/mp4', buffer: Buffer.from('isto nao e um video de verdade '.repeat(40)) }, text);

    const row = messageRow(bruno.page, text);
    await expect(row.getByRole('link', { name: /quebrado\.mp4/ })).toBeVisible();
    await expect(row.locator('video')).toHaveCount(0);

    await ana.context.close();
    await bruno.context.close();
  });
});
