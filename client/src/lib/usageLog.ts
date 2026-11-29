import { addSample, measureUsage, SAMPLE_MS, type MachineInfo, type UsageCall, type UsageSample, type UsageSnapshot } from '@shared/usage-log';
import { desktop } from './desktop';

// O consumo medido pelo app de desktop, guardado aqui mesmo (sobrevive a fechar e abrir o app).
const KEY = 'coreto:usage';
/** Avisa a tela de Diagnóstico, se estiver aberta, de que há medição nova. */
export const USAGE_EVENT = 'coreto:usage';

export interface UsageLog {
  /** `null` enquanto não há medição. */
  machine: MachineInfo | null;
  samples: UsageSample[];
}

export function readUsageLog(): UsageLog {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) ?? 'null') as UsageLog | null;
    return parsed && Array.isArray(parsed.samples) ? parsed : { machine: null, samples: [] };
  } catch {
    return { machine: null, samples: [] };
  }
}

function write(log: UsageLog): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(log));
  } catch {
    // armazenamento cheio ou bloqueado: o registro é só uma ajuda
  }
}

export function clearUsageLog(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // idem
  }
}

/**
 * No app de desktop, anota o consumo a cada `SAMPLE_MS`. Devolve a função que para. No navegador, e no app antigo, não faz
 * nada.
 */
export function startUsageRecording(getCall: () => UsageCall | null): () => void {
  if (!desktop?.getUsage) return () => {};
  let previous: UsageSnapshot | null = null;
  let stopped = false;

  const measure = async () => {
    try {
      const current = await desktop?.getUsage?.();
      if (stopped || !current) return;
      const sample = previous && measureUsage(previous, current, getCall());
      previous = current;
      if (!sample) return;
      const { cpu, cores, memoryMb } = current.machine;
      write({ machine: { cpu, cores, memoryMb }, samples: addSample(readUsageLog().samples, sample) });
      window.dispatchEvent(new Event(USAGE_EVENT));
    } catch {
      // medir nunca pode atrapalhar o app
    }
  };

  void measure();
  const timer = setInterval(() => void measure(), SAMPLE_MS);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
