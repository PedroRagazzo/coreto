import { spawn, type ChildProcess } from 'node:child_process';
import { connect } from 'node:net';
import { expect, test, type Page } from '@playwright/test';
import { joinCall, openPerson, startScreen } from '../support/app';

/** Quanto esperar a imagem chegar no tamanho cheio: pela malha P2P a banda estimada sobe aos poucos, e isso leva ~20 s numa máquina lenta. */
const RAMP_UP_MS = 45_000;

/** O arranjo que o palco escolheu agora: quantas colunas a grade tem e se está empilhado (janela em pé). */
const stageLayout = (page: Page) =>
  page.locator('[data-layout]').evaluate((el) => ({
    columns: getComputedStyle(el).gridTemplateColumns.split(' ').length,
    stacked: (el as HTMLElement).dataset.stacked === 'true',
  }));

test.describe('transmissões de tela', () => {
  test('quem assiste recebe a imagem da tela de quem transmite', async ({ browser }) => {
    test.setTimeout(RAMP_UP_MS + 45_000);
    const ana = await openPerson(browser, 'Ana', { screen: { color: '#7a2d9e', width: 1280, height: 720 } });
    const bruno = await openPerson(browser, 'Bruno', { screen: { color: '#1f7a4d', width: 1280, height: 720 } });
    await joinCall(ana.page);
    await joinCall(bruno.page);
    await startScreen(bruno.page);

    // A Ana vê o "AO VIVO" do Bruno na sala e escolhe assistir.
    await ana.page.getByRole('button', { name: `Assistir à tela de ${bruno.name}` }).click();
    const video = ana.page.getByRole('region', { name: `Tela de ${bruno.name}` }).locator('video');
    await expect(video).toBeVisible();
    // O WebRTC começa estimando pouca banda e sobe aos poucos (320 → 640 → 960 → 1280 de largura): em máquina lenta isso passa de 20 s.
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: RAMP_UP_MS }).toBe(1280);

    // O Bruno vê quantas pessoas assistem.
    await expect(bruno.page.getByRole('region', { name: 'Sua tela' })).toContainText('1');
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });

  test('a imagem já chega no tamanho cheio nos primeiros segundos, sem a subida lenta da banda', async ({ browser }) => {
    test.setTimeout(60_000);
    const ana = await openPerson(browser, 'Ana', { screen: { color: '#7a2d9e', width: 1280, height: 720 } });
    const bruno = await openPerson(browser, 'Bruno', { screen: { color: '#1f7a4d', width: 1280, height: 720 } });
    await joinCall(ana.page);
    await joinCall(bruno.page);
    await startScreen(bruno.page);
    await ana.page.getByRole('button', { name: `Assistir à tela de ${bruno.name}` }).click();
    const video = ana.page.getByRole('region', { name: `Tela de ${bruno.name}` }).locator('video');
    // Sem a banda inicial no SDP (`x-google-start-bitrate`), o WebRTC parte de ~300 kbps e a imagem sobe em degraus
    // (320 → 480 → 640 → 960 → 1280) durante uns 18 s; o prazo abaixo é bem menor que isso.
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 12_000 }).toBe(1280);
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });

  test('modo leve: a transmissão começa em 720p a 30 quadros, sem a própria prévia, e quem assiste a recebe', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno', { screen: {} });
    await bruno.page.getByRole('button', { name: 'Configurações' }).first().click();
    await bruno.page.getByRole('button', { name: 'Desempenho' }).click();
    await bruno.page.getByRole('switch', { name: 'Modo leve' }).click();
    await bruno.page.keyboard.press('Escape');
    await joinCall(ana.page);
    await joinCall(bruno.page);
    await bruno.page.getByRole('button', { name: 'Tela', exact: true }).click();
    await expect(bruno.page.getByRole('radio', { name: '720p' })).toBeChecked();
    await expect(bruno.page.getByRole('radio', { name: '30 fps' })).toBeChecked();
    await bruno.page.getByRole('button', { name: 'Escolher tela' }).click();
    const own = bruno.page.getByRole('region', { name: 'Sua tela' });
    await expect(own).toContainText('A prévia fica desligada no modo leve.');
    await expect(own.locator('video')).toBeHidden();

    await ana.page.getByRole('button', { name: `Assistir à tela de ${bruno.name}` }).click();
    const video = ana.page.getByRole('region', { name: `Tela de ${bruno.name}` }).locator('video');
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 20_000 }).toBeGreaterThan(0);
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });

  test('parar de transmitir avisa quem assistia', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno', { screen: {} });
    await joinCall(ana.page);
    await joinCall(bruno.page);
    await startScreen(bruno.page);
    await ana.page.getByRole('button', { name: `Assistir à tela de ${bruno.name}` }).click();
    await expect(ana.page.getByRole('region', { name: `Tela de ${bruno.name}` })).toBeVisible();

    await bruno.page.getByRole('button', { name: 'Parar de transmitir' }).first().click();
    await expect(ana.page.getByText('A transmissão terminou.')).toBeVisible();
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });

  test('quem assiste solta a transmissão numa janelinha, que não pausa ao fechar e some quando a transmissão acaba', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno', { screen: {} });
    // O navegador sem tela dos testes não abre a janelinha de verdade: imita só o que o navegador faz e avisa.
    await ana.page.evaluate(() => {
      let open: HTMLVideoElement | null = null;
      Object.defineProperty(document, 'pictureInPictureEnabled', { configurable: true, get: () => true });
      Object.defineProperty(document, 'pictureInPictureElement', { configurable: true, get: () => open });
      HTMLVideoElement.prototype.requestPictureInPicture = async function (this: HTMLVideoElement) {
        open = this;
        this.dispatchEvent(new Event('enterpictureinpicture'));
        return {} as PictureInPictureWindow;
      };
      document.exitPictureInPicture = async () => {
        const video = open;
        open = null;
        video?.dispatchEvent(new Event('leavepictureinpicture'));
      };
    });
    const floating = () => ana.page.evaluate(() => document.pictureInPictureElement?.getAttribute('aria-label') ?? null);
    await joinCall(ana.page);
    await joinCall(bruno.page);
    await startScreen(bruno.page);
    // A própria prévia não tem o botão.
    await expect(bruno.page.getByRole('button', { name: 'Tela cheia' })).toHaveCount(1);
    await expect(bruno.page.getByRole('button', { name: 'Janelinha flutuante' })).toHaveCount(0);

    await ana.page.getByRole('button', { name: `Assistir à tela de ${bruno.name}` }).click();
    const tile = ana.page.getByRole('region', { name: `Tela de ${bruno.name}` });
    await tile.locator('video').hover();
    await tile.getByRole('button', { name: 'Janelinha flutuante' }).click();
    expect(await floating()).toBe(`Tela de ${bruno.name}`);

    // Fechar pelo X da janelinha pausa o vídeo; no Coreto ele continua andando.
    await ana.page.evaluate(async () => {
      await document.exitPictureInPicture();
      (document.querySelector('video[aria-label^="Tela de"]') as HTMLVideoElement).pause();
    });
    await expect.poll(() => tile.locator('video').evaluate((v: HTMLVideoElement) => v.paused)).toBe(false);

    await tile.getByRole('button', { name: 'Janelinha flutuante' }).click();
    await expect(tile.getByRole('button', { name: 'Fechar a janelinha flutuante' })).toBeVisible();
    await bruno.page.getByRole('button', { name: 'Parar de transmitir' }).first().click();
    await expect(ana.page.getByText('A transmissão terminou.')).toBeVisible();
    await expect.poll(floating).toBeNull();
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });

  test('quem assiste desenha na transmissão, os outros veem, e cada um esconde só para si', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno', { screen: {} });
    const caio = await openPerson(browser, 'Caio');
    for (const person of [ana, bruno, caio]) await joinCall(person.page);
    await startScreen(bruno.page);
    const tileOf = (page: Page) => page.getByRole('region', { name: `Tela de ${bruno.name}` });
    for (const { page } of [ana, caio]) {
      await page.getByRole('button', { name: `Assistir à tela de ${bruno.name}` }).click();
      await expect(tileOf(page).locator('canvas')).toBeVisible();
    }
    /** Quantos pontos da camada de desenhos estão pintados, e onde fica o centro deles (de 0 a 1). */
    const ink = (page: Page) =>
      page.locator('canvas[data-drawings]').evaluate((canvas: HTMLCanvasElement) => {
        const { data, width, height } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
        let count = 0;
        let left = width;
        let bottom = 0;
        for (let i = 3; i < data.length; i += 4) {
          if (data[i]! < 40) continue;
          count++;
          const at = (i - 3) / 4;
          left = Math.min(left, at % width);
          bottom = Math.max(bottom, Math.floor(at / width));
        }
        return { count, left: left / width, bottom: bottom / height };
      });
    const scribble = async () => {
      const box = (await tileOf(ana.page).locator('canvas').boundingBox())!;
      await ana.page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.3);
      await ana.page.mouse.down();
      await ana.page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.6, { steps: 12 });
      await ana.page.mouse.up();
    };

    // Sem o lápis ligado, arrastar o mouse não risca.
    await scribble();
    expect((await ink(ana.page)).count).toBe(0);

    await tileOf(ana.page).getByRole('button', { name: 'Desenhar na transmissão' }).click();
    await scribble();
    // Aparece para quem riscou, para quem assiste e na prévia de quem transmite, no mesmo lugar da imagem.
    for (const { page } of [ana, bruno, caio]) {
      await expect.poll(async () => (await ink(page)).bottom, { intervals: [100] }).toBeGreaterThan(0.58);
      const drawn = await ink(page);
      expect(drawn.left).toBeGreaterThan(0.22);
      expect(drawn.left).toBeLessThan(0.27);
      expect(drawn.bottom).toBeLessThan(0.64);
    }
    // E some sozinho.
    for (const { page } of [ana, bruno, caio]) await expect.poll(async () => (await ink(page)).count).toBe(0);

    // O Caio esconde: só ele deixa de ver, e continua assim ao reabrir a transmissão.
    await tileOf(caio.page).locator('video').hover();
    await tileOf(caio.page).getByRole('button', { name: 'Esconder os desenhos' }).click();
    await expect(tileOf(caio.page).locator('canvas')).toHaveCount(0);
    await expect(tileOf(caio.page).getByRole('button', { name: 'Desenhar na transmissão' })).toHaveCount(0);
    await scribble();
    await expect.poll(async () => (await ink(bruno.page)).count, { intervals: [100] }).toBeGreaterThan(0);
    await tileOf(caio.page).getByRole('button', { name: 'Parar de assistir' }).click();
    await caio.page.getByRole('button', { name: `Assistir à tela de ${bruno.name}` }).click();
    await tileOf(caio.page).locator('video').hover();
    await tileOf(caio.page).getByRole('button', { name: 'Mostrar os desenhos' }).click();
    await expect(tileOf(caio.page).locator('canvas')).toBeVisible();
    await scribble();
    await expect.poll(async () => (await ink(caio.page)).count, { intervals: [100] }).toBeGreaterThan(0);
    if (process.env.SHOT) await caio.page.screenshot({ path: process.env.SHOT });
    await Promise.all([ana, bruno, caio].map((p) => p.context.close()));
  });

  test('numa janela em pé as transmissões empilham, e numa larga ficam lado a lado', async ({ browser }) => {
    // A pessoa do monitor em pé (1080×1920) assiste a uma transmissão e também transmite: duas telas no palco.
    const ana = await openPerson(browser, 'Ana', { viewport: { width: 1080, height: 1920 }, screen: { color: '#7a2d9e' } });
    const bruno = await openPerson(browser, 'Bruno', { screen: { color: '#1f7a4d' } });
    await joinCall(ana.page);
    await joinCall(bruno.page);
    await startScreen(ana.page);
    await startScreen(bruno.page);
    await ana.page.getByRole('button', { name: `Assistir à tela de ${bruno.name}` }).click();
    await expect(ana.page.getByRole('heading', { name: 'Transmissões abertas (2)' })).toBeVisible();

    // Uma em destaque: a grande em cima e a pequena numa fileira embaixo, em vez de uma coluna estreita ao lado.
    await expect.poll(() => stageLayout(ana.page)).toMatchObject({ stacked: true, columns: 1 });
    const mainTile = await ana.page.getByRole('region', { name: `Tela de ${bruno.name}` }).boundingBox();
    expect(mainTile!.width).toBeGreaterThan(600);

    // Todas do mesmo tamanho: cada uma na largura toda do palco (uma coluna), uma sobre a outra.
    await ana.page.getByRole('button', { name: 'Todas do mesmo tamanho' }).click();
    await expect.poll(() => stageLayout(ana.page)).toMatchObject({ columns: 1 });
    const [first, second] = await Promise.all([
      ana.page.getByRole('region', { name: 'Sua tela' }).boundingBox(),
      ana.page.getByRole('region', { name: `Tela de ${bruno.name}` }).boundingBox(),
    ]);
    expect(first!.width).toBeGreaterThan(600);
    expect(Math.abs(first!.width - second!.width)).toBeLessThan(2);
    expect(second!.y).toBeGreaterThan(first!.y + first!.height - 2);

    // A mesma pessoa numa janela larga: lado a lado.
    await ana.page.setViewportSize({ width: 1800, height: 700 });
    await expect.poll(() => stageLayout(ana.page)).toMatchObject({ columns: 2, stacked: false });
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });
});

test.describe('qualidade para jogos', () => {
  test('antes de transmitir há resolução (com a Original recomendada), quadros e codificador, e com a transmissão no ar só se troca a tela', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno', { screen: { color: '#1f7a4d', width: 1920, height: 1080 } });
    await joinCall(ana.page);
    await joinCall(bruno.page);

    await bruno.page.getByRole('button', { name: 'Tela', exact: true }).click();
    const dialog = bruno.page.getByRole('dialog', { name: 'Compartilhar tela' });
    // Resolução (4), quadros por segundo (3) e quem codifica (2); o resto sai no melhor, e o som é opcional.
    await expect(dialog.getByRole('radio')).toHaveCount(9);
    for (const name of ['720p', '1080p', '2K', '15 fps', '30 fps', '60 fps', 'Placa de vídeo', 'Processador']) {
      await expect(dialog.getByRole('radio', { name, exact: true })).toBeVisible();
    }
    // A "Original" é a recomendada: leva a etiqueta e a dica diz isso (1080p continua marcada de início).
    await expect(dialog.getByRole('radio', { name: /^Original/ })).toBeVisible();
    await expect(dialog.getByText('recomendado', { exact: true })).toBeVisible();
    await expect(dialog.getByRole('radio', { name: '1080p' })).toBeChecked();
    await expect(dialog.getByRole('radio', { name: '30 fps' })).toBeChecked();
    // Quem codifica: a placa de vídeo de início, onde o navegador sabe usá-la.
    await expect(dialog.getByRole('radio', { name: 'Placa de vídeo' })).toBeChecked();
    // Sem placa de vídeo que codifique (a resposta do teste é fixa), o diálogo diz que vai usar o processador.
    await expect(dialog.getByTestId('encoder-hint')).toContainText('não oferece a placa de vídeo', { timeout: 10_000 });
    await expect(dialog.getByRole('checkbox')).toBeChecked();
    await dialog.getByRole('button', { name: 'Escolher tela' }).click();
    await expect(bruno.page.getByRole('region', { name: 'Sua tela' })).toBeVisible();

    await ana.page.getByRole('button', { name: `Assistir à tela de ${bruno.name}` }).click();
    await expect(ana.page.getByRole('region', { name: `Tela de ${bruno.name}` }).locator('video')).toBeVisible();

    // Quem transmite vê o teto pedido ao codificador (1080p a 30 fps, dividido pelo upload de 20 Mbps).
    await bruno.page.getByRole('region', { name: 'Sua tela' }).getByRole('button', { name: 'Estatísticas da transmissão' }).click();
    const stats = bruno.page.getByRole('status', { name: 'Estatísticas da transmissão' });
    await expect(stats).toContainText(/teto \d/, { timeout: 15_000 });
    // E quantos quadros a captura entrega, ao lado do pedido: separa o limite do jogo do limite do codificador.
    // Com o tamanho da captura na frente: é ele que mostra se a imagem foi reduzida depois de capturada.
    await expect(stats).toContainText(/captura \d+×\d+ · \d+ fps \(pedido: 30\)/, { timeout: 15_000 });

    // Com a transmissão no ar só se troca a tela: não há mais engrenagem de configurações.
    await expect(bruno.page.getByRole('button', { name: 'Trocar a janela ou tela transmitida' }).first()).toBeVisible();
    await expect(bruno.page.getByRole('button', { name: 'Configurações da transmissão' })).toHaveCount(0);
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });
});

test.describe('escolha da resolução antes de transmitir', () => {
  test('a resolução escolhida vale para a transmissão e fica lembrada na próxima', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno', { screen: { color: '#1f7a4d', width: 1920, height: 1080 } });
    await joinCall(ana.page);
    await joinCall(bruno.page);

    await bruno.page.getByRole('button', { name: 'Tela', exact: true }).click();
    const dialog = bruno.page.getByRole('dialog', { name: 'Compartilhar tela' });
    await dialog.getByText('2K', { exact: true }).click();
    await expect(dialog.getByRole('radio', { name: '2K' })).toBeChecked();
    await expect(dialog).toContainText('1440p');
    await dialog.getByRole('button', { name: 'Escolher tela' }).click();
    await expect(bruno.page.getByRole('region', { name: 'Sua tela' })).toBeVisible();

    await ana.page.getByRole('button', { name: `Assistir à tela de ${bruno.name}` }).click();
    await expect(ana.page.getByRole('region', { name: `Tela de ${bruno.name}` }).locator('video')).toBeVisible();

    // As estatísticas mostram o teto de bitrate do 2K (maior que o do 1080p, de 4,5 Mb/s a 30 fps). O valor depende do caminho (9,0 pela malha;
    // pelo servidor de mídia, que reparte o upload com as camadas extras, é outro), então o que vale é passar do teto do 1080p.
    await bruno.page.getByRole('region', { name: 'Sua tela' }).getByRole('button', { name: 'Estatísticas da transmissão' }).click();
    const panel = bruno.page.getByRole('status', { name: 'Estatísticas da transmissão' });
    await expect
      .poll(async () => Number(/teto (\d+(?:,\d+)?) Mb\/s/.exec((await panel.textContent()) ?? '')?.[1]?.replace(',', '.') ?? 0), { timeout: 15_000 })
      .toBeGreaterThan(4.5);

    // Parar e começar de novo: a escolha anterior já vem marcada.
    await bruno.page.getByRole('button', { name: 'Parar de transmitir' }).first().click();
    await bruno.page.getByRole('button', { name: 'Tela', exact: true }).click();
    await expect(bruno.page.getByRole('dialog', { name: 'Compartilhar tela' }).getByRole('radio', { name: '2K' })).toBeChecked();
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });
});

test.describe('resolução Original e quadros por segundo', () => {
  test('Original (recomendada) e os quadros escolhidos valem para a transmissão e ficam lembrados', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno', { screen: { color: '#1f7a4d', width: 1920, height: 1080 } });
    await joinCall(ana.page);
    await joinCall(bruno.page);

    await bruno.page.getByRole('button', { name: 'Tela', exact: true }).click();
    const dialog = bruno.page.getByRole('dialog', { name: 'Compartilhar tela' });
    await dialog.locator('label', { hasText: 'Original' }).click();
    await expect(dialog.getByRole('radio', { name: /^Original/ })).toBeChecked();
    await expect(dialog).toContainText('Recomendado: a imagem sai exatamente no tamanho da sua tela');
    await dialog.getByText('30 fps', { exact: true }).click();
    await expect(dialog.getByRole('radio', { name: '30 fps' })).toBeChecked();
    await dialog.getByRole('button', { name: 'Escolher tela' }).click();
    await expect(bruno.page.getByRole('region', { name: 'Sua tela' })).toBeVisible();

    await ana.page.getByRole('button', { name: `Assistir à tela de ${bruno.name}` }).click();
    await expect(ana.page.getByRole('region', { name: `Tela de ${bruno.name}` }).locator('video')).toBeVisible();
    await bruno.page.getByRole('region', { name: 'Sua tela' }).getByRole('button', { name: 'Estatísticas da transmissão' }).click();
    await expect(bruno.page.getByRole('status', { name: 'Estatísticas da transmissão' })).toContainText('(pedido: 30)', { timeout: 15_000 });

    // Parar e começar de novo: a resolução e os quadros escolhidos já vêm marcados.
    await bruno.page.getByRole('button', { name: 'Parar de transmitir' }).first().click();
    await bruno.page.getByRole('button', { name: 'Tela', exact: true }).click();
    const again = bruno.page.getByRole('dialog', { name: 'Compartilhar tela' });
    await expect(again.getByRole('radio', { name: /^Original/ })).toBeChecked();
    await expect(again.getByRole('radio', { name: '30 fps' })).toBeChecked();
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });
});

test.describe('quem codifica a transmissão', () => {
  test('a escolha de quem codifica vale para a transmissão e fica lembrada na próxima', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno', { screen: { color: '#1f7a4d', width: 1920, height: 1080 } });
    await joinCall(ana.page);
    await joinCall(bruno.page);

    await bruno.page.getByRole('button', { name: 'Tela', exact: true }).click();
    const dialog = bruno.page.getByRole('dialog', { name: 'Compartilhar tela' });
    await dialog.getByText('Processador', { exact: true }).click();
    await expect(dialog.getByRole('radio', { name: 'Processador' })).toBeChecked();
    await expect(dialog.getByTestId('encoder-hint')).toContainText('O processador codifica');
    await dialog.getByRole('button', { name: 'Escolher tela' }).click();
    await expect(bruno.page.getByRole('region', { name: 'Sua tela' })).toBeVisible();

    await ana.page.getByRole('button', { name: `Assistir à tela de ${bruno.name}` }).click();
    await expect(ana.page.getByRole('region', { name: `Tela de ${bruno.name}` }).locator('video')).toBeVisible();

    // O codec que chega é o escolhido, e não há aviso de placa de vídeo sem uso (o processador era o pedido).
    await bruno.page.getByRole('region', { name: 'Sua tela' }).getByRole('button', { name: 'Estatísticas da transmissão' }).click();
    const stats = bruno.page.getByRole('status', { name: 'Estatísticas da transmissão' });
    await expect(stats).toContainText('VP8', { timeout: 15_000 });
    await expect(stats).not.toContainText('Você escolheu a placa de vídeo');

    // Parar e começar de novo: o processador já vem marcado.
    await bruno.page.getByRole('button', { name: 'Parar de transmitir' }).first().click();
    await bruno.page.getByRole('button', { name: 'Tela', exact: true }).click();
    await expect(bruno.page.getByRole('dialog', { name: 'Compartilhar tela' }).getByRole('radio', { name: 'Processador' })).toBeChecked();
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });

  test('em 2K a placa de vídeo só codifica a 30 quadros: o diálogo avisa e a transmissão sai a 30 fps', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno', { screen: { color: '#1f7a4d', width: 1920, height: 1080 }, gpu: 'ate-1080p60' });
    await joinCall(ana.page);
    await joinCall(bruno.page);

    await bruno.page.getByRole('button', { name: 'Tela', exact: true }).click();
    const dialog = bruno.page.getByRole('dialog', { name: 'Compartilhar tela' });
    const hint = dialog.getByTestId('encoder-hint');
    // 1080p: a placa codifica, nos 30 fps do padrão e nos 60 de quem escolhe (sem marcar o rádio, para o padrão valer no 2K).
    await expect(hint).toContainText('A placa de vídeo codifica nesta resolução:', { timeout: 10_000 });
    // 2K: só a 30.
    await dialog.getByText('2K', { exact: true }).click();
    await expect(hint).toContainText('só codifica o 2K a 30 quadros por segundo', { timeout: 10_000 });
    // Como a pessoa não mexeu nos quadros, segue nos 30 fps do padrão.
    await expect(dialog.getByRole('radio', { name: '30 fps' })).toBeChecked();
    await dialog.getByRole('button', { name: 'Escolher tela' }).click();
    await expect(bruno.page.getByRole('region', { name: 'Sua tela' })).toBeVisible();

    await ana.page.getByRole('button', { name: `Assistir à tela de ${bruno.name}` }).click();
    await expect(ana.page.getByRole('region', { name: `Tela de ${bruno.name}` }).locator('video')).toBeVisible();
    await bruno.page.getByRole('region', { name: 'Sua tela' }).getByRole('button', { name: 'Estatísticas da transmissão' }).click();
    await expect(bruno.page.getByRole('status', { name: 'Estatísticas da transmissão' })).toContainText('(pedido: 30)', { timeout: 15_000 });
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });

  test('com a placa de vídeo escolhida, a transmissão sai em H.264', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno', { screen: { color: '#1f7a4d', width: 1920, height: 1080 } });
    await joinCall(ana.page);
    await joinCall(bruno.page);

    await bruno.page.getByRole('button', { name: 'Tela', exact: true }).click();
    await bruno.page.getByRole('dialog', { name: 'Compartilhar tela' }).getByRole('button', { name: 'Escolher tela' }).click();
    await expect(bruno.page.getByRole('region', { name: 'Sua tela' })).toBeVisible();
    await ana.page.getByRole('button', { name: `Assistir à tela de ${bruno.name}` }).click();
    await expect(ana.page.getByRole('region', { name: `Tela de ${bruno.name}` }).locator('video')).toBeVisible();

    await ana.page.getByRole('region', { name: `Tela de ${bruno.name}` }).getByRole('button', { name: 'Estatísticas da transmissão' }).click();
    await expect(ana.page.getByRole('status', { name: 'Estatísticas da transmissão' })).toContainText('H264', { timeout: 15_000 });

    // O painel diz por onde a imagem chega; pela malha não há versão leve para escolher.
    await expect(ana.page.getByRole('status', { name: 'Estatísticas da transmissão' })).toContainText('caminho: UDP', { timeout: 15_000 });
    await expect(ana.page.getByRole('combobox', { name: 'Qualidade' })).toHaveCount(0);
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });
});

test.describe('trocar a janela com a transmissão no ar', () => {
  test('quem assiste continua na mesma transmissão, só a imagem muda', async ({ browser }) => {
    test.setTimeout(RAMP_UP_MS + 45_000);
    const ana = await openPerson(browser, 'Ana');
    // A primeira "janela" é 1280×720; a segunda, 960×540.
    const bruno = await openPerson(browser, 'Bruno', { screen: { width: 1280, height: 720, after: { width: 960, height: 540 } } });
    await joinCall(ana.page);
    await joinCall(bruno.page);
    await startScreen(bruno.page);

    await ana.page.getByRole('button', { name: `Assistir à tela de ${bruno.name}` }).click();
    const video = ana.page.getByRole('region', { name: `Tela de ${bruno.name}` }).locator('video');
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: RAMP_UP_MS }).toBe(1280);

    await bruno.page.getByRole('button', { name: 'Trocar a janela ou tela transmitida' }).first().click();

    // A mesma transmissão passa a mostrar a janela nova, sem aviso de que acabou.
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: RAMP_UP_MS }).toBe(960);
    await expect(ana.page.getByText('A transmissão terminou.')).toHaveCount(0);
    await expect(bruno.page.getByRole('region', { name: 'Sua tela' })).toBeVisible();
    await expect(bruno.page.getByRole('button', { name: 'Parar de transmitir' }).first()).toBeVisible();
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });
});

test.describe('trocar a janela pelo servidor de mídia', () => {
  // Precisa de um livekit-server local (README, "Testes do site"); no CI não há, e a tela vai pela malha P2P.
  test.skip(!process.env.E2E_LIVEKIT_URL, 'sem E2E_LIVEKIT_URL');

  test('a faixa é trocada na mesma publicação e quem assiste continua recebendo', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno', { screen: { width: 1280, height: 720, after: { width: 960, height: 540 } } });
    await joinCall(ana.page);
    await joinCall(bruno.page);
    await startScreen(bruno.page);
    await ana.page.getByRole('button', { name: `Assistir à tela de ${bruno.name}` }).click();
    const video = ana.page.getByRole('region', { name: `Tela de ${bruno.name}` }).locator('video');
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 30_000 }).toBe(1280);

    // Pelo servidor de mídia: o painel de quem assiste diz isso.
    await ana.page.getByRole('region', { name: `Tela de ${bruno.name}` }).getByRole('button', { name: 'Estatísticas da transmissão' }).click();
    await expect(ana.page.getByRole('status', { name: 'Estatísticas da transmissão' })).toContainText('servidor de mídia', { timeout: 15_000 });

    // Quem transmite vê quanto a rede comporta até o servidor de mídia.
    await bruno.page.getByRole('region', { name: 'Sua tela' }).getByRole('button', { name: 'Estatísticas da transmissão' }).click();
    await expect(bruno.page.getByRole('status', { name: 'Estatísticas da transmissão' })).toContainText(/a rede comporta \d/, { timeout: 15_000 });

    await bruno.page.getByRole('button', { name: 'Trocar a janela ou tela transmitida' }).first().click();
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 30_000 }).toBe(960);
    await expect(ana.page.getByText('A transmissão terminou.')).toHaveCount(0);
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });

  test('a tela sai em mais de um tamanho (simulcast) e quem assiste recebe o maior', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno', { screen: { width: 1280, height: 720, after: { width: 960, height: 540 } } });
    await joinCall(ana.page);
    await joinCall(bruno.page);
    await startScreen(bruno.page);
    await ana.page.getByRole('button', { name: `Assistir à tela de ${bruno.name}` }).click();
    const video = ana.page.getByRole('region', { name: `Tela de ${bruno.name}` }).locator('video');
    // Quem assiste recebe a camada de cima, na imagem inteira.
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 30_000 }).toBe(1280);

    // Quem transmite vê as camadas: 720p, 360p e 180p.
    await bruno.page.getByRole('region', { name: 'Sua tela' }).getByRole('button', { name: 'Estatísticas da transmissão' }).click();
    await expect(bruno.page.getByRole('status', { name: 'Estatísticas da transmissão' })).toContainText(/camadas: 720p · 360p · 180p/, { timeout: 20_000 });

    // Trocar para uma janela menor (540p) segue na mesma publicação, com as mesmas camadas: quem assiste não vê interrupção.
    await bruno.page.getByRole('button', { name: 'Trocar a janela ou tela transmitida' }).first().click();
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 30_000 }).toBe(960);
    await expect(ana.page.getByText('A transmissão terminou.')).toHaveCount(0);
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });
});

test.describe('qualidade de quem assiste', () => {
  // Precisa de um livekit-server local, como os outros do servidor de mídia.
  test.skip(!process.env.E2E_LIVEKIT_URL, 'sem E2E_LIVEKIT_URL');

  test('"Leve" traz a imagem menor, continua valendo ao voltar a assistir, e "Automática" devolve a grande', async ({ browser }) => {
    test.setTimeout(100_000);
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno', { screen: { width: 1280, height: 720 } });
    await joinCall(ana.page);
    await joinCall(bruno.page);
    await startScreen(bruno.page);
    const watch = () => ana.page.getByRole('button', { name: `Assistir à tela de ${bruno.name}` }).click();
    await watch();
    const region = ana.page.getByRole('region', { name: `Tela de ${bruno.name}` });
    const video = region.locator('video');
    const width = () => video.evaluate((v: HTMLVideoElement) => v.videoWidth);
    await expect.poll(width, { timeout: 30_000 }).toBe(1280);

    await region.getByRole('button', { name: 'Estatísticas da transmissão' }).click();
    await expect(ana.page.getByRole('status', { name: 'Estatísticas da transmissão' })).toContainText('caminho: UDP', { timeout: 15_000 });

    const quality = region.getByRole('combobox', { name: 'Qualidade' });
    await expect(quality).toHaveValue('auto');
    await quality.selectOption({ label: 'Leve' });
    await expect.poll(width, { timeout: 30_000 }).toBe(640);

    // A escolha fica: parar de assistir e voltar continua na versão leve.
    await region.getByRole('button', { name: 'Parar de assistir' }).first().click();
    await expect(region).toHaveCount(0);
    // Passados alguns segundos o servidor de mídia esquece o que foi pedido, e o app tem de pedir de novo.
    await ana.page.waitForTimeout(8_000);
    await watch();
    await expect(quality).toHaveValue('light');
    await expect.poll(width, { timeout: 30_000 }).toBe(640);
    // Um tempo a mais, para a imagem grande não voltar sozinha.
    await ana.page.waitForTimeout(5_000);
    expect(await width()).toBe(640);

    await quality.selectOption({ label: 'Automática' });
    await expect.poll(width, { timeout: 30_000 }).toBe(1280);
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });

  // Fechando e reabrindo em seguida o servidor de mídia ainda lembra do pedido antigo, e o app tem de desfazê-lo.
  test('voltar a "Automática" vale também para a transmissão que estava fechada na hora', async ({ browser }) => {
    test.setTimeout(100_000);
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno', { screen: { width: 1280, height: 720 } });
    const carla = await openPerson(browser, 'Carla', { screen: { width: 1280, height: 720 } });
    for (const person of [ana, bruno, carla]) await joinCall(person.page);
    await startScreen(bruno.page);
    await startScreen(carla.page);

    const watch = async (name: string) => {
      await ana.page.getByRole('button', { name: `Assistir à tela de ${name}` }).click();
      const region = ana.page.getByRole('region', { name: `Tela de ${name}` });
      const video = region.locator('video');
      return {
        region,
        quality: region.getByRole('combobox', { name: 'Qualidade' }),
        width: () => video.evaluate((v: HTMLVideoElement) => v.videoWidth),
        stop: async () => {
          await region.getByRole('button', { name: 'Parar de assistir' }).first().click();
          await expect(region).toHaveCount(0);
        },
      };
    };

    // Escolhe "Leve" vendo a do Bruno e fecha.
    const first = await watch(bruno.name);
    await expect.poll(first.width, { timeout: 30_000 }).toBe(1280);
    await first.quality.selectOption({ label: 'Leve' });
    await expect.poll(first.width, { timeout: 30_000 }).toBe(640);

    // Abre a da Carla junto, fecha a do Bruno e, vendo a da Carla, volta para "Automática".
    const second = await watch(carla.name);
    await expect.poll(second.width, { timeout: 30_000 }).toBe(640);
    await first.stop();
    await second.quality.selectOption({ label: 'Automática' });

    const again = await watch(bruno.name);
    await expect(again.quality).toHaveValue('auto');
    await expect.poll(again.width, { timeout: 30_000 }).toBe(1280);
    await Promise.all([ana, bruno, carla].map((p) => p.context.close()));
  });
});

test.describe('resolução adaptável', () => {
  test('se a internet de quem transmite não dá conta, a imagem encolhe sozinha e o painel diz por quê', async ({ browser }) => {
    test.setTimeout(100_000);
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno', { screen: { width: 1280, height: 720 } });
    await joinCall(ana.page);
    await joinCall(bruno.page);
    await startScreen(bruno.page);
    await ana.page.getByRole('button', { name: `Assistir à tela de ${bruno.name}` }).click();
    await expect(ana.page.getByRole('region', { name: `Tela de ${bruno.name}` }).locator('video')).toBeVisible();

    const panel = bruno.page.getByRole('status', { name: 'Estatísticas da transmissão' });
    await bruno.page.getByRole('region', { name: 'Sua tela' }).getByRole('button', { name: 'Estatísticas da transmissão' }).click();
    await expect(panel).toBeVisible();
    // Internet boa: nada de ajuste.
    await expect(panel).not.toContainText('resolução automática');

    // O navegador passa a dizer que a internet limita a imagem e que ela comporta ~3 Mbps (não dá para limitar o UDP de verdade aqui).
    await bruno.page.evaluate(() => {
      const original = RTCRtpSender.prototype.getStats;
      RTCRtpSender.prototype.getStats = async function () {
        const report = await original.call(this);
        const fake = new Map<string, unknown>();
        report.forEach((stat: Record<string, unknown>, id: string) => {
          if (stat['type'] === 'outbound-rtp' && stat['kind'] === 'video') fake.set(id, { ...stat, qualityLimitationReason: 'bandwidth' });
          else if (stat['type'] === 'candidate-pair' && stat['nominated']) fake.set(id, { ...stat, availableOutgoingBitrate: 3_000_000 });
          else fake.set(id, stat);
        });
        return fake as unknown as RTCStatsReport;
      };
    });
    // Depois do aquecimento (a estimativa de rede começa baixa) e de duas leituras ruins seguidas, a imagem encolhe.
    await expect(panel).toContainText(/resolução automática: sua internet comporta cerca de 3,6 Mbps/, { timeout: 60_000 });
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });
});

test.describe('o servidor de mídia cai e volta', () => {
  // Precisa do livekit-server (E2E_LIVEKIT_BIN = o caminho do executável) e do site apontando para ele
  // (E2E_LIVEKIT_URL = ws://localhost:7880). O teste liga, derruba e religa o servidor sozinho.
  test.skip(!process.env.E2E_LIVEKIT_URL || !process.env.E2E_LIVEKIT_BIN, 'sem E2E_LIVEKIT_URL e E2E_LIVEKIT_BIN');
  test.setTimeout(240_000);

  const portOpen = (port: number) =>
    new Promise<boolean>((resolve) => {
      const socket = connect(port, '127.0.0.1');
      socket.once('connect', () => (socket.destroy(), resolve(true)));
      socket.once('error', () => resolve(false));
    });

  test('a transmissão passa para a malha e volta sozinha ao servidor de mídia, com token novo', async ({ browser }) => {
    const port = Number(new URL(process.env.E2E_LIVEKIT_URL ?? 'ws://localhost:7880').port || 7880);
    const livekit: { proc: ChildProcess | null } = { proc: null };
    const start = async () => {
      livekit.proc = spawn(process.env.E2E_LIVEKIT_BIN ?? '', ['--dev', '--node-ip', '127.0.0.1'], { stdio: 'ignore' });
      await expect.poll(() => portOpen(port), { timeout: 20_000 }).toBe(true);
    };
    const stop = async () => {
      livekit.proc?.kill();
      livekit.proc = null;
      await expect.poll(() => portOpen(port), { timeout: 20_000 }).toBe(false);
    };
    await start();
    try {
      const ana = await openPerson(browser, 'Ana');
      const bruno = await openPerson(browser, 'Bruno', { screen: { width: 1280, height: 720 } });
      await joinCall(ana.page);
      await joinCall(bruno.page);
      await startScreen(bruno.page);
      await ana.page.getByRole('button', { name: `Assistir à tela de ${bruno.name}` }).click();
      const region = ana.page.getByRole('region', { name: `Tela de ${bruno.name}` });
      const video = region.locator('video');
      await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 30_000 }).toBeGreaterThan(0);
      await region.getByRole('button', { name: 'Estatísticas da transmissão' }).click();
      const stats = ana.page.getByRole('status', { name: 'Estatísticas da transmissão' });
      await expect(stats).toContainText('servidor de mídia', { timeout: 15_000 });

      // O servidor de mídia cai de vez: a tela segue pela malha, sem ninguém ficar sem imagem.
      await stop();
      await expect(stats).toContainText('direto (P2P)', { timeout: 90_000 });
      await expect(ana.page.getByText('A transmissão terminou.')).toHaveCount(0);

      // Fica fora tempo demais para a reconexão do próprio LiveKit dar conta (ela desiste em ~30 s): a sessão acaba de vez.
      await ana.page.waitForTimeout(60_000);

      // Ele volta: as duas pontas entram de novo (token novo) e a tela volta a passar por ele.
      await start();
      await expect(stats).toContainText('servidor de mídia', { timeout: 120_000 });
      await expect(ana.page.getByText('A transmissão terminou.')).toHaveCount(0);
      const before = await video.evaluate((v: HTMLVideoElement) => v.currentTime);
      await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 15_000 }).toBeGreaterThan(before);
      await Promise.all([ana, bruno].map((p) => p.context.close()));
    } finally {
      livekit.proc?.kill();
    }
  });
});
