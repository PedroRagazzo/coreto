import { useSettings } from '../../state/settings';
import { SettingsGroup, Toggle } from './SettingsModal';

export function PerformanceSettings() {
  const { settings, update } = useSettings();
  return (
    <SettingsGroup title="Computador mais fraco">
      <Toggle
        label="Modo leve"
        description="Para o Coreto pesar menos enquanto você joga. Vale na hora, inclusive no meio de uma chamada, e só neste aparelho."
        checked={settings.lightMode}
        onChange={(lightMode) => update((s) => ({ ...s, lightMode }))}
      />
      <p className="mt-3 text-sm text-muted">Com ele ligado:</p>
      <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-faint">
        <li>o cancelamento de ruído com IA dá lugar ao filtro simples do navegador, então os outros podem ouvir mais do seu teclado;</li>
        <li>as transmissões que você assiste vêm em imagem menor, quando quem transmite oferece;</li>
        <li>a sua transmissão já começa em 720p a 30 quadros (dá para mudar) e sem a prévia para você.</li>
      </ul>
      <p className="mt-3 text-sm text-faint">Desligando, tudo volta ao que você tinha escolhido.</p>
    </SettingsGroup>
  );
}
