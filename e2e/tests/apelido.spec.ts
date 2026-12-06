import { expect, test, type Page } from '@playwright/test';
import { messageRow, openPerson, send, signIn, uniqueName } from '../support/app';

const members = (page: Page) => page.getByRole('complementary', { name: 'Membros' });

async function openProfile(page: Page) {
  await page.getByRole('button', { name: 'Configurações', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Configurações' });
  await settings.getByRole('button', { name: 'Perfil', exact: true }).click();
  return settings;
}

test.describe('apelido', () => {
  test('o apelido aparece para todo mundo no lugar do usuário, que continua o mesmo para entrar', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bia = await openPerson(browser, 'Bia');
    const nickname = uniqueName('Aninha');
    const before = uniqueName('antes do apelido');
    await send(ana.page, before);
    await expect(messageRow(bia.page, before)).toContainText(ana.name);

    const settings = await openProfile(ana.page);
    await expect(settings.getByLabel('Como você aparece')).toHaveValue(ana.name);
    await expect(settings.getByRole('button', { name: 'Salvar apelido' })).toBeDisabled();
    await settings.getByLabel('Como você aparece').fill(`  ${nickname}  `);
    await settings.getByRole('button', { name: 'Salvar apelido' }).click();
    await expect(settings.getByRole('status')).toContainText('é assim que você aparece');

    // Para a Bia, sem recarregar: na lista de membros e nas mensagens que a Ana já tinha mandado.
    await expect(members(bia.page).getByRole('listitem').filter({ hasText: nickname })).toHaveCount(1);
    await expect(members(bia.page).getByRole('listitem').filter({ hasText: ana.name })).toHaveCount(0);
    await expect(messageRow(bia.page, before)).toContainText(nickname);
    await expect(messageRow(bia.page, before)).not.toContainText(ana.name);

    // Uma mensagem nova sai com o apelido, e a Ana mesma também se vê assim.
    await ana.page.keyboard.press('Escape');
    await expect(settings).toHaveCount(0);
    // (Mensagens seguidas da mesma pessoa vêm agrupadas, sem o nome: a Bia escreve no meio para a da Ana abrir um grupo.)
    await send(bia.page, uniqueName('resposta da Bia'));
    const after = uniqueName('depois do apelido');
    await send(ana.page, after);
    await expect(messageRow(bia.page, after)).toContainText(nickname);
    await expect(messageRow(ana.page, after)).toContainText(nickname);

    // Continua depois de recarregar, e quem entra de novo pelo usuário de sempre (nome e PIN) volta como o apelido.
    await bia.page.reload();
    await expect(members(bia.page).getByRole('listitem').filter({ hasText: nickname })).toHaveCount(1);
    const again = await browser.newContext({ locale: 'pt-BR' });
    const page = await again.newPage();
    await signIn(page, ana.name);
    await expect(messageRow(page, after)).toContainText(nickname);
    const reopened = await openProfile(page);
    await expect(reopened.getByLabel('Como você aparece')).toHaveValue(nickname);
    await expect(reopened.getByText(`Você continua entrando como "${ana.name}"`)).toBeVisible();
    await again.close();

    // Voltar ao usuário tira o apelido de todos os lugares.
    const own = await openProfile(ana.page);
    await own.getByRole('button', { name: `Voltar a ${ana.name}` }).click();
    await expect(own.getByLabel('Como você aparece')).toHaveValue(ana.name);
    await expect(own.getByRole('button', { name: /^Voltar a / })).toHaveCount(0);
    await expect(members(bia.page).getByRole('listitem').filter({ hasText: ana.name })).toHaveCount(1);
    await expect(messageRow(bia.page, before)).toContainText(ana.name);

    await ana.context.close();
    await bia.context.close();
  });

  test('não deixa ficar com o nome de outra pessoa', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bia = await openPerson(browser, 'Bia');
    const settings = await openProfile(ana.page);

    // Nem o usuário da Bia, nem do jeito que a Bia escreve com letras trocadas.
    for (const name of [bia.name, bia.name.toUpperCase()]) {
      await settings.getByLabel('Como você aparece').fill(name);
      await settings.getByRole('button', { name: 'Salvar apelido' }).click();
      await expect(settings.getByRole('alert')).toContainText('Esse nome é de outra pessoa');
    }
    // E nada mudou para a Bia.
    await expect(members(bia.page).getByRole('listitem').filter({ hasText: ana.name })).toHaveCount(1);

    // O que a Bia usa como apelido também é dela.
    const nickname = uniqueName('Bibi');
    const hers = await openProfile(bia.page);
    await hers.getByLabel('Como você aparece').fill(nickname);
    await hers.getByRole('button', { name: 'Salvar apelido' }).click();
    await expect(hers.getByRole('status')).toBeVisible();
    await settings.getByLabel('Como você aparece').fill(nickname);
    await settings.getByRole('button', { name: 'Salvar apelido' }).click();
    await expect(settings.getByRole('alert')).toContainText('Outra pessoa já usa esse nome');

    await ana.context.close();
    await bia.context.close();
  });
});
