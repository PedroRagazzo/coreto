import { expect, test, type Page } from '@playwright/test';
import { joinCall, messageRow, openPerson, send, uniqueName } from '../support/app';

const members = (page: Page) => page.getByRole('complementary', { name: 'Membros' });
const room = (page: Page) => page.getByRole('list', { name: 'Na sala Sala de estar' });
/** O grupo "Online" da lista de membros. */
const onlineGroup = (page: Page) =>
  members(page)
    .locator('section')
    .filter({ has: page.locator('h3', { hasText: 'Online' }) });
/** Quem está em chamada vê o palco; voltar ao #geral mostra a conversa e os membros (a chamada segue). */
const openChat = (page: Page) => page.getByRole('button', { name: 'geral', exact: true }).first().click();

async function openMaskDialog(admin: Page, name: string) {
  await members(admin).getByText(name).hover();
  await admin.getByRole('button', { name: `Máscara da conta de ${name}` }).click();
  return admin.getByRole('dialog', { name: 'Máscara da conta' });
}

test.describe('máscara de conta', () => {
  test('a conta vê o Coreto parado, os outros veem tudo, e tirando volta ao normal', async ({ browser }) => {
    test.setTimeout(120_000);
    // A conta do administrador é a mesma de outros testes, que já a criaram.
    const admin = await openPerson(browser, 'Admin', { name: 'Admin E2E', newsSeen: true });
    const bia = await openPerson(browser, 'Bia');
    const caio = await openPerson(browser, 'Caio');
    await joinCall(caio.page);
    await openChat(caio.page);
    await expect(room(bia.page)).toContainText(caio.name);

    // Quem não é administrador geral não tem o botão.
    await members(caio.page).getByText(bia.name).hover();
    await expect(caio.page.getByRole('button', { name: /^Máscara da conta de / })).toHaveCount(0);

    const dialog = await openMaskDialog(admin.page, bia.name);
    await dialog.getByRole('button', { name: '3 dias' }).click();
    await dialog.getByRole('button', { name: 'Ligar máscara' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(admin.page.getByRole('button', { name: `Máscara da conta de ${bia.name} (ligada)` })).toBeVisible();

    // A página de Bia recarrega sozinha: só ela aparece online e a sala está vazia. Para os outros, continua online.
    await expect(members(bia.page).getByRole('heading', { name: 'Online — 1' })).toBeVisible({ timeout: 20_000 });
    await expect(onlineGroup(admin.page)).toContainText(bia.name);
    await expect(room(bia.page)).toHaveCount(0);

    const hidden = uniqueName('conversa que Bia não vê');
    await send(caio.page, hidden);
    await expect(messageRow(admin.page, hidden)).toBeVisible();
    const own = uniqueName('recado da Bia');
    await send(bia.page, own);
    await expect(messageRow(bia.page, own)).toBeVisible();
    await expect(messageRow(caio.page, own)).toBeVisible();
    await expect(messageRow(bia.page, hidden)).toHaveCount(0);

    // Bia entra na sala e fica sozinha; Caio nem fica sabendo.
    await joinCall(bia.page);
    await expect(room(bia.page)).toContainText(bia.name);
    await expect(room(bia.page)).not.toContainText(caio.name);
    await expect(room(caio.page)).not.toContainText(bia.name);

    const again = await openMaskDialog(admin.page, bia.name);
    await expect(again).toContainText('Ligada até');
    await again.getByRole('button', { name: 'Tirar a máscara' }).click();
    await expect(again).toHaveCount(0);

    // A página recarrega, volta para a chamada de verdade e mostra o que tinha acontecido.
    await expect(room(bia.page)).toContainText(caio.name, { timeout: 30_000 });
    await expect(room(caio.page)).toContainText(bia.name, { timeout: 30_000 });
    await openChat(bia.page);
    await expect(messageRow(bia.page, hidden)).toBeVisible();
    await Promise.all([admin, bia, caio].map((p) => p.context.close()));
  });
});
