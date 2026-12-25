import { expect, test } from '@playwright/test';
import { audioBytesReceived, joinCall, openPerson } from '../support/app';

// Confere tudo antes de falhar, para um erro não esconder os outros.
const soft = expect.configure({ soft: true });

test.describe('configurações de voz', () => {
  test('o volume das chamadas vai até 200% e continua assim depois de recarregar', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    await ana.page.getByRole('button', { name: 'Configurações' }).click();
    const slider = ana.page.getByRole('slider', { name: /Volume das chamadas/ });
    await expect(slider).toHaveAttribute('max', '2');
    await expect(slider).toHaveValue('1');

    await slider.fill('2');
    await expect(ana.page.getByText('200%', { exact: true }).first()).toBeVisible();

    await ana.page.reload();
    await ana.page.getByRole('button', { name: 'Configurações' }).click();
    await expect(ana.page.getByRole('slider', { name: /Volume das chamadas/ })).toHaveValue('2');
    await ana.context.close();
  });

  test('com o volume acima de 100% a chamada continua funcionando e o ganho é aplicado de verdade', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno');
    // Guardado antes de entrar: a chamada já nasce com o ganho extra.
    await ana.page.evaluate(() => {
      const key = 'coreto.settings';
      const saved = JSON.parse(localStorage.getItem(key) ?? '{}');
      localStorage.setItem(key, JSON.stringify({ ...saved, voice: { ...(saved.voice ?? {}), outputVolume: 2 } }));
    });
    // Registra os nós de ganho que a página cria, para ler o ganho que a voz de verdade recebeu.
    await ana.page.addInitScript(() => {
      const gains: GainNode[] = [];
      (window as unknown as { __gains: GainNode[] }).__gains = gains;
      const create = AudioContext.prototype.createGain;
      AudioContext.prototype.createGain = function (this: AudioContext) {
        const node = create.call(this);
        gains.push(node);
        return node;
      };
    });
    await ana.page.reload();
    await joinCall(ana.page);
    await joinCall(bruno.page);
    await expect.poll(() => audioBytesReceived(ana.page), { timeout: 20_000 }).toBeGreaterThan(2_000);

    // A voz do Bruno toca com o dobro do ganho (o elemento de áudio vai a 100% e o resto é ganho).
    const gainValues = () => ana.page.evaluate(() => (window as unknown as { __gains: GainNode[] }).__gains.map((g) => Math.round(g.gain.value * 100) / 100));
    await expect.poll(gainValues, { timeout: 10_000 }).toContain(2);

    // Baixar o volume no meio da chamada tira o ganho extra na hora.
    await ana.page.getByRole('button', { name: 'Configurações' }).first().click();
    await ana.page.getByRole('slider', { name: /Volume das chamadas/ }).fill('0.5');
    await expect.poll(gainValues, { timeout: 10_000 }).not.toContain(2);
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });

  test('a voz dos outros chega sem ajuste automático, mesmo para quem tinha os ajustes antigos ligados', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno');
    // Como estava guardado no aparelho de quem usava as versões antigas.
    await ana.page.evaluate(() => {
      const key = 'coreto.settings';
      const saved = JSON.parse(localStorage.getItem(key) ?? '{}');
      localStorage.setItem(key, JSON.stringify({ ...saved, voice: { ...(saved.voice ?? {}), autoGainControl: true, levelVoices: true } }));
    });
    // Registra os microfones abertos e por onde passa o som de cada voz.
    await ana.page.addInitScript(() => {
      const w = window as unknown as { __mics: MediaStreamTrack[]; __toOutput: string[] };
      w.__mics = [];
      w.__toOutput = [];
      const open = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async (constraints) => {
        const stream = await open(constraints);
        w.__mics.push(...stream.getAudioTracks());
        return stream;
      };
      // Quem escreve na saída da voz: o volume direto, ou o fim do limitador (ganho fixo de 4).
      const connect = AudioNode.prototype.connect as (this: AudioNode, ...args: unknown[]) => AudioNode;
      AudioNode.prototype.connect = function (this: AudioNode, ...args: unknown[]) {
        if (args[0] instanceof MediaStreamAudioDestinationNode && this instanceof GainNode) {
          w.__toOutput.push(this.gain.value === 4 ? 'limitador' : 'direto');
        }
        return connect.apply(this, args);
      } as typeof AudioNode.prototype.connect;
    });
    await ana.page.reload();
    await joinCall(ana.page);
    await joinCall(bruno.page);
    await expect.poll(() => audioBytesReceived(ana.page), { timeout: 20_000 }).toBeGreaterThan(2_000);

    const mic = () => ana.page.evaluate(() => (window as unknown as { __mics: MediaStreamTrack[] }).__mics.at(-1)!.getSettings());
    expect.soft((await mic()).autoGainControl).toBe(false);
    // Em 100% nada mexe na voz: nem nivelador, nem limitador.
    const paths = () => ana.page.evaluate(() => (window as unknown as { __toOutput: string[] }).__toOutput);
    expect.soft(await paths()).toContain('direto');
    expect.soft(await paths()).not.toContain('limitador');

    await ana.page.getByRole('button', { name: 'Configurações' }).first().click();
    await expect(ana.page.getByRole('switch', { name: 'Cancelamento de eco' })).toBeVisible();
    await expect.soft(ana.page.getByRole('switch', { name: 'Controle automático de ganho' })).toHaveCount(0);
    await expect.soft(ana.page.getByRole('switch', { name: 'Igualar o volume das vozes' })).toHaveCount(0);

    // Acima de 100% o limitador entra, para o ganho extra não estourar; voltando a 100%, sai.
    const volume = ana.page.getByRole('slider', { name: /Volume das chamadas/ });
    await volume.fill('2');
    await soft.poll(async () => (await paths()).at(-1)).toBe('limitador');
    await volume.fill('1');
    await soft.poll(async () => (await paths()).at(-1)).toBe('direto');

    // Mudar o processamento no meio da chamada vale na hora: sem a IA, quem limpa o ruído é o navegador.
    expect((await mic()).noiseSuppression).toBe(false);
    await ana.page.getByRole('switch', { name: 'Cancelamento de ruído com IA' }).click();
    await soft.poll(async () => (await mic()).noiseSuppression, { timeout: 10_000 }).toBe(true);
    expect.soft((await mic()).autoGainControl).toBe(false);
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });
});

test.describe('atalhos de teclado', () => {
  test('grava o atalho de mutar, passa para outro o que já está em uso e remove', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const { page } = ana;
    await page.getByRole('button', { name: 'Configurações' }).click();
    await page.getByRole('button', { name: 'Atalhos', exact: true }).click();

    const mute = page.locator('div.border-b', { hasText: 'Ativar/desativar microfone' });
    await mute.getByRole('button', { name: 'Gravar' }).click();
    await page.keyboard.press('Shift+KeyV');
    await expect(mute).toContainText('Shift + V');

    // O mesmo atalho em outra ação passa para ela, sem perguntar.
    const deafen = page.locator('div.border-b', { hasText: 'Ativar/desativar som' });
    await deafen.getByRole('button', { name: 'Gravar' }).click();
    await page.keyboard.press('Shift+KeyV');
    await expect(deafen).toContainText('Shift + V');
    await expect(mute).toContainText('Sem atalho');
    await expect(page.getByRole('status').filter({ hasText: 'saiu de' })).toHaveText('Shift + V saiu de “Ativar/desativar microfone”.');

    // Fica guardado ao recarregar e dá para remover.
    await page.reload();
    await page.getByRole('button', { name: 'Configurações' }).click();
    await page.getByRole('button', { name: 'Atalhos', exact: true }).click();
    await expect(deafen).toContainText('Shift + V');
    await expect(mute).toContainText('Sem atalho');
    await deafen.getByRole('button', { name: /Remover o atalho de/ }).click();
    await expect(deafen).toContainText('Sem atalho');
    await ana.context.close();
  });

  test('segurar o botão do mouse muta, e soltar abre o microfone de novo', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno');
    const { page } = bruno;
    await joinCall(ana.page);
    await joinCall(page);
    await page.getByRole('button', { name: 'Configurações' }).first().click();
    await page.getByRole('button', { name: 'Atalhos', exact: true }).click();
    const row = page.locator('div.border-b', { hasText: 'Mutar enquanto segura' });
    await row.getByRole('button', { name: 'Gravar' }).click();
    // O Playwright só aperta os botões esquerdo, do meio e direito; os laterais seguem o mesmo caminho.
    await page.mouse.click(5, 5, { button: 'middle' });
    await expect(row).toContainText('Botão do meio');
    await page.keyboard.press('Escape');
    await expect(row).toHaveCount(0);

    const mutedForAna = ana.page.getByRole('list', { name: 'Pessoas na chamada' }).getByLabel('Microfone desativado');
    const closed = page.getByRole('button', { name: 'Ativar microfone', exact: true }).first();
    const opened = page.getByRole('button', { name: 'Desativar microfone', exact: true }).first();
    await page.mouse.down({ button: 'middle' });
    await expect(closed).toBeVisible();
    await expect(mutedForAna).toBeVisible();
    await page.mouse.up({ button: 'middle' });
    await expect(opened).toBeVisible();
    await expect(mutedForAna).toHaveCount(0);

    // Quem já estava mutado continua mutado depois de soltar.
    await opened.click();
    await page.mouse.down({ button: 'middle' });
    await page.mouse.up({ button: 'middle' });
    await page.waitForTimeout(300);
    await expect(closed).toBeVisible();
    await closed.click();
    await expect(opened).toBeVisible();

    // Digitando na conversa, o botão do mouse também vale (não é texto), e um toque rápido não deixa mutado.
    await page.getByRole('button', { name: 'geral', exact: true }).click();
    await page.getByRole('textbox', { name: /^Mensagem para / }).focus();
    await page.mouse.down({ button: 'middle' });
    await expect(closed).toBeVisible();
    await page.mouse.up({ button: 'middle' });
    await expect(opened).toBeVisible();
    await page.mouse.down({ button: 'middle' });
    await page.mouse.up({ button: 'middle' });
    await page.waitForTimeout(300);
    await expect(opened).toBeVisible();

    // Se a janela perde o foco com o botão apertado, o "soltou" não chega: o microfone volta mesmo assim.
    await page.mouse.down({ button: 'middle' });
    await expect(closed).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await expect(opened).toBeVisible();
    await page.mouse.up({ button: 'middle' });
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });

  test('no app de desktop, o aviso de apertou e soltou vem do app; o app antigo só usa o mouse com o Coreto em foco', async ({ browser }) => {
    const bruno = await openPerson(browser, 'Bruno');
    const { page } = bruno;
    // O app de mentira: guarda o que o site pediu e deixa o teste avisar que o atalho foi apertado e solto.
    const fakeApp = (canRelease: boolean) =>
      page.addInitScript((release) => {
        const w = window as unknown as Record<string, unknown>;
        w.__asked = {};
        w.coretoDesktop = {
          version: '0.0.0',
          platform: 'win32',
          getUpdateState: async () => ({ status: 'latest' }),
          onUpdateState: () => () => {},
          getOpenAtLogin: async () => null,
          setKeyBinds: async (binds: Record<string, { spec: string | null }>) => {
            w.__asked = binds;
            return Object.fromEntries(Object.entries(binds).map(([name, bind]) => [name, bind.spec ? 'watcher' : 'off']));
          },
          onShortcut: (listener: unknown) => ((w.__press = listener), () => {}),
          ...(release && { onShortcutRelease: (listener: unknown) => ((w.__release = listener), () => {}) }),
        };
        localStorage.setItem('coreto.settings', JSON.stringify({ keybinds: { holdMute: ['Mouse4'], mute: ['Mouse5'] } }));
      }, canRelease);
    const asked = () => page.evaluate(() => (window as unknown as { __asked: Record<string, { spec: string | null }> }).__asked);

    await fakeApp(true);
    await page.reload();
    await joinCall(page);
    await expect.poll(async () => (await asked()).holdMute?.spec).toBe('F004');
    expect((await asked()).mute.spec).toBe('F005');
    const opened = page.getByRole('button', { name: 'Desativar microfone', exact: true }).first();
    const closed = page.getByRole('button', { name: 'Ativar microfone', exact: true }).first();
    await page.evaluate(() => (window as unknown as { __press: (a: string) => void }).__press('holdMute'));
    await expect(closed).toBeVisible();
    await page.evaluate(() => (window as unknown as { __release: (a: string) => void }).__release('holdMute'));
    await expect(opened).toBeVisible();

    await fakeApp(false);
    await page.reload();
    await expect.poll(async () => 'mute' in (await asked())).toBe(true);
    expect((await asked()).mute.spec).toBeNull();
    expect(await asked()).not.toHaveProperty('holdMute');
    await bruno.context.close();
  });

  test('apertar para falar: o microfone só abre com a tecla apertada, sem a pessoa aparecer mutada', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno');
    const { page } = bruno;
    await joinCall(ana.page);
    await joinCall(page);
    /** O microfone do Bruno está aberto para quem está na chamada? */
    const sending = () =>
      page.evaluate(() =>
        (window as unknown as { __peers: RTCPeerConnection[] }).__peers
          .filter((pc) => pc.connectionState === 'connected')
          .some((pc) => pc.getSenders().some((sender) => sender.track?.kind === 'audio' && sender.track.enabled)),
      );
    await expect.poll(sending).toBe(true);

    await page.getByRole('button', { name: 'Configurações' }).first().click();
    await page.getByRole('button', { name: 'Atalhos', exact: true }).click();
    const row = page.locator('div.border-b', { hasText: 'Apertar para falar' }).last();
    await row.getByRole('button', { name: 'Gravar' }).click();
    await page.keyboard.press('KeyV');
    await expect(row).toContainText('V');
    await expect.poll(sending).toBe(false);
    await page.keyboard.press('Escape');
    await expect(row).toHaveCount(0);
    await expect(page.getByText('Segure V para falar')).toBeVisible();

    await page.getByRole('button', { name: 'Desativar microfone', exact: true }).first().focus();
    await page.keyboard.down('KeyV');
    await expect.poll(sending).toBe(true);
    await page.keyboard.up('KeyV');
    await expect.poll(sending).toBe(false);
    await expect(ana.page.getByRole('list', { name: 'Pessoas na chamada' }).getByLabel('Microfone desativado')).toHaveCount(0);

    // Mutado, a tecla não abre; e a tecla digitada na conversa é texto.
    await page.getByRole('button', { name: 'Desativar microfone', exact: true }).first().click();
    await page.keyboard.down('KeyV');
    await page.waitForTimeout(300);
    expect(await sending()).toBe(false);
    await page.keyboard.up('KeyV');
    await page.getByRole('button', { name: 'Ativar microfone', exact: true }).first().click();
    await page.getByRole('button', { name: 'geral', exact: true }).click();
    const box = page.getByRole('textbox', { name: /^Mensagem para / });
    await box.focus();
    await page.keyboard.down('KeyV');
    await page.waitForTimeout(300);
    expect(await sending()).toBe(false);
    await page.keyboard.up('KeyV');
    await expect(box).toHaveValue('v');

    // Perdendo o foco com a tecla apertada, o microfone fecha.
    await box.blur();
    await page.keyboard.down('KeyV');
    await expect.poll(sending).toBe(true);
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await expect.poll(sending).toBe(false);
    await page.keyboard.up('KeyV');
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });

  test('apertar para falar vale fora do Coreto pelo app de desktop já instalado, no lugar de mutar enquanto segura', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno');
    const { page } = bruno;
    await page.addInitScript(() => {
      const w = window as unknown as Record<string, unknown>;
      w.__asked = {};
      w.coretoDesktop = {
        version: '0.8.0',
        platform: 'win32',
        getUpdateState: async () => ({ status: 'latest' }),
        onUpdateState: () => () => {},
        getOpenAtLogin: async () => null,
        setKeyBinds: async (binds: Record<string, { spec: string | null }>) => {
          w.__asked = binds;
          return Object.fromEntries(Object.entries(binds).map(([name, bind]) => [name, bind.spec ? 'watcher' : 'off']));
        },
        onShortcut: (listener: unknown) => ((w.__press = listener), () => {}),
        onShortcutRelease: (listener: unknown) => ((w.__release = listener), () => {}),
      };
      localStorage.setItem('coreto.settings', JSON.stringify({ keybinds: { holdMute: ['Mouse4'], pushToTalk: ['KeyV'] } }));
    });
    await page.reload();
    await joinCall(ana.page);
    await joinCall(page);
    // O app só conhece "holdMute": é com esse nome que vai a tecla de falar.
    await expect.poll(() => page.evaluate(() => (window as unknown as { __asked: Record<string, { spec: string | null }> }).__asked.holdMute?.spec)).toBe('2F');
    const sending = () =>
      page.evaluate(() =>
        (window as unknown as { __peers: RTCPeerConnection[] }).__peers.some(
          (pc) => pc.connectionState === 'connected' && pc.getSenders().some((sender) => sender.track?.kind === 'audio' && sender.track.enabled),
        ),
      );
    expect(await sending()).toBe(false);
    await page.evaluate(() => (window as unknown as { __press: (a: string) => void }).__press('holdMute'));
    await expect.poll(sending).toBe(true);
    await expect(page.getByRole('button', { name: 'Desativar microfone', exact: true }).first()).toBeVisible();
    await page.evaluate(() => (window as unknown as { __release: (a: string) => void }).__release('holdMute'));
    await expect.poll(sending).toBe(false);
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });
});
