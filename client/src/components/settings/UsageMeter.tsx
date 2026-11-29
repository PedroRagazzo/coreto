import { busyMoments, BUSY_PC, describeSample, describeSituation, describeSummary, formatUsageReport, summarizeUsage } from '@shared/usage-log';
import { Check, Copy } from 'lucide-react';
import { useEffect, useState } from 'react';
import { desktop } from '../../lib/desktop';
import { clearUsageLog, readUsageLog, USAGE_EVENT } from '../../lib/usageLog';
import { SettingsGroup } from './SettingsModal';

const when = (at: number) => new Date(at).toLocaleString('pt-BR');

/** Quanto o Coreto e o computador andaram usando, para mandar a quem ajuda quando um jogo trava. Só no app de desktop. */
export function UsageMeter() {
  const [log, setLog] = useState(readUsageLog);
  const [copied, setCopied] = useState<'yes' | 'no' | null>(null);

  useEffect(() => {
    const refresh = () => setLog(readUsageLog());
    window.addEventListener(USAGE_EVENT, refresh);
    return () => window.removeEventListener(USAGE_EVENT, refresh);
  }, []);

  if (!desktop) return null;
  if (!desktop.getUsage) {
    return (
      <SettingsGroup title="Consumo do computador" hint="Atualize o app para medir quanto o Coreto usa do computador (Configurações, App de desktop).">
        {null}
      </SettingsGroup>
    );
  }

  const { machine, samples } = log;
  const report = machine && samples.length > 0 ? formatUsageReport(samples, machine, desktop.version, when) : null;
  const busy = busyMoments(samples);

  const copy = async () => {
    if (!report) return;
    try {
      await navigator.clipboard.writeText(report);
      setCopied('yes');
    } catch {
      setCopied('no');
    }
  };

  return (
    <SettingsGroup
      title="Consumo do computador"
      hint="A cada 10 segundos o app anota quanto o Coreto e o computador estão usando, só neste computador. Se um jogo travar, volte aqui, copie e mande para quem está ajudando. Não mede a placa de vídeo."
    >
      {!report ? (
        <p className="text-sm text-muted">Ainda não há medições. A primeira aparece em alguns segundos.</p>
      ) : (
        <>
          <ul aria-label="Consumo do Coreto" className="space-y-2">
            {summarizeUsage(samples).map((row) => (
              <li key={describeSituation(row)} className="rounded-md border border-line bg-rail p-3 text-sm">
                <p className="font-medium">{describeSituation(row)}</p>
                <p className="text-muted">{describeSummary(row)}</p>
              </li>
            ))}
          </ul>
          <p className="mt-3 text-sm text-muted">
            {busy.length === 0
              ? `O processador do computador não chegou a ${BUSY_PC}% em nenhum momento medido.`
              : `Momento mais pesado: ${when(busy[0].at)} · ${describeSample(busy[0])}`}
          </p>
          <div className="mt-3 flex gap-2">
            <button type="button" onClick={() => void copy()} className="flex items-center gap-2 rounded-md bg-elevated px-4 py-2 text-sm font-semibold hover:bg-hover">
              {copied === 'yes' ? <Check size={16} /> : <Copy size={16} />}
              {copied === 'yes' ? 'Copiado!' : 'Copiar consumo'}
            </button>
            <button
              type="button"
              onClick={() => {
                clearUsageLog();
                setLog(readUsageLog());
                setCopied(null);
              }}
              className="rounded-md px-4 py-2 text-sm text-muted hover:text-fg"
            >
              Limpar medições
            </button>
          </div>
          {copied === 'no' && <p className="mt-2 text-sm text-dnd">O app não deixou copiar. Selecione o texto abaixo e copie com Ctrl+C.</p>}
          <details className="mt-3" open={copied === 'no'}>
            <summary className="cursor-pointer text-sm text-muted">Ver o texto que será copiado</summary>
            <pre className="mt-2 max-h-80 overflow-auto rounded-md bg-rail p-3 text-xs whitespace-pre-wrap text-muted select-text">{report}</pre>
          </details>
        </>
      )}
    </SettingsGroup>
  );
}
