import { expect, test, type Page } from '@playwright/test';
import { messageRow, openPerson, PIN, send, signIn, uniqueName } from '../support/app';

async function openAccountSettings(page: Page) {
  await page.getByRole('button', { name: 'Configurações', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Configurações' });
  await settings.getByRole('button', { name: 'PIN e saída', exact: true }).click();
  return settings;
}

const loginScreen = (page: Page) => page.getByPlaceholder('Seu nome');

test.describe('PIN e saída da conta', () => {
  test('trocar o PIN: o novo entra, o antigo não, e o outro aparelho volta para a tela de entrar', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    // O "outro aparelho": a mesma conta aberta em outro navegador.
    const other = await browser.newContext({ locale: 'pt-BR' });
    const phone = await other.newPage();
    await signIn(phone, ana.name);

    const settings = await openAccountSettings(ana.page);
    const change = settings.getByRole('button', { name: 'Trocar o PIN' });
    await expect(change).toBeDisabled();

    // Os dois PINs novos diferentes não deixam trocar.
    await settings.getByLabel('PIN de agora').fill(PIN);
    await settings.getByLabel('PIN novo', { exact: true }).fill('9087');
    await settings.getByLabel('Repita o PIN novo').fill('9088');
    await expect(change).toBeDisabled();
    await expect(settings.getByText('Os dois PINs novos precisam ser iguais.')).toBeVisible();

    // O PIN de agora errado: avisa e não troca nada.
    await settings.getByLabel('PIN de agora').fill('0000');
    await settings.getByLabel('Repita o PIN novo').fill('9087');
    await change.click();
    await expect(settings.getByRole('alert')).toContainText('PIN de agora está incorreto');

    await settings.getByLabel('PIN de agora').fill(PIN);
    await change.click();
    await expect(settings.getByRole('status')).toContainText('o PIN foi trocado');

    // Quem trocou continua dentro, e o outro aparelho caiu na tela de entrar.
    await expect(settings).toBeVisible();
    await expect(loginScreen(phone)).toBeVisible();
    await ana.page.reload();
    await expect(ana.page.getByRole('textbox', { name: 'Mensagem para #geral' })).toBeVisible();

    // O PIN antigo não entra mais; o novo entra.
    await phone.getByPlaceholder('Seu nome').fill(ana.name);
    await phone.getByPlaceholder('••••').fill(PIN);
    await phone.getByRole('button', { name: 'Entrar', exact: true }).click();
    await expect(phone.getByText('PIN incorreto')).toBeVisible();
    await signIn(phone, ana.name, '9087');

    await other.close();
    await ana.context.close();
  });

  test('sair da conta volta para a tela de entrar, e entrar de novo traz tudo de volta', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bia = await openPerson(browser, 'Bia');
    const text = uniqueName('antes de sair');
    await send(ana.page, text);

    const settings = await openAccountSettings(ana.page);
    await settings.getByRole('button', { name: 'Sair da conta' }).click();
    // Pede para confirmar: sem o PIN a pessoa não volta.
    await expect(settings.getByText('Sem o PIN, não dá para voltar.')).toBeVisible();
    await settings.getByRole('button', { name: 'Cancelar' }).click();
    await expect(ana.page.getByRole('textbox', { name: 'Mensagem para #geral' })).toBeVisible();
    await settings.getByRole('button', { name: 'Sair da conta' }).click();
    await settings.getByRole('button', { name: 'Sim, sair da conta' }).click();

    await expect(loginScreen(ana.page)).toBeVisible();
    await ana.page.reload();
    await expect(loginScreen(ana.page)).toBeVisible();

    // Sair não apaga nada: as mensagens dela continuam lá para os outros.
    await expect(messageRow(bia.page, text)).toContainText(ana.name);

    await signIn(ana.page, ana.name);
    await expect(messageRow(ana.page, text)).toBeVisible();

    await ana.context.close();
    await bia.context.close();
  });
});
