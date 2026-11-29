// @ts-check
// A leitura que o app entrega ao medidor de consumo do Diagnóstico: contadores crus dos processos do Coreto e do
// computador. A conta (a diferença entre duas leituras) é do site (shared/src/usage-log.ts), que muda sem pedir versão
// nova do app. Este arquivo não importa o Electron, para poder ser testado com `node --test`.

const BYTES_PER_MB = 1024 * 1024;

/**
 * Como a janela está. Minimizada vem primeiro: o Windows pode informá-la como visível ou não.
 * @param {{ visible: boolean; minimized: boolean; focused: boolean }} win
 * @returns {'focus' | 'background' | 'minimized' | 'tray'}
 */
export function usageWindow({ visible, minimized, focused }) {
  if (minimized) return 'minimized';
  if (!visible) return 'tray';
  return focused ? 'focus' : 'background';
}

/**
 * @param {{
 *   now: number;
 *   window: ReturnType<typeof usageWindow>;
 *   metrics: {
 *     pid: number; type: string; serviceName?: string; name?: string;
 *     cpu: { cumulativeCPUUsage?: number }; memory: { workingSetSize: number; privateBytes?: number };
 *   }[];
 *   cpus: { model: string; times: { user: number; nice: number; sys: number; idle: number } }[];
 *   totalMemory: number;
 *   freeMemory: number;
 * }} input `metrics` é o `app.getAppMetrics()`; `cpus`, o `os.cpus()`; as memórias do computador, em bytes
 */
export function usageSnapshot({ now, window, metrics, cpus, totalMemory, freeMemory }) {
  const processes = [];
  for (const m of metrics) {
    const cpuSeconds = m.cpu.cumulativeCPUUsage;
    if (typeof cpuSeconds !== 'number') continue;
    processes.push({
      pid: m.pid,
      type: m.type,
      service: m.serviceName ?? m.name ?? '',
      cpuSeconds,
      // Em KB. "privateBytes" (só no Windows) não conta de novo a memória que os processos dividem.
      memoryKb: m.memory.privateBytes ?? m.memory.workingSetSize,
    });
  }
  let busyMs = 0;
  let totalMs = 0;
  for (const { times } of cpus) {
    // No Windows o tempo de interrupção (`irq`) já está dentro de `sys`.
    const busy = times.user + times.nice + times.sys;
    busyMs += busy;
    totalMs += busy + times.idle;
  }
  return {
    at: now,
    window,
    processes,
    machine: {
      cpu: cpus[0]?.model.trim() || 'desconhecido',
      cores: cpus.length || 1,
      busyMs,
      totalMs,
      memoryMb: Math.round(totalMemory / BYTES_PER_MB),
      freeMemoryMb: Math.round(freeMemory / BYTES_PER_MB),
    },
  };
}
