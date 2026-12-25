import { expect, test } from '@playwright/test';
import { joinCall, openPerson, ownSoundsHeard, receivedToneLevels, TRACK_OWN_SOUNDS } from '../support/app';
import { silentWav } from '../support/files';

/** Um WAV estéreo (16 kHz, 16 bits) com um tom de `hz` só no lado esquerdo. */
function leftToneWav(seconds: number, hz: number): Buffer {
  const rate = 16000;
  const data = Buffer.alloc(rate * seconds * 4);
  for (let i = 0; i < rate * seconds; i++) data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * 24000), i * 4);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(2, 22); // estéreo
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 4, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

test.describe('quadro de som', () => {
  test('aceita um som de mais de 8 segundos, que aparece para a chamada toda', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno');
    await joinCall(ana.page);
    await joinCall(bruno.page);

    await bruno.page.getByRole('button', { name: 'Quadro de som' }).click();
    const dialog = bruno.page.getByRole('dialog', { name: 'Quadro de som' });
    await dialog.locator('input[type=file]').setInputFiles({ name: 'discurso.wav', mimeType: 'audio/wav', buffer: silentWav(45) });
    await dialog.getByRole('textbox', { name: 'Nome do som' }).fill('Discurso longo');
    await dialog.getByRole('button', { name: 'Acrescentar' }).click();

    // Sem recusa por duração: o som entra no quadro e dá para tocar.
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    const clip = dialog.getByRole('button', { name: 'Discurso longo', exact: true });
    await expect(clip).toBeVisible();
    await clip.click();
    await expect(dialog.getByRole('alert')).toHaveCount(0);

    // A outra pessoa também vê o som no quadro.
    await ana.page.getByRole('button', { name: 'Quadro de som' }).click();
    await expect(ana.page.getByRole('dialog', { name: 'Quadro de som' }).getByRole('button', { name: 'Discurso longo', exact: true })).toBeVisible();
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });
});

test.describe('quem toca também ouve', () => {
  test('não há como desligar o retorno, nem para quem o tinha desligado antes', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const { page } = ana;
    // A escolha que a versão anterior guardava neste aparelho.
    await page.evaluate(() => localStorage.setItem('coreto.soundboard.hearMine', 'false'));
    await page.addInitScript(TRACK_OWN_SOUNDS);
    await page.reload();
    await joinCall(page);

    await page.getByRole('button', { name: 'Quadro de som' }).click();
    const dialog = page.getByRole('dialog', { name: 'Quadro de som' });
    await dialog.locator('input[type=file]').setInputFiles({ name: 'sino.wav', mimeType: 'audio/wav', buffer: silentWav(2) });
    await dialog.getByRole('textbox', { name: 'Nome do som' }).fill('Sino');
    await dialog.getByRole('button', { name: 'Acrescentar' }).click();
    const clip = dialog.getByRole('button', { name: 'Sino', exact: true });
    await expect(clip).toBeVisible();
    await expect(dialog.getByRole('checkbox')).toHaveCount(0);

    await clip.click();
    await expect.poll(() => ownSoundsHeard(page)).toBe(1);
    await ana.context.close();
  });
});

test.describe('atalhos dos sons', () => {
  test('dá um atalho a um som e o toca com o quadro fechado', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const { page } = ana;
    await joinCall(page);

    await page.getByRole('button', { name: 'Quadro de som' }).click();
    const dialog = page.getByRole('dialog', { name: 'Quadro de som' });
    for (const name of ['Palmas', 'Buzina']) {
      await dialog.locator('input[type=file]').setInputFiles({ name: `${name}.wav`, mimeType: 'audio/wav', buffer: silentWav(2) });
      await dialog.getByRole('textbox', { name: 'Nome do som' }).fill(name);
      await dialog.getByRole('button', { name: 'Acrescentar' }).click();
      await expect(dialog.getByRole('button', { name, exact: true })).toBeVisible();
    }

    // Grava um atalho para "Palmas": a combinação aparece no próprio som.
    const palmas = dialog.getByRole('listitem').filter({ hasText: 'Palmas' });
    await palmas.hover();
    await palmas.getByRole('button', { name: 'Dar um atalho do som Palmas' }).click();
    await page.keyboard.press('Shift+KeyU');
    await expect(palmas).toContainText('Shift + U');

    // A mesma combinação em outro som passa para ele, sem perguntar, e sai do primeiro.
    const buzina = dialog.getByRole('listitem').filter({ hasText: 'Buzina' });
    await buzina.hover();
    await buzina.getByRole('button', { name: 'Dar um atalho do som Buzina' }).click();
    await page.keyboard.press('Shift+KeyU');
    await expect(buzina).toContainText('Shift + U');
    await expect(palmas).not.toContainText('Shift + U');
    await expect(dialog.getByRole('status')).toContainText('Shift + U saiu de “Palmas”.');
    await expect(dialog.getByRole('alert')).toHaveCount(0);

    // Com o quadro fechado, o atalho toca o som (o áudio é baixado na primeira vez que toca).
    await dialog.getByRole('button', { name: 'Fechar' }).click();
    await expect(dialog).toBeHidden();
    const played = page.waitForRequest((req) => req.method() === 'GET' && /\/sounds\/[^/?]+$/.test(new URL(req.url()).pathname));
    await page.keyboard.press('Shift+KeyU');
    await played;

    // Tirar o atalho some com a combinação do som.
    await page.getByRole('button', { name: 'Quadro de som' }).click();
    const again = page.getByRole('dialog', { name: 'Quadro de som' });
    await expect(again.getByRole('listitem').filter({ hasText: 'Palmas' })).not.toContainText('Shift + U');
    const row = again.getByRole('listitem').filter({ hasText: 'Buzina' });
    await row.hover();
    await row.getByRole('button', { name: 'Remover o atalho do som Buzina' }).click();
    await expect(row).not.toContainText('Shift + U');
    await ana.context.close();
  });
});

test.describe('som em estéreo e atalho de parar', () => {
  test('quem ouve recebe o som em estéreo, e o atalho de quem toca o corta', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno');
    await joinCall(ana.page);
    await joinCall(bruno.page);

    await bruno.page.getByRole('button', { name: 'Quadro de som' }).click();
    const dialog = bruno.page.getByRole('dialog', { name: 'Quadro de som' });
    // Longo de propósito: só o atalho pode calá-lo durante o teste.
    await dialog.locator('input[type=file]').setInputFiles({ name: 'esquerda.wav', mimeType: 'audio/wav', buffer: leftToneWav(60, 5000) });
    await dialog.getByRole('textbox', { name: 'Nome do som' }).fill('Só na esquerda');
    await dialog.getByRole('button', { name: 'Acrescentar' }).click();
    const clip = dialog.getByRole('button', { name: 'Só na esquerda', exact: true });
    await expect(clip).toBeVisible();

    // O atalho de parar, gravado no próprio quadro.
    await dialog.getByRole('button', { name: 'Dar um atalho para parar os sons' }).click();
    await bruno.page.keyboard.press('Shift+KeyP');
    await expect(dialog.getByRole('button', { name: 'Mudar o atalho para parar os sons' })).toBeVisible();
    await expect(dialog).toContainText('Shift + P');

    await clip.click();
    // Em mono os dois lados chegariam iguais; em estéreo o tom vem só pela esquerda.
    await expect
      .poll(
        async () => {
          const { left, right } = await receivedToneLevels(ana.page, 5000);
          return left > -45 && left - right > 20;
        },
        { timeout: 20_000 },
      )
      .toBe(true);

    // Com o quadro fechado, o atalho corta o som para quem ouve.
    await dialog.getByRole('button', { name: 'Fechar' }).click();
    await expect(dialog).toBeHidden();
    await bruno.page.keyboard.press('Shift+KeyP');
    await expect.poll(async () => (await receivedToneLevels(ana.page, 5000)).left, { timeout: 8_000 }).toBeLessThan(-55);

    // O mesmo atalho aparece nas configurações.
    await bruno.page.getByRole('button', { name: 'Configurações' }).first().click();
    await bruno.page.getByRole('button', { name: 'Atalhos', exact: true }).click();
    await expect(bruno.page.locator('div.border-b', { hasText: 'Parar os sons' })).toContainText('Shift + P');
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });
});

test.describe('volume de cada som', () => {
  test('ajusta o volume de um som, que aparece no som, fica guardado e some com o som', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const { page } = ana;
    await joinCall(page);

    await page.getByRole('button', { name: 'Quadro de som' }).click();
    const dialog = page.getByRole('dialog', { name: 'Quadro de som' });
    await dialog.locator('input[type=file]').setInputFiles({ name: 'sirene.wav', mimeType: 'audio/wav', buffer: silentWav(2) });
    await dialog.getByRole('textbox', { name: 'Nome do som' }).fill('Sirene');
    await dialog.getByRole('button', { name: 'Acrescentar' }).click();
    const tile = dialog.getByRole('listitem').filter({ hasText: 'Sirene' });
    await expect(tile).toBeVisible();

    // Sem ajuste, o som não mostra volume nenhum; o controle começa em 100%.
    await tile.hover();
    await tile.getByRole('button', { name: 'Ajustar o volume do som Sirene' }).click();
    const slider = tile.getByRole('slider', { name: 'Volume do som Sirene' });
    await expect(slider).toHaveValue('100');
    await slider.fill('150');
    await expect(tile).toContainText('150%');
    await tile.getByRole('button', { name: 'Fechar o volume do som Sirene' }).click();
    await expect(tile).toContainText('150%');

    // Fica guardado neste aparelho.
    await page.reload();
    await joinCall(page);
    await page.getByRole('button', { name: 'Quadro de som' }).click();
    const again = page.getByRole('dialog', { name: 'Quadro de som' }).getByRole('listitem').filter({ hasText: 'Sirene' });
    await expect(again).toContainText('150%');

    // Voltar a 100% tira a marca do som.
    await again.hover();
    await again.getByRole('button', { name: 'Ajustar o volume do som Sirene' }).click();
    await again.getByRole('slider', { name: 'Volume do som Sirene' }).fill('100');
    await again.getByRole('button', { name: 'Fechar o volume do som Sirene' }).click();
    await expect(again).not.toContainText('%');
    await ana.context.close();
  });
});

/** Um WAV mono (8 kHz, 16 bits) de `seconds` segundos, mudo menos entre `from` e `to`, onde há um tom. */
function toneBetweenWav(seconds: number, from: number, to: number): Buffer {
  const rate = 8000;
  const data = Buffer.alloc(rate * seconds * 2);
  for (let i = rate * from; i < rate * to; i++) data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 24000), i * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/** O volume médio (0 a 32767) de um pedaço de um WAV mono de 16 bits a 48 kHz, entre os segundos `from` e `to`. */
function loudness(wav: Buffer, from: number, to: number): number {
  let sum = 0;
  const first = Math.round(from * 48000);
  const last = Math.round(to * 48000);
  for (let i = first; i < last; i++) sum += Math.abs(wav.readInt16LE(44 + i * 2));
  return sum / (last - first);
}

async function openBoard(browser: Parameters<typeof openPerson>[0], name: string) {
  const person = await openPerson(browser, name);
  await joinCall(person.page);
  await person.page.getByRole('button', { name: 'Quadro de som' }).click();
  return { ...person, dialog: person.page.getByRole('dialog', { name: 'Quadro de som' }) };
}

test.describe('cortar o áudio antes de enviar', () => {
  test('sobe só o trecho escolhido, que dá para ouvir antes', async ({ browser }) => {
    const { page, context, dialog } = await openBoard(browser, 'Ana');
    await dialog.locator('input[type=file]').setInputFiles({ name: 'longo.wav', mimeType: 'audio/wav', buffer: toneBetweenWav(20, 2, 5) });
    const start = dialog.getByRole('textbox', { name: 'Início' });
    const end = dialog.getByRole('textbox', { name: 'Fim' });
    await expect(end).toHaveValue('0:20.0');

    await start.fill('2');
    await start.press('Enter');
    await end.fill('0:05');
    await end.press('Enter');
    await expect(start).toHaveValue('0:02.0');
    await expect(dialog.getByText('Vai só o trecho escolhido: 3 s.')).toBeVisible();

    // A escuta toca só o trecho e para sozinha no fim dele.
    await dialog.getByRole('button', { name: 'Ouvir o trecho' }).click();
    await expect(dialog.getByRole('button', { name: 'Parar a escuta' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Ouvir o trecho' })).toBeVisible({ timeout: 6_000 });

    await dialog.getByRole('textbox', { name: 'Nome do som' }).fill('Pedaço');
    const sent = page.waitForResponse((res) => res.url().endsWith('/sounds') && res.request().method() === 'POST');
    await dialog.getByRole('button', { name: 'Acrescentar' }).click();
    const { clip } = (await (await sent).json()) as { clip: { id: string; size: number } };
    await expect(dialog.getByRole('button', { name: 'Pedaço', exact: true })).toBeVisible();

    // 3 s mono a 48 kHz, 16 bits, e é o pedaço certo: tem som do começo ao fim (o original só tinha entre 2 s e 5 s).
    expect(clip.size).toBe(44 + 3 * 48000 * 2);
    const wav = await (await page.request.get(`/sounds/${clip.id}`)).body();
    for (const [from, to] of [[0.05, 0.15], [1.4, 1.6], [2.85, 2.95]]) expect(loudness(wav, from!, to!)).toBeGreaterThan(10_000);
    await context.close();
  });

  test('as pontas também se movem com o mouse e com o teclado, e dá para voltar ao áudio todo', async ({ browser }) => {
    const { page, context, dialog } = await openBoard(browser, 'Bia');
    await dialog.locator('input[type=file]').setInputFiles({ name: 'sino.wav', mimeType: 'audio/wav', buffer: silentWav(10) });
    const startHandle = dialog.getByRole('slider', { name: 'Início do trecho' });
    const endHandle = dialog.getByRole('slider', { name: 'Fim do trecho' });
    await expect(endHandle).toHaveAttribute('aria-valuetext', '0:10.0');

    const left = (await startHandle.boundingBox())!;
    const right = (await endHandle.boundingBox())!;
    const y = right.y + right.height / 2;
    await page.mouse.move(right.x + right.width / 2, y);
    await page.mouse.down();
    await page.mouse.move((left.x + right.x + right.width) / 2, y, { steps: 4 });
    await page.mouse.up();
    await expect(endHandle).toHaveAttribute('aria-valuenow', /^(4\.9|5|5\.1)$/);

    await startHandle.press('Shift+ArrowRight');
    await startHandle.press('ArrowRight');
    await expect(startHandle).toHaveAttribute('aria-valuetext', '0:01.1');
    await dialog.getByRole('button', { name: 'Usar o áudio todo' }).click();
    await expect(startHandle).toHaveAttribute('aria-valuetext', '0:00.0');
    await expect(endHandle).toHaveAttribute('aria-valuetext', '0:10.0');
    await context.close();
  });

  test('um arquivo grande demais entra cortado, e o que não é áudio é recusado ao escolher', async ({ browser }) => {
    const { context, dialog } = await openBoard(browser, 'Caio');
    const input = dialog.locator('input[type=file]');
    await input.setInputFiles({ name: 'nota.mp3', mimeType: 'audio/mpeg', buffer: Buffer.from('isto não é um áudio de verdade') });
    await expect(dialog.getByRole('alert')).toContainText('não é um áudio');

    // 3 min estéreo a 16 kHz: uns 11 MB, mais do que o quadro aceita.
    await input.setInputFiles({ name: 'show.wav', mimeType: 'audio/wav', buffer: leftToneWav(180, 440) });
    await expect(dialog.getByText('O arquivo passa de 10 MB. Cortado, um som pode ter até 54 segundos.')).toBeVisible();
    await dialog.getByRole('textbox', { name: 'Nome do som' }).fill('Refrão');
    await expect(dialog.getByRole('button', { name: 'Acrescentar' })).toBeDisabled();

    const end = dialog.getByRole('textbox', { name: 'Fim' });
    await end.fill('0:08');
    await end.press('Enter');
    await dialog.getByRole('button', { name: 'Acrescentar' }).click();
    await expect(dialog.getByRole('button', { name: 'Refrão', exact: true })).toBeVisible();
    await context.close();
  });
});

test.describe('som de entrada', () => {
  test('o som escolhido toca para a sala quando a pessoa entra, no máximo 6 s, e não ao voltar de uma recarga', async ({ browser }) => {
    test.setTimeout(75_000);
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno');
    const { page } = bruno;
    await bruno.context.addInitScript(TRACK_OWN_SOUNDS);
    await page.reload();
    await joinCall(ana.page);
    await joinCall(page);
    await page.getByRole('button', { name: 'Quadro de som' }).click();
    const dialog = page.getByRole('dialog', { name: 'Quadro de som' });
    await dialog.locator('input[type=file]').setInputFiles({ name: 'fanfarra.wav', mimeType: 'audio/wav', buffer: leftToneWav(20, 1500) });
    await dialog.getByRole('textbox', { name: 'Nome do som' }).fill('Fanfarra');
    await dialog.getByRole('button', { name: 'Acrescentar' }).click();
    const clip = dialog.getByRole('listitem').filter({ hasText: 'Fanfarra' });
    await clip.hover();
    const door = clip.getByRole('button', { name: 'Usar Fanfarra como som de entrada' });
    await door.click();
    await expect(door).toHaveAttribute('aria-pressed', 'true');
    await dialog.getByRole('button', { name: 'Fechar' }).click();

    // Voltar sozinho de uma recarga não é chegar: fica em silêncio.
    await page.reload();
    await expect(page.getByText('Voz conectada')).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(2_500);
    expect(await ownSoundsHeard(page)).toBe(0);

    // Sair e entrar toca, e a Ana ouve.
    await page.getByRole('button', { name: 'Sair da chamada' }).click();
    await joinCall(page);
    const enteredAt = Date.now();
    const heard = async () => (await receivedToneLevels(ana.page, 1500)).left;
    await expect.poll(heard, { timeout: 6_000 }).toBeGreaterThan(-30);
    expect(await ownSoundsHeard(page)).toBe(1);
    // O arquivo tem 20 s, mas para no sexto.
    await page.waitForTimeout(Math.max(0, 11_500 - (Date.now() - enteredAt)));
    expect(await heard()).toBeLessThan(-45); // o bipe do microfone falso chega perto de -60

    // Entrar de novo logo em seguida não repete.
    await page.getByRole('button', { name: 'Sair da chamada' }).click();
    await joinCall(page);
    await page.waitForTimeout(2_500);
    expect(await ownSoundsHeard(page)).toBe(1);
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });
});
