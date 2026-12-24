import { expect, test } from '@playwright/test';
import { openPerson, uniqueName } from '../support/app';

test.describe('canais', () => {
  test('quem gerencia liga "guardar os arquivos para sempre" num canal e o aviso do anexo muda', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const { page } = ana;

    // A pessoa é dona do espaço que cria, então pode editar os canais dele.
    await page.getByRole('button', { name: 'Criar um espaço' }).click();
    await page.getByLabel('Nome do espaço').fill(uniqueName('Museu'));
    await page.getByRole('button', { name: 'Criar espaço' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Museu');

    // Num canal comum, o anexo avisa que some depois de 20 dias.
    await page.getByRole('button', { name: 'geral', exact: true }).first().click();
    await expect(page.getByTitle(/Anexar arquivo \(fica 20 dias no servidor\)/)).toBeVisible();

    await page.getByRole('button', { name: 'Editar #geral' }).click();
    const dialog = page.getByRole('dialog', { name: 'Editar canal' });
    const keep = dialog.getByRole('checkbox', { name: /Guardar os arquivos e fotos para sempre/ });
    await expect(keep).not.toBeChecked();
    await keep.check();
    await dialog.getByRole('button', { name: 'Salvar' }).click();
    await expect(dialog).toBeHidden();

    // Agora o canal guarda tudo, e o aviso do anexo diz isso.
    await expect(page.getByTitle(/Anexar arquivo \(este canal guarda os arquivos para sempre\)/)).toBeVisible();

    // A escolha ficou: ao reabrir, a opção está ligada; desligar volta ao prazo normal.
    await page.getByRole('button', { name: 'Editar #geral' }).click();
    const again = page.getByRole('dialog', { name: 'Editar canal' });
    const keepAgain = again.getByRole('checkbox', { name: /Guardar os arquivos e fotos para sempre/ });
    await expect(keepAgain).toBeChecked();
    await keepAgain.uncheck();
    await expect(again).toContainText('Ao desligar, os anexos com mais de 20 dias');
    await again.getByRole('button', { name: 'Salvar' }).click();
    await expect(page.getByTitle(/Anexar arquivo \(fica 20 dias no servidor\)/)).toBeVisible();
    await ana.context.close();
  });

  test('canal silenciado não avisa nem fica como não lido, mas mostra as menções; reativado, volta ao normal', async ({ browser }) => {
    const ana = await openPerson(browser, 'Ana');
    const bia = await openPerson(browser, 'Bia');
    const { page } = ana;
    const spaceName = uniqueName('Silêncio');

    // Um espaço só deste teste, com dois canais: as mensagens dos outros testes não entram na conta.
    await page.getByRole('button', { name: 'Criar um espaço' }).click();
    await page.getByLabel('Nome do espaço').fill(spaceName);
    await page.getByRole('button', { name: 'Criar espaço' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toContainText(spaceName);
    await page.getByRole('button', { name: 'Criar canal', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('textbox').first().fill('barulho');
    await dialog.getByRole('button', { name: 'Criar canal' }).click();
    const nav = page.getByRole('navigation', { name: 'Canais' });
    await nav.getByRole('button', { name: /^barulho/ }).first().click();

    await page.getByRole('button', { name: 'Silenciar canal' }).click();
    await expect(page.getByRole('button', { name: 'Reativar avisos do canal' })).toBeVisible();
    // A escolha fica guardada no aparelho.
    await page.reload();
    await page.getByRole('navigation', { name: 'Espaços' }).getByRole('button', { name: spaceName }).click();
    await nav.getByRole('button', { name: /^geral/ }).first().click();
    await expect(nav.getByRole('button', { name: 'barulho (silenciado)' })).toBeVisible();

    // Daqui em diante, o Coreto da Ana está fora de vista, e cada notificação fica anotada.
    await page.evaluate(() => {
      const shown: string[] = [];
      (window as unknown as { __toasts: string[] }).__toasts = shown;
      const Fake = function (_title: string, options: { body: string }) {
        shown.push(options.body);
      } as unknown as typeof Notification;
      Object.defineProperty(Fake, 'permission', { value: 'granted' });
      window.Notification = Fake;
      document.hasFocus = () => false;
      window.dispatchEvent(new Event('blur'));
    });
    const toasts = () => page.evaluate(() => (window as unknown as { __toasts: string[] }).__toasts);

    await bia.page.getByRole('navigation', { name: 'Espaços' }).getByRole('button', { name: spaceName }).click();
    await bia.page.getByRole('navigation', { name: 'Canais' }).getByRole('button', { name: /^barulho/ }).first().click();
    const box = bia.page.getByRole('textbox', { name: 'Mensagem para #barulho' });
    const mention = async (text: string) => {
      await box.fill(`@${ana.name} ${text}`);
      await box.press('Enter');
    };

    await box.fill('mensagem comum');
    await box.press('Enter');
    await mention('primeira');
    // A menção chegou (então a comum, de antes, também), sem notificação nem contagem de não lidas.
    await expect(nav.getByRole('button', { name: 'barulho (silenciado, 1 menção)' })).toBeVisible();
    await expect(page).toHaveTitle('Coreto');
    expect(await toasts()).toEqual([]);

    // Reativado (o canal aberto conta as menções como vistas), volta a avisar.
    await nav.getByRole('button', { name: /^barulho/ }).first().click();
    await page.getByRole('button', { name: 'Reativar avisos do canal' }).click();
    await nav.getByRole('button', { name: /^geral/ }).first().click();
    await mention('segunda');
    await expect.poll(toasts).toHaveLength(1);
    expect((await toasts())[0]).toContain('segunda');
    await expect(nav.getByRole('button', { name: /^barulho \(1 menção, \d+ mensagens não lidas\)$/ })).toBeVisible();
    await expect(page).toHaveTitle(/^\(\d+\) Coreto$/);
    await Promise.all([ana, bia].map((p) => p.context.close()));
  });
});
