import { expect, test, type Page } from '@playwright/test';
import { audioBytesReceived, joinCall, openPerson } from '../support/app';

const people = (page: Page) => page.getByRole('list', { name: 'Pessoas na chamada' });
const room = (page: Page) => page.getByRole('list', { name: 'Na sala Sala de estar' });

/** Abre o menu (botão direito) no quadro de alguém na chamada. */
async function openMenu(page: Page, name: string) {
  await people(page).getByRole('listitem').filter({ hasText: name }).click({ button: 'right' });
  return page.getByRole('dialog', { name: `Volume de ${name}` });
}

test.describe('mutar e tirar alguém da chamada', () => {
  test('mutar fecha o microfone da pessoa, que abre de novo quando quiser', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno');
    await joinCall(ana.page);
    await joinCall(bruno.page);
    await expect.poll(() => audioBytesReceived(ana.page), { timeout: 20_000 }).toBeGreaterThan(2_000);

    const menu = await openMenu(ana.page, bruno.name);
    await menu.getByRole('button', { name: 'Mutar para todos' }).click();
    await expect(menu).toHaveCount(0);

    // O Bruno fica mudo de verdade (o botão dele muda), sabe quem foi, e os outros veem o ícone.
    await expect(bruno.page.getByRole('button', { name: 'Ativar microfone' }).first()).toBeVisible();
    await expect(bruno.page.getByRole('alert')).toContainText(`${ana.name} fechou o seu microfone.`);
    const mutedIcon = people(ana.page).getByLabel('Microfone desativado');
    await expect(mutedIcon).toBeVisible();

    // Já mudo: não há o que mutar.
    await expect((await openMenu(ana.page, bruno.name)).getByRole('button', { name: 'Mutar para todos' })).toBeDisabled();
    await ana.page.keyboard.press('Escape');

    await bruno.page.getByRole('button', { name: 'Ativar microfone' }).first().click();
    await expect(mutedIcon).toHaveCount(0);
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });

  test('tirar desconecta a pessoa, que sabe quem foi e pode voltar', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bruno = await openPerson(browser, 'Bruno');
    await joinCall(ana.page);
    await joinCall(bruno.page);
    await expect(room(ana.page)).toContainText(bruno.name);

    const menu = await openMenu(ana.page, bruno.name);
    await menu.getByRole('button', { name: 'Tirar da chamada' }).click();

    await expect(bruno.page.getByText('Voz conectada')).toHaveCount(0);
    await expect(bruno.page.getByRole('alert')).toContainText(`${ana.name} tirou você da chamada.`);
    await expect(room(ana.page)).not.toContainText(bruno.name);
    // Não volta sozinho (como voltaria numa queda), nem recarregando a página.
    await bruno.page.reload();
    await expect(bruno.page.getByRole('textbox', { name: 'Mensagem para #geral' })).toBeVisible();
    // Uma volta automática aconteceria logo depois de conectar: dá tempo para ela antes de conferir que não houve.
    await bruno.page.waitForTimeout(1_500);
    await expect(room(ana.page)).not.toContainText(bruno.name);

    await joinCall(bruno.page);
    await expect(room(ana.page)).toContainText(bruno.name);
    await Promise.all([ana, bruno].map((p) => p.context.close()));
  });

  test('no celular, com a chamada em tela cheia, o aviso de quem mutou e de quem tirou aparece', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const carla = await openPerson(browser, 'Carla', { viewport: { width: 390, height: 844 }, touch: true });
    await joinCall(ana.page);
    await carla.page.getByRole('button', { name: 'Voltar à lista' }).click();
    await carla.page.getByRole('button', { name: 'Sala de estar', exact: true }).click();
    await expect(carla.page.getByRole('region', { name: 'Chamada em andamento' })).toBeVisible();
    // A lista (onde fica o aviso no computador) está escondida: o que aparecer é o da tela cheia.
    const notice = carla.page.getByRole('alert').filter({ visible: true });

    await (await openMenu(ana.page, carla.name)).getByRole('button', { name: 'Mutar para todos' }).click();
    await expect(notice).toContainText(`${ana.name} fechou o seu microfone.`);
    await notice.getByRole('button', { name: 'Fechar aviso' }).click();
    await expect(notice).toHaveCount(0);

    await (await openMenu(ana.page, carla.name)).getByRole('button', { name: 'Tirar da chamada' }).click();
    await expect(notice).toContainText(`${ana.name} tirou você da chamada.`);
    await Promise.all([ana, carla].map((p) => p.context.close()));
  });
});
