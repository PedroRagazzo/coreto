import { describe, expect, it } from 'vitest';
import {
  addSample,
  busyMoments,
  describeSample,
  formatUsageReport,
  MAX_CALL_SAMPLES,
  MAX_IDLE_SAMPLES,
  measureUsage,
  summarizeUsage,
  type UsageSample,
  type UsageSnapshot,
} from '../../../shared/src/usage-log.js';

/** Uma leitura do app: 16 processadores, 32 GB. Os contadores são acumulados. */
const snapshot = (over: Partial<UsageSnapshot> = {}): UsageSnapshot => ({
  at: 100_000,
  window: 'background',
  processes: [
    { pid: 1, type: 'Browser', service: '', cpuSeconds: 10, memoryKb: 102_400 },
    { pid: 2, type: 'Tab', service: '', cpuSeconds: 40, memoryKb: 307_200 },
    { pid: 3, type: 'GPU', service: 'GPU', cpuSeconds: 5, memoryKb: 102_400 },
    { pid: 4, type: 'Utility', service: 'audio.mojom.AudioService', cpuSeconds: 2, memoryKb: 20_480 },
  ],
  machine: { cpu: 'Processador de Teste', cores: 16, busyMs: 1_000_000, totalMs: 4_000_000, memoryMb: 32_768, freeMemoryMb: 8_000 },
  ...over,
});

/** A leitura 10 s depois: a tela gastou 3,2 s de processador, o vídeo 0,8 s, e o computador ficou 50% ocupado. */
const later = (over: Partial<UsageSnapshot> = {}): UsageSnapshot => {
  const base = snapshot();
  return {
    ...base,
    at: 110_000,
    processes: base.processes.map((p) => ({ ...p, cpuSeconds: p.cpuSeconds + (p.pid === 2 ? 3.2 : p.pid === 3 ? 0.8 : 0) })),
    machine: { ...base.machine, busyMs: 1_080_000, totalMs: 4_160_000, freeMemoryMb: 6_000 },
    ...over,
  };
};

const sample = (over: Partial<UsageSample> = {}): UsageSample => ({
  at: 110_000,
  seconds: 10,
  window: 'background',
  call: { people: 5, streaming: false, watching: 0, cameras: 0 },
  cpu: 2.5,
  parts: { screen: 2, video: 0.5 },
  memory: 520,
  pc: 50,
  free: 6_000,
  ...over,
});

describe('measureUsage', () => {
  it('mede o processador como parte do processador inteiro, como o Gerenciador de Tarefas', () => {
    const result = measureUsage(snapshot(), later(), null);
    // 4 s de processador em 10 s são 40% de um núcleo; dividido por 16 núcleos, 2,5%.
    expect(result).toMatchObject({ cpu: 2.5, parts: { screen: 2, video: 0.5 }, seconds: 10, at: 110_000 });
  });

  it('soma a memória dos processos e mede o computador inteiro', () => {
    expect(measureUsage(snapshot(), later(), null)).toMatchObject({ memory: 520, pc: 50, free: 6_000, window: 'background' });
  });

  it('guarda a situação da chamada', () => {
    const call = { people: 3, streaming: true, watching: 1, cameras: 0 };
    expect(measureUsage(snapshot(), later(), call)?.call).toEqual(call);
  });

  it('um processo que acabou de nascer não conta naquele intervalo', () => {
    const next = later();
    next.processes.push({ pid: 9, type: 'Utility', service: 'network.mojom.NetworkService', cpuSeconds: 100, memoryKb: 0 });
    expect(measureUsage(snapshot(), next, null)?.cpu).toBe(2.5);
  });

  it('um contador que voltou (número de processo reaproveitado) não vira consumo negativo', () => {
    const next = later();
    next.processes[0] = { ...next.processes[0], cpuSeconds: 0 };
    expect(measureUsage(snapshot(), next, null)?.cpu).toBe(2.5);
  });

  it('descarta o intervalo curto demais e o que passou por uma suspensão do computador', () => {
    expect(measureUsage(snapshot(), later({ at: 100_500 }), null)).toBeNull();
    expect(measureUsage(snapshot(), later({ at: 100_000 + 5 * 60_000 }), null)).toBeNull();
    expect(measureUsage(snapshot(), later({ at: 90_000 }), null)).toBeNull();
  });
});

describe('addSample', () => {
  it('guarda a amostra nova no fim', () => {
    expect(addSample([sample({ at: 1 })], sample({ at: 2 })).map((s) => s.at)).toEqual([1, 2]);
  });

  it('o tempo parado fora de chamada não empurra para fora o que foi medido na chamada', () => {
    let list: UsageSample[] = [sample({ at: 1 })];
    for (let i = 0; i < MAX_IDLE_SAMPLES + 50; i += 1) list = addSample(list, sample({ at: 10 + i, call: null }));
    expect(list[0].at).toBe(1);
    expect(list).toHaveLength(MAX_IDLE_SAMPLES + 1);
    expect(list.at(-1)?.at).toBe(10 + MAX_IDLE_SAMPLES + 49);
  });

  it('na chamada também guarda só as últimas', () => {
    let list: UsageSample[] = [];
    for (let i = 0; i < MAX_CALL_SAMPLES + 5; i += 1) list = addSample(list, sample({ at: i }));
    expect(list).toHaveLength(MAX_CALL_SAMPLES);
    expect(list[0].at).toBe(5);
  });
});

describe('summarizeUsage', () => {
  it('junta por situação (chamada e janela), com média e máximo', () => {
    const rows = summarizeUsage([
      sample({ cpu: 2, pc: 40, memory: 500 }),
      sample({ cpu: 4, pc: 60, memory: 700, call: { people: 3, streaming: false, watching: 0, cameras: 0 } }),
      sample({ cpu: 1, call: null, window: 'tray' }),
    ]);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ inCall: true, window: 'background', seconds: 20, cpuAvg: 3, cpuMax: 4, memoryAvg: 600, pcAvg: 50, peopleMax: 5 });
    expect(rows[1]).toMatchObject({ inCall: false, window: 'tray', seconds: 10 });
  });

  it('transmitir ou assistir tela é uma situação à parte', () => {
    const rows = summarizeUsage([
      sample(),
      sample({ call: { people: 5, streaming: true, watching: 0, cameras: 0 } }),
      sample({ call: { people: 5, streaming: false, watching: 2, cameras: 0 } }),
    ]);
    expect(rows.map((r) => [r.streaming, r.watching])).toEqual([
      [false, false],
      [true, false],
      [false, true],
    ]);
  });
});

describe('busyMoments', () => {
  it('traz os momentos em que o computador estava no limite, do mais cheio para o menos', () => {
    const moments = busyMoments([sample({ at: 1, pc: 50 }), sample({ at: 2, pc: 91 }), sample({ at: 3, pc: 99 })], 5);
    expect(moments.map((m) => m.at)).toEqual([3, 2]);
  });

  it('limita a quantidade', () => {
    expect(busyMoments([sample({ pc: 95 }), sample({ pc: 96 }), sample({ pc: 97 })], 2)).toHaveLength(2);
  });
});

describe('describeSample', () => {
  it('diz numa linha o que o Coreto e o computador usavam', () => {
    const line = describeSample(sample({ cpu: 2.5, pc: 93, call: { people: 5, streaming: false, watching: 1, cameras: 0 } }));
    expect(line).toContain('computador 93%');
    expect(line).toContain('Coreto 2,5%');
    expect(line).toContain('520 MB');
    expect(line).toContain('5 na chamada');
    expect(line).toContain('assistindo tela');
    expect(line).toContain('em segundo plano');
  });
});

describe('formatUsageReport', () => {
  const machine = { cpu: 'Processador de Teste', cores: 16, memoryMb: 32_768 };

  it('leva a máquina, o resumo, as partes do Coreto e os momentos de computador no limite', () => {
    const text = formatUsageReport([sample(), sample({ at: 120_000, pc: 97 })], machine, '0.8.0', () => '22:14:05');
    expect(text).toMatch(/^Consumo do Coreto \(app 0\.8\.0\)/);
    expect(text).toContain('Processador de Teste');
    expect(text).toContain('16 núcleos');
    expect(text).toContain('32 GB');
    expect(text).toContain('Em chamada, em segundo plano');
    expect(text).toContain('tela 2%');
    expect(text).toContain('Computador no limite');
    expect(text).toContain('22:14:05');
    // Diz o que não mede, para ninguém concluir demais.
    expect(text).toContain('placa de vídeo');
  });

  it('o período começa no início do primeiro intervalo, não no fim dele', () => {
    const text = formatUsageReport([sample({ at: 110_000 }), sample({ at: 120_000 })], machine, '0.8.0', String);
    expect(text).toContain('Medido: 20 s, de 100000 a 120000');
  });

  it('sem momentos no limite, diz que não houve', () => {
    expect(formatUsageReport([sample()], machine, '0.8.0', () => 'x')).toContain('Nenhum');
  });
});
