import assert from 'node:assert/strict';
import { test } from 'node:test';
import { usageSnapshot, usageWindow } from '../src/usage.js';

test('diz como a janela está', () => {
  assert.equal(usageWindow({ visible: true, minimized: false, focused: true }), 'focus');
  assert.equal(usageWindow({ visible: true, minimized: false, focused: false }), 'background');
  assert.equal(usageWindow({ visible: false, minimized: false, focused: false }), 'tray');
  // O Windows pode informar a janela minimizada como visível ou não; vale "minimizado" nos dois casos.
  assert.equal(usageWindow({ visible: true, minimized: true, focused: false }), 'minimized');
  assert.equal(usageWindow({ visible: false, minimized: true, focused: false }), 'minimized');
});

const times = (user, sys, idle) => ({ user, nice: 0, sys, idle, irq: 7 });

test('junta os processos do Coreto e os contadores do computador', () => {
  const snapshot = usageSnapshot({
    now: 1_000,
    window: 'tray',
    metrics: [
      { pid: 1, type: 'Browser', cpu: { cumulativeCPUUsage: 12.5 }, memory: { workingSetSize: 200_000, privateBytes: 90_000 } },
      { pid: 2, type: 'Utility', serviceName: 'audio.mojom.AudioService', name: 'Audio Service', cpu: { cumulativeCPUUsage: 1 }, memory: { workingSetSize: 30_000 } },
    ],
    cpus: [
      { model: '  Processador de Teste  ', times: times(100, 50, 850) },
      { model: '  Processador de Teste  ', times: times(300, 100, 600) },
    ],
    totalMemory: 16 * 1024 ** 3,
    freeMemory: 4 * 1024 ** 3,
  });
  assert.deepEqual(snapshot, {
    at: 1_000,
    window: 'tray',
    processes: [
      // A memória só do processo, quando o sistema informa; senão, a que ele ocupa.
      { pid: 1, type: 'Browser', service: '', cpuSeconds: 12.5, memoryKb: 90_000 },
      { pid: 2, type: 'Utility', service: 'audio.mojom.AudioService', cpuSeconds: 1, memoryKb: 30_000 },
    ],
    // No Windows o tempo de interrupção já está dentro de `sys`: somá-lo contaria duas vezes.
    machine: { cpu: 'Processador de Teste', cores: 2, busyMs: 550, totalMs: 2_000, memoryMb: 16_384, freeMemoryMb: 4_096 },
  });
});

test('processo sem o contador acumulado fica de fora; sem informação do processador, não quebra', () => {
  const snapshot = usageSnapshot({
    now: 1,
    window: 'focus',
    metrics: [{ pid: 3, type: 'GPU', cpu: {}, memory: { workingSetSize: 10 } }],
    cpus: [],
    totalMemory: 0,
    freeMemory: 0,
  });
  assert.deepEqual(snapshot.processes, []);
  assert.equal(snapshot.machine.cores, 1);
  assert.equal(snapshot.machine.cpu, 'desconhecido');
});
