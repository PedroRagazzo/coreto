import { expect, test, type Page } from '@playwright/test';
import { messageRow, openPerson, send, uniqueName } from '../support/app';
import { png } from '../support/files';

const members = (page: Page) => page.getByRole('complementary', { name: 'Membros' });

async function openProfile(page: Page) {
  await page.getByRole('button', { name: 'Configurações', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Configurações' });
  await settings.getByRole('button', { name: 'Perfil', exact: true }).click();
  return settings;
}

test.describe('foto de perfil', () => {
  test('a foto escolhida aparece para os outros, recortada em quadrado, e some ao remover', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bia = await openPerson(browser, 'Bia');
    const text = uniqueName('oi com foto');
    await send(ana.page, text);
    await expect(messageRow(bia.page, text)).toBeVisible();
    // A linha da Ana na lista de membros e a foto dentro dela.
    const listed = members(bia.page).getByRole('listitem').filter({ hasText: ana.name }).locator('img');
    const inMessage = messageRow(bia.page, text).locator('img[src*="/avatars/"]');
    await expect(listed).toHaveCount(0);

    const settings = await openProfile(ana.page);
    const choose = settings.getByLabel('Arquivo da foto de perfil');
    await choose.setInputFiles({ name: 'grande.png', mimeType: 'image/png', buffer: png(900, 500) });
    await expect(settings.getByRole('button', { name: 'Remover foto' })).toBeVisible();

    // Para a Bia, sem recarregar: na lista de membros e na mensagem, já pequena e quadrada.
    await expect(listed).toHaveCount(1);
    await expect(inMessage).toHaveCount(1);
    await expect
      .poll(() => listed.evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight]))
      .toEqual([256, 256]);

    // Continua depois de recarregar a página.
    await bia.page.reload();
    await expect(listed).toHaveCount(1);

    // Um arquivo que não é imagem não troca nada.
    await choose.setInputFiles({ name: 'nao-e-foto.png', mimeType: 'image/png', buffer: Buffer.from('só texto') });
    await expect(settings.getByRole('alert')).toContainText('Não deu para abrir essa imagem');
    await expect(listed).toHaveCount(1);

    await settings.getByRole('button', { name: 'Remover foto' }).click();
    await expect(settings.getByRole('button', { name: 'Remover foto' })).toHaveCount(0);
    await expect(listed).toHaveCount(0);
    await expect(inMessage).toHaveCount(0);

    await ana.context.close();
    await bia.context.close();
  });
});

test('o recado aparece embaixo do nome para os outros, fica depois de recarregar e some ao ser tirado', async ({ browser }) => {
  const ana = await openPerson(browser, 'Ana');
  const bia = await openPerson(browser, 'Bia');
  const { page } = ana;
  const row = (viewer: typeof ana) => viewer.page.getByRole('complementary', { name: 'Membros' }).getByRole('listitem').filter({ hasText: ana.name });
  await expect(row(bia)).toHaveCount(1);

  await page.getByRole('button', { name: 'Configurações', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Configurações' });
  await settings.getByRole('button', { name: 'Perfil', exact: true }).click();
  await settings.getByRole('textbox', { name: 'Recado' }).fill('  volto   às 20h ');
  await settings.getByRole('button', { name: 'Salvar recado' }).click();
  await expect(row(bia)).toContainText('volto às 20h');

  await bia.page.reload();
  await expect(row(bia)).toContainText('volto às 20h');

  await settings.getByRole('button', { name: 'Tirar recado' }).click();
  await expect(row(bia)).not.toContainText('volto às 20h');
  await expect(settings.getByRole('textbox', { name: 'Recado' })).toHaveValue('');
  await Promise.all([ana, bia].map((p) => p.context.close()));
});
