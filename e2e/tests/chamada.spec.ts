import { expect, test, type Page } from '@playwright/test';
import { audioBytesReceived, joinCall, openPerson, startScreen } from '../support/app';

/**
 * Guarda as conexões em tempo real da página, para derrubá-las como faz a rede. Com `forgetCalls`, o servidor responde que a
 * chamada já acabou quando a pessoa tenta retomá-la (como depois de um reinício do servidor ou de passar do prazo): ela
 * precisa entrar de novo, do jeito de sempre. `sent` recebe o que a página manda, e com `server.down` ninguém se conecta.
 */
async function watchSockets(
  page: Page,
  { forgetCalls, sent, server: host }: { forgetCalls: boolean; sent?: string[]; server?: { down: boolean } },
): Promise<{ close(): void }[]> {
  const sockets: { close(): void }[] = [];
  if (host) await page.route(/socket\.io/, (route) => (host.down ? route.abort() : route.continue()));
  await page.routeWebSocket(/socket\.io/, (ws) => {
    if (host?.down) return void ws.close();
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      if (typeof message === 'string') sent?.push(message);
      const resume = forgetCalls && typeof message === 'string' ? /^42(\d*)\["voice:resume"/.exec(message) : null;
      if (resume) ws.send(`43${resume[1]}[{"ok":false,"error":"A chamada já acabou."}]`);
      else server.send(message);
    });
    sockets.push(ws);
  });
  return sockets;
}

/** O servidor passa a anunciar outra versão do site, respondendo com a demora de uma internet de verdade. */
async function announceNewVersion(page: Page): Promise<void> {
  await page.route('**/', async (route) => {
    if (route.request().resourceType() !== 'fetch') return route.continue();
    const real = await route.fetch();
    const html = (await real.text()).replace(/\/assets\/index-[\w-]+\.js/, '/assets/index-versaonova.js');
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await route.fulfill({ response: real, body: html }).catch(() => {});
  });
}

test.describe('chamada de voz', () => {
  test('duas pessoas entram na sala, se veem na lista e a voz de uma chega na outra', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno');
    await joinCall(ana.page);
    await joinCall(bruno.page);

    // As duas aparecem na sala, para as duas.
    for (const page of [ana.page, bruno.page]) {
      const room = page.getByRole('list', { name: 'Na sala Sala de estar' });
      await expect(room).toContainText(ana.name);
      await expect(room).toContainText(bruno.name);
    }

    // A voz (o tom do microfone falso) chega de verdade, nos dois sentidos.
    await expect.poll(() => audioBytesReceived(ana.page), { timeout: 20_000 }).toBeGreaterThan(2_000);
    await expect.poll(() => audioBytesReceived(bruno.page), { timeout: 20_000 }).toBeGreaterThan(2_000);
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });

  test('modo leve: ligado no meio da chamada, a voz continua chegando e o anel de quem fala também; fica guardado', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno');
    // Guarda os elementos de áudio da página: a voz toca neles, fora da árvore do documento.
    await ana.page.evaluate(() => {
      const scope = window as unknown as { __audios: HTMLAudioElement[] };
      scope.__audios = [];
      const Original = window.Audio;
      window.Audio = new Proxy(Original, {
        construct(target, args: [string?]) {
          const element = new target(...args);
          scope.__audios.push(element);
          return element;
        },
      });
    });
    /** Quantas vozes tocam direto do fluxo recebido (o caminho do modo leve), com som. */
    const direct = () =>
      ana.page.evaluate(() => {
        const received = ((window as unknown as { __peers: RTCPeerConnection[] }).__peers ?? []).flatMap((pc) => pc.getReceivers().map((r) => r.track));
        return (window as unknown as { __audios: HTMLAudioElement[] }).__audios.filter(
          (el) => !el.muted && !el.paused && el.srcObject instanceof MediaStream && el.srcObject.getAudioTracks().some((t) => received.includes(t)),
        ).length;
      });
    // O apito do microfone falso dura 60 ms, menos que o intervalo entre as medidas do anel: pode nunca ser visto. Aqui o Bruno
    // "fala" por 1,5 s e se cala por 1,7 s, como gente. O modo leve dele tira a IA de ruído, que apagaria um tom.
    await bruno.page.evaluate(() => {
      navigator.mediaDevices.getUserMedia = async () => {
        const context = new AudioContext();
        const tone = context.createOscillator();
        const gate = context.createGain();
        const out = context.createMediaStreamDestination();
        gate.gain.value = 0;
        tone.connect(gate).connect(out);
        tone.start();
        for (let at = 0; at < 120; at += 3.2) {
          gate.gain.setValueAtTime(0.4, context.currentTime + at);
          gate.gain.setValueAtTime(0, context.currentTime + at + 1.5);
        }
        return out.stream;
      };
    });
    const setLight = async (page: Page) => {
      await page.getByRole('button', { name: 'Configurações' }).first().click();
      await page.getByRole('button', { name: 'Desempenho' }).click();
      await page.getByRole('switch', { name: 'Modo leve' }).click();
      await page.keyboard.press('Escape');
    };
    await setLight(bruno.page);
    await joinCall(ana.page);
    await joinCall(bruno.page);
    const speaking = ana.page.getByRole('list', { name: 'Na sala Sala de estar' }).getByRole('listitem').filter({ hasText: bruno.name });
    await expect(speaking).toContainText('(falando)', { timeout: 20_000 });
    expect(await direct()).toBe(0);

    await setLight(ana.page);
    await expect.poll(direct).toBe(1);
    const before = await audioBytesReceived(ana.page);
    await expect.poll(() => audioBytesReceived(ana.page)).toBeGreaterThan(before + 2_000);
    // O anel apaga quando ele se cala e acende quando volta a falar, medido pelo caminho leve.
    await expect(speaking).not.toContainText('(falando)', { timeout: 10_000 });
    await expect(speaking).toContainText('(falando)', { timeout: 10_000 });

    // Desligar volta ao caminho normal, sem sair da chamada.
    await setLight(ana.page);
    await expect.poll(direct).toBe(0);
    await expect(speaking).toContainText('(falando)', { timeout: 10_000 });

    await setLight(ana.page);
    await ana.page.reload();
    await ana.page.getByRole('button', { name: 'Configurações' }).first().click();
    await ana.page.getByRole('button', { name: 'Desempenho' }).click();
    await expect(ana.page.getByRole('switch', { name: 'Modo leve' })).toBeChecked();
    await ana.page.getByRole('button', { name: 'Voz e vídeo' }).click();
    await expect(ana.page.getByRole('switch', { name: 'Cancelamento de ruído com IA' })).not.toBeChecked();
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });

  test('a voz é codificada a 64 kbps, e não nos 32 kbps do padrão do navegador', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno');
    await joinCall(ana.page);
    await joinCall(bruno.page);
    await expect.poll(() => audioBytesReceived(ana.page), { timeout: 20_000 }).toBeGreaterThan(2_000);

    for (const { page } of [ana, bruno]) {
      const sent = await page.evaluate(async () => {
        const peers = (window as unknown as { __peers?: RTCPeerConnection[] }).__peers ?? [];
        for (const pc of peers) {
          const report = await pc.getStats();
          const codecs = new Map<string, { sdpFmtpLine?: string }>();
          report.forEach((r) => r.type === 'codec' && codecs.set(r.id, r));
          const found: { target: number; fmtp: string }[] = [];
          report.forEach((r) => {
            if (r.type === 'outbound-rtp' && r.kind === 'audio') found.push({ target: r.targetBitrate, fmtp: codecs.get(r.codecId)?.sdpFmtpLine ?? '' });
          });
          if (found[0]) return found[0];
        }
        return null;
      });
      expect(sent?.fmtp).toContain('maxaveragebitrate=64000');
      expect(sent?.fmtp).toContain('useinbandfec=1');
      expect(sent?.target).toBe(64_000);
    }
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });

  test('mutar mostra o ícone para os outros, e sair da chamada tira a pessoa da sala', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno');
    await joinCall(ana.page);
    await joinCall(bruno.page);

    await bruno.page.getByRole('button', { name: 'Desativar microfone' }).first().click();
    await expect(bruno.page.getByRole('button', { name: 'Ativar microfone' }).first()).toBeVisible();
    // Na visão da chamada da Ana, o quadro do Bruno ganha o ícone de microfone desativado (a barra lateral tem outro igual).
    const muted = ana.page.getByRole('list', { name: 'Pessoas na chamada' }).getByLabel('Microfone desativado');
    await expect(muted).toBeVisible();

    await bruno.page.getByRole('button', { name: 'Ativar microfone' }).first().click();
    await expect(muted).toHaveCount(0);

    await bruno.page.getByRole('button', { name: 'Sair da chamada' }).first().click();
    await expect(bruno.page.getByText('Voz conectada')).toHaveCount(0);
    await expect(ana.page.getByRole('list', { name: 'Na sala Sala de estar' })).not.toContainText(bruno.name);
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });

  test('o indicador de conexão aparece ao lado de cada pessoa depois de alguns segundos', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno');
    await joinCall(ana.page);
    await joinCall(bruno.page);
    // Medido a cada 2 s sobre uma janela de ~8 s: no máximo em ~12 s já deve haver uma leitura.
    await expect(ana.page.getByRole('list', { name: 'Pessoas na chamada' }).getByRole('img', { name: /conexão/i }).first()).toBeVisible({ timeout: 25_000 });
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });

  test('a câmera chega a quem entra depois, some ao desligar e volta ao religar', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno');
    // O Bruno liga a câmera (a falsa do navegador) antes de a Ana chegar.
    await joinCall(bruno.page);
    await bruno.page.getByRole('button', { name: 'Câmera', exact: true }).first().click();
    await joinCall(ana.page);

    const video = ana.page.getByRole('list', { name: 'Pessoas na chamada' }).getByRole('listitem').filter({ hasText: bruno.name }).locator('video');
    const width = () => video.evaluate((v: HTMLVideoElement) => v.videoWidth);
    await expect.poll(width, { timeout: 20_000 }).toBeGreaterThan(0);

    await bruno.page.getByRole('button', { name: 'Câmera', exact: true }).first().click();
    await expect(video).toHaveCount(0);

    await bruno.page.getByRole('button', { name: 'Câmera', exact: true }).first().click();
    await expect.poll(width, { timeout: 20_000 }).toBeGreaterThan(0);
    // Religada, a imagem anda de verdade (não é o último quadro de antes).
    const time = () => video.evaluate((v: HTMLVideoElement) => v.currentTime);
    const before = await time();
    await expect.poll(time).toBeGreaterThan(before + 0.5);
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });

  test('o anel de quem fala aparece e some na hora, sem animação repintando a tela a cada fala', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    await joinCall(ana.page);
    // Os três lugares que desenham o anel: o quadro na chamada, o avatar dele e o avatar na lista lateral.
    const mine = (list: string) => ana.page.getByRole('list', { name: list }).getByRole('listitem').filter({ hasText: ana.name });
    const tile = mine('Pessoas na chamada');
    const row = mine('Na sala Sala de estar');
    for (const ring of [tile, tile.locator('span[aria-hidden]'), row.locator('span[aria-hidden]')]) {
      await expect(ring).toHaveCSS('transition-duration', '0s');
    }
    await ana.context.close();
  });

  test('numa janela em pé o mosaico da chamada usa uma coluna, e numa larga lado a lado', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana', { viewport: { width: 1080, height: 1920 } });
    const bruno = await openPerson(browser, 'Bruno');
    await joinCall(ana.page);
    await joinCall(bruno.page);

    const list = ana.page.getByRole('list', { name: 'Pessoas na chamada' });
    // A sala guarda por até 20 s (VOICE_GRACE_MS) quem perdeu a conexão sem se despedir, como as abas dos testes anteriores que o
    // navegador do CI fecha sem avisar: o mosaico só tem as duas pessoas daqui depois que esses lugares vencem.
    await expect(list.getByRole('listitem')).toHaveCount(2, { timeout: 25_000 });
    const columns = () => list.evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length);
    await expect.poll(columns).toBe(1);

    await ana.page.setViewportSize({ width: 1800, height: 700 });
    await expect.poll(columns).toBe(2);
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });

  test('quando a conexão cai no meio da chamada (como numa atualização), a pessoa volta sozinha para a sala, ainda mutada', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno');
    // Guarda as conexões em tempo real da Ana para derrubar a atual, como faz um reinício do servidor.
    const sockets = await watchSockets(ana.page, { forgetCalls: true });
    await ana.page.reload();
    await joinCall(ana.page);
    await joinCall(bruno.page);
    await ana.page.getByRole('button', { name: 'Desativar microfone' }).click();
    await expect(ana.page.getByRole('button', { name: 'Ativar microfone' })).toBeVisible();

    sockets.at(-1)?.close();

    // Os outros veem a Ana sair e, em seguida, voltar; ela fica de novo na chamada, ainda com o microfone fechado.
    const room = bruno.page.getByRole('list', { name: 'Na sala Sala de estar' });
    await expect(room).toContainText(ana.name);
    await expect(ana.page.getByText('Voz conectada')).toBeVisible({ timeout: 20_000 });
    await expect(ana.page.getByRole('button', { name: 'Ativar microfone' })).toBeVisible();
    await expect(room).toContainText(ana.name);

    // A queda ficou anotada no Diagnóstico: numa chamada, com o motivo e o tempo que levou para voltar (a lista é lida ao abrir,
    // então espera a conexão voltar antes).
    await expect
      .poll(() => ana.page.evaluate(() => localStorage.getItem('coreto:drops') ?? ''), { timeout: 20_000 })
      .toContain('"backMs"');
    await ana.page.getByRole('button', { name: 'Configurações' }).first().click();
    await ana.page.getByRole('navigation', { name: 'Categorias' }).getByRole('button', { name: 'Diagnóstico' }).click();
    const drops = ana.page.getByRole('list', { name: 'Quedas de conexão' });
    await expect(drops).toContainText('numa chamada');
    await expect(drops).toContainText('voltou em');
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });

  test('numa queda curta da conexão a chamada segue: as conexões diretas continuam as mesmas e a voz não para', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno');
    const sockets = await watchSockets(ana.page, { forgetCalls: false });
    await ana.page.reload();
    await joinCall(ana.page);
    await joinCall(bruno.page);
    await expect.poll(() => audioBytesReceived(ana.page), { timeout: 20_000 }).toBeGreaterThan(2_000);
    // Marca as conexões diretas de agora: se forem refeitas, as novas não terão a marca.
    await ana.page.evaluate(() => {
      for (const pc of (window as unknown as { __peers?: RTCPeerConnection[] }).__peers ?? []) (pc as unknown as { __mesma: boolean }).__mesma = true;
    });

    sockets.at(-1)?.close();

    // Para os outros a Ana nunca saiu, e para ela a chamada nem chegou a cair.
    const room = bruno.page.getByRole('list', { name: 'Na sala Sala de estar' });
    await expect(room).toContainText(ana.name);
    await expect(ana.page.getByText('Voz conectada')).toBeVisible();
    // Quando a conexão com o servidor volta, a queda fica anotada com o tempo que levou.
    await expect
      .poll(() => ana.page.evaluate(() => localStorage.getItem('coreto:drops') ?? ''), { timeout: 20_000 })
      .toContain('"backMs"');
    await expect(room).toContainText(ana.name);

    // Só as conexões em andamento: a sala pode ainda trazer, por até 20 s, quem saiu do teste anterior sem se despedir (as páginas
    // com `routeWebSocket` perdem o aviso de saída ao fechar), e com ela nunca se conecta.
    const peers = await ana.page.evaluate(() =>
      ((window as unknown as { __peers?: RTCPeerConnection[] }).__peers ?? []).filter((pc) => pc.connectionState === 'connected').map((pc) => ({
        mesma: Boolean((pc as unknown as { __mesma?: boolean }).__mesma),
        state: pc.connectionState,
      })),
    );
    expect(peers).toEqual([{ mesma: true, state: 'connected' }]);
    const before = await audioBytesReceived(ana.page);
    await expect.poll(() => audioBytesReceived(ana.page), { timeout: 20_000 }).toBeGreaterThan(before + 2_000);
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });

  test('quem transmite continua no ar depois de uma queda curta da conexão, sem precisar retomar', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana', { screen: { color: '#7a2d9e', width: 1280, height: 720 } });
    const sockets = await watchSockets(ana.page, { forgetCalls: false });
    await ana.page.reload();
    await joinCall(ana.page);
    await startScreen(ana.page);

    sockets.at(-1)?.close();
    await expect
      .poll(() => ana.page.evaluate(() => localStorage.getItem('coreto:drops') ?? ''), { timeout: 20_000 })
      .toContain('"backMs"');

    await expect(ana.page.getByRole('region', { name: 'Sua tela' })).toBeVisible();
    await expect(ana.page.getByText('Sua transmissão caiu junto com a conexão.')).toHaveCount(0);
    await ana.context.close();
  });

  test('recarregar a página (F5 ou Ctrl+F5) no meio da chamada volta para a mesma sala, ainda mutado', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno');
    await joinCall(ana.page);
    await joinCall(bruno.page);
    await ana.page.getByRole('button', { name: 'Desativar microfone' }).click();
    await expect(ana.page.getByRole('button', { name: 'Ativar microfone' })).toBeVisible();

    // Recarrega ignorando o cache, como o Ctrl+F5.
    await ana.page.reload({ waitUntil: 'load' });
    await expect(ana.page.getByText('Voz conectada')).toBeVisible({ timeout: 20_000 });
    await expect(ana.page.getByRole('button', { name: 'Ativar microfone' })).toBeVisible();
    await expect(bruno.page.getByRole('list', { name: 'Na sala Sala de estar' })).toContainText(ana.name);

    // Quem saiu da chamada de propósito não é puxado de volta ao recarregar.
    await ana.page.getByRole('button', { name: 'Sair da chamada' }).click();
    await ana.page.reload({ waitUntil: 'load' });
    await expect(ana.page.getByRole('button', { name: 'Criar um espaço' })).toBeVisible();
    await expect(ana.page.getByText('Voz conectada')).toHaveCount(0);
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });

  test('quando o site ganha versão nova, a aba recarrega sozinha e volta para a chamada (uma vez só por versão)', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    await joinCall(ana.page);
    await ana.page.evaluate(() => ((window as unknown as { __antes?: boolean }).__antes = true));

    // O servidor passa a anunciar outro arquivo principal do site (só para a conferência de versão, não para a página em si).
    await ana.page.route('**/', async (route) => {
      if (route.request().resourceType() !== 'fetch') return route.continue();
      const real = await route.fetch();
      const html = (await real.text()).replace(/\/assets\/index-[\w-]+\.js/, '/assets/index-versaonova.js');
      await route.fulfill({ response: real, body: html });
    });
    await ana.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));

    // Recarregou (a marca da página antiga some) e a chamada voltou.
    // No instante em que a página recarrega, a pergunta a ela falha: conta como "ainda não".
    await expect
      .poll(() => ana.page.evaluate(() => (window as unknown as { __antes?: boolean }).__antes ?? null).catch(() => true))
      .toBeNull();
    await expect(ana.page.getByText('Voz conectada')).toBeVisible({ timeout: 20_000 });

    // Na mesma versão anunciada não recarrega de novo, mesmo com a conferência repetida.
    await ana.page.evaluate(() => ((window as unknown as { __depois?: boolean }).__depois = true));
    await ana.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await ana.page.waitForTimeout(1500);
    expect(await ana.page.evaluate(() => (window as unknown as { __depois?: boolean }).__depois)).toBe(true);
    await ana.context.close();
  });

  for (const { outage, downMs } of [
    { outage: 'rápido', downMs: 0 },
    { outage: 'demorado (mais que o tempo que a chamada é mantida)', downMs: 17_000 },
  ]) {
    test(`numa atualização com reinício ${outage}, a pessoa entra de novo na chamada uma vez só, já na versão nova`, async ({ browser }) => {
      test.setTimeout(75_000);
      const ana = await openPerson(browser, 'Ana');
      const sent: string[] = [];
      const server = { down: false };
      const sockets = await watchSockets(ana.page, { forgetCalls: true, sent, server });
      await ana.page.reload();
      await joinCall(ana.page);
      await ana.page.getByRole('button', { name: 'Desativar microfone' }).click();
      await ana.page.evaluate(() => ((window as unknown as { __antes?: boolean }).__antes = true));
      await announceNewVersion(ana.page);
      sent.length = 0;

      server.down = downMs > 0;
      sockets.at(-1)?.close();
      if (downMs) await ana.page.waitForTimeout(downMs);
      server.down = false;

      // Recarregou na versão nova e voltou para a chamada, ainda mutada.
      await expect
        .poll(() => ana.page.evaluate(() => (window as unknown as { __antes?: boolean }).__antes ?? null).catch(() => true), { timeout: 25_000 })
        .toBeNull();
      await expect(ana.page.getByText('Voz conectada')).toBeVisible({ timeout: 20_000 });
      await expect(ana.page.getByRole('button', { name: 'Ativar microfone' })).toBeVisible();
      // Entrar antes de recarregar seria cair duas vezes.
      expect(sent.filter((message) => message.includes('"voice:join"'))).toHaveLength(1);
      await ana.context.close();
    });
  }

  test('o app de desktop pode retomar a transmissão sozinho: o evento de retomada volta ao ar sem clicar no botão', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana', { screen: { color: '#7a2d9e', width: 1280, height: 720 } });
    const sockets = await watchSockets(ana.page, { forgetCalls: true });
    await ana.page.reload();
    await joinCall(ana.page);
    await startScreen(ana.page);

    sockets.at(-1)?.close();
    await expect(ana.page.getByText('Sua transmissão caiu junto com a conexão.')).toBeVisible({ timeout: 20_000 });

    // É o que o app de desktop dispara depois de reaproveitar a tela ou janela de antes.
    await ana.page.evaluate(() => window.dispatchEvent(new Event('coreto:resume-screen')));
    await expect(ana.page.getByRole('region', { name: 'Sua tela' })).toBeVisible();
    await expect(ana.page.getByText('Sua transmissão caiu junto com a conexão.')).toHaveCount(0);
    await ana.context.close();
  });

  test('quem transmitia vê o botão para retomar a transmissão depois da queda, e um clique volta ao ar', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana', { screen: { color: '#7a2d9e', width: 1280, height: 720 } });
    const sockets = await watchSockets(ana.page, { forgetCalls: true });
    await ana.page.reload();
    await joinCall(ana.page);
    await startScreen(ana.page);

    sockets.at(-1)?.close();

    // A chamada volta sozinha, a transmissão não: aparece o aviso com o botão.
    await expect(ana.page.getByText('Sua transmissão caiu junto com a conexão.')).toBeVisible({ timeout: 20_000 });
    await expect(ana.page.getByText('Voz conectada')).toBeVisible();
    await expect(ana.page.getByRole('region', { name: 'Sua tela' })).toHaveCount(0);

    // Um clique retoma (com as escolhas de qualidade de antes) e o aviso some.
    await ana.page.getByRole('button', { name: 'Retomar transmissão' }).click();
    await expect(ana.page.getByRole('region', { name: 'Sua tela' })).toBeVisible();
    await expect(ana.page.getByText('Sua transmissão caiu junto com a conexão.')).toHaveCount(0);
    await ana.context.close();
  });
});
