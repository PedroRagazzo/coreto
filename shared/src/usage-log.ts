// O medidor de consumo do app de desktop: quanto o Coreto e o computador inteiro estavam usando, a cada 10 segundos.
//
// "O jogo travou com o Coreto aberto" não se resolve de longe sem número: cada computador é um. O app de desktop informa
// contadores acumulados (processador e memória de cada processo dele, e do computador); aqui eles viram amostras, que a
// tela de Diagnóstico mostra e deixa copiar. A placa de vídeo não entra: o app não tem como medir o uso dela.

/** Como a janela do Coreto estava: na frente, aberta sem foco (atrás do jogo ou em outro monitor), minimizada ou na bandeja. */
export type UsageWindow = 'focus' | 'background' | 'minimized' | 'tray';

/** As partes do Coreto, que são processos separados no Windows. */
export type UsagePart = 'app' | 'screen' | 'video' | 'audio' | 'network' | 'other';

export interface UsageProcess {
  pid: number;
  /** O tipo que o Electron informa ("Browser", "Tab", "GPU", "Utility"). */
  type: string;
  /** O nome do serviço, nos processos auxiliares ("audio.mojom.AudioService"). */
  service: string;
  /** Segundos de processador desde que o processo nasceu. */
  cpuSeconds: number;
  memoryKb: number;
}

export interface UsageMachine {
  /** O modelo do processador. */
  cpu: string;
  cores: number;
  /** Tempo ocupado e tempo total, somados entre os núcleos, desde que o computador ligou. */
  busyMs: number;
  totalMs: number;
  memoryMb: number;
  freeMemoryMb: number;
}

/** Uma leitura crua do app de desktop. O consumo sai da diferença entre duas. */
export interface UsageSnapshot {
  at: number;
  window: UsageWindow;
  processes: UsageProcess[];
  machine: UsageMachine;
}

export interface UsageCall {
  /** Quantas pessoas estavam na sua sala de voz, contando você. */
  people: number;
  /** Você transmitia a tela. */
  streaming: boolean;
  /** Quantas telas de outras pessoas você assistia. */
  watching: number;
  /** Quantas câmeras estavam ligadas, contando a sua. */
  cameras: number;
}

export interface UsageSample {
  /** Fim do intervalo medido. */
  at: number;
  seconds: number;
  window: UsageWindow;
  /** `null` fora de chamada. */
  call: UsageCall | null;
  /** Processador usado pelo Coreto, em % do processador inteiro (como no Gerenciador de Tarefas). */
  cpu: number;
  parts: Partial<Record<UsagePart, number>>;
  /** Memória do Coreto, em MB. */
  memory: number;
  /** Processador ocupado no computador inteiro, em %. */
  pc: number;
  /** Memória livre no computador, em MB. */
  free: number;
}

export type MachineInfo = Pick<UsageMachine, 'cpu' | 'cores' | 'memoryMb'>;

export interface UsageSummary {
  inCall: boolean;
  window: UsageWindow;
  streaming: boolean;
  watching: boolean;
  seconds: number;
  cpuAvg: number;
  cpuMax: number;
  memoryAvg: number;
  pcAvg: number;
  peopleMax: number;
  parts: Partial<Record<UsagePart, number>>;
}

export const SAMPLE_MS = 10_000;
/** Quantas amostras ficam guardadas na chamada (2 horas) e fora dela (meia hora). */
export const MAX_CALL_SAMPLES = 720;
export const MAX_IDLE_SAMPLES = 180;
/** A partir de quanto o processador do computador conta como no limite. */
export const BUSY_PC = 85;
/** Intervalos mais curtos não dão número confiável; mais longos passaram por uma suspensão do computador. */
const MIN_GAP_MS = 1_000;
const MAX_GAP_MS = 60_000;

const PART_NAMES: Record<UsagePart, string> = {
  app: 'programa',
  screen: 'tela',
  video: 'vídeo',
  audio: 'som',
  network: 'rede',
  other: 'outros',
};

export const WINDOW_NAMES: Record<UsageWindow, string> = {
  focus: 'na frente',
  background: 'em segundo plano',
  minimized: 'minimizado',
  tray: 'na bandeja',
};

const round1 = (value: number) => Math.round(value * 10) / 10;

function partOf({ type, service }: UsageProcess): UsagePart {
  if (type === 'Browser') return 'app';
  if (type === 'Tab') return 'screen';
  if (type === 'GPU') return 'video';
  if (/audio/i.test(service)) return 'audio';
  if (/network/i.test(service)) return 'network';
  return 'other';
}

/** O consumo entre duas leituras, ou `null` se o intervalo não serve. */
export function measureUsage(previous: UsageSnapshot, current: UsageSnapshot, call: UsageCall | null): UsageSample | null {
  const elapsed = current.at - previous.at;
  const total = current.machine.totalMs - previous.machine.totalMs;
  if (elapsed < MIN_GAP_MS || elapsed > MAX_GAP_MS || total <= 0) return null;

  const before = new Map(previous.processes.map((p) => [p.pid, p.cpuSeconds]));
  const cores = Math.max(1, current.machine.cores);
  const raw: Partial<Record<UsagePart, number>> = {};
  let cpu = 0;
  let memoryKb = 0;
  for (const process of current.processes) {
    memoryKb += process.memoryKb;
    const start = before.get(process.pid);
    if (start === undefined) continue;
    const percent = (Math.max(0, process.cpuSeconds - start) / (elapsed / 1000) / cores) * 100;
    const part = partOf(process);
    raw[part] = (raw[part] ?? 0) + percent;
    cpu += percent;
  }
  const parts: Partial<Record<UsagePart, number>> = {};
  for (const [part, value] of Object.entries(raw) as [UsagePart, number][]) {
    if (round1(value) > 0) parts[part] = round1(value);
  }

  const busy = current.machine.busyMs - previous.machine.busyMs;
  return {
    at: current.at,
    seconds: Math.round(elapsed / 1000),
    window: current.window,
    call,
    cpu: round1(cpu),
    parts,
    memory: Math.round(memoryKb / 1024),
    pc: Math.round(Math.min(100, Math.max(0, (busy / total) * 100))),
    free: Math.round(current.machine.freeMemoryMb),
  };
}

/**
 * Põe a amostra no fim. Chamada e fora de chamada têm limites separados: horas com o Coreto parado na bandeja não apagam o
 * que foi medido durante o jogo.
 */
export function addSample(list: UsageSample[], sample: UsageSample): UsageSample[] {
  const next = [...list, sample];
  const inCall = sample.call !== null;
  const same = (s: UsageSample) => (s.call !== null) === inCall;
  let extra = next.filter(same).length - (inCall ? MAX_CALL_SAMPLES : MAX_IDLE_SAMPLES);
  if (extra <= 0) return next;
  return next.filter((s) => {
    if (extra <= 0 || !same(s)) return true;
    extra -= 1;
    return false;
  });
}

/** Médias por situação (em chamada ou não, como estava a janela, transmitindo ou assistindo). As de chamada vêm primeiro. */
export function summarizeUsage(samples: UsageSample[]): UsageSummary[] {
  const groups = new Map<string, UsageSample[]>();
  for (const s of samples) {
    const key = [s.call !== null, s.window, s.call?.streaming === true, (s.call?.watching ?? 0) > 0].join('|');
    const group = groups.get(key);
    if (group) group.push(s);
    else groups.set(key, [s]);
  }
  return [...groups.values()]
    .map((group) => {
      const [first] = group;
      const seconds = group.reduce((sum, s) => sum + s.seconds, 0);
      const average = (value: (s: UsageSample) => number) => group.reduce((sum, s) => sum + value(s) * s.seconds, 0) / Math.max(1, seconds);
      const parts: Partial<Record<UsagePart, number>> = {};
      for (const part of Object.keys(PART_NAMES) as UsagePart[]) {
        const value = round1(average((s) => s.parts[part] ?? 0));
        if (value > 0) parts[part] = value;
      }
      return {
        inCall: first.call !== null,
        window: first.window,
        streaming: first.call?.streaming === true,
        watching: (first.call?.watching ?? 0) > 0,
        seconds,
        cpuAvg: round1(average((s) => s.cpu)),
        cpuMax: Math.max(...group.map((s) => s.cpu)),
        memoryAvg: Math.round(average((s) => s.memory)),
        pcAvg: Math.round(average((s) => s.pc)),
        peopleMax: Math.max(...group.map((s) => s.call?.people ?? 0)),
        parts,
      };
    })
    .sort((a, b) => Number(b.inCall) - Number(a.inCall) || b.seconds - a.seconds);
}

/** Os momentos em que o processador do computador estava no limite, do mais cheio para o menos. */
export function busyMoments(samples: UsageSample[], limit = 8): UsageSample[] {
  return samples
    .filter((s) => s.pc >= BUSY_PC)
    .sort((a, b) => b.pc - a.pc || b.at - a.at)
    .slice(0, limit);
}

const number = (value: number) => value.toLocaleString('pt-BR', { maximumFractionDigits: 1 });
const gigabytes = (mb: number) => `${number(mb / 1024)} GB`;

export function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  return minutes % 60 === 0 ? `${minutes / 60} h` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** O nome de uma situação do resumo: "Em chamada, em segundo plano, assistindo tela". */
export function describeSituation(row: Pick<UsageSummary, 'inCall' | 'window' | 'streaming' | 'watching'>): string {
  const parts = [row.inCall ? 'Em chamada' : 'Fora de chamada', WINDOW_NAMES[row.window]];
  if (row.streaming) parts.push('transmitindo tela');
  if (row.watching) parts.push('assistindo tela');
  return parts.join(', ');
}

/** Os números de uma situação numa frase. */
export function describeSummary(row: UsageSummary): string {
  const time = row.inCall ? `${formatDuration(row.seconds)}, até ${row.peopleMax} na chamada` : formatDuration(row.seconds);
  return `${time}: Coreto ${number(row.cpuAvg)}% em média (pico ${number(row.cpuMax)}%) e ${row.memoryAvg} MB; computador ${row.pcAvg}% em média`;
}

/** Uma amostra numa linha, sem a hora (cada tela formata a sua). */
export function describeSample(sample: UsageSample): string {
  const parts = [`computador ${sample.pc}%`, `Coreto ${number(sample.cpu)}% e ${sample.memory} MB`];
  const { call } = sample;
  if (!call) parts.push('fora de chamada');
  else {
    parts.push(`${call.people} na chamada`);
    if (call.streaming) parts.push('transmitindo tela');
    if (call.watching > 0) parts.push('assistindo tela');
    if (call.cameras > 0) parts.push(`${call.cameras} com câmera`);
  }
  parts.push(WINDOW_NAMES[sample.window], `memória livre ${gigabytes(sample.free)}`);
  return parts.join(' · ');
}

/** O texto de "Copiar consumo". Não leva nomes, mensagens nem endereço: só números e o modelo do computador. */
export function formatUsageReport(samples: UsageSample[], machine: MachineInfo, version: string, formatTime: (at: number) => string): string {
  const lines = [
    `Consumo do Coreto (app ${version})`,
    `Computador: ${machine.cpu} · ${machine.cores} núcleos · ${gigabytes(machine.memoryMb)} de memória`,
  ];
  if (samples.length > 0) {
    const seconds = samples.reduce((sum, s) => sum + s.seconds, 0);
    const lowest = Math.min(...samples.map((s) => s.free));
    // `at` é o fim de cada intervalo: o período começa um intervalo antes do primeiro.
    const start = samples[0].at - samples[0].seconds * 1000;
    lines.push(
      `Medido: ${formatDuration(seconds)}, de ${formatTime(start)} a ${formatTime(samples[samples.length - 1].at)}; menor memória livre ${gigabytes(lowest)}`,
    );
  }
  lines.push(
    'As porcentagens são do processador inteiro. Não mede a placa de vídeo, nem o leitor de teclado e o capturador do som da janela.',
    '',
    'Resumo:',
  );
  for (const row of summarizeUsage(samples)) {
    lines.push(`- ${describeSituation(row)}`, `  ${describeSummary(row)}`);
    const parts = (Object.entries(row.parts) as [UsagePart, number][]).map(([part, value]) => `${PART_NAMES[part]} ${number(value)}%`);
    if (parts.length > 0) lines.push(`  partes do Coreto: ${parts.join(' · ')}`);
  }
  lines.push('', `Computador no limite (processador em ${BUSY_PC}% ou mais):`);
  const busy = busyMoments(samples);
  if (busy.length === 0) lines.push('Nenhum momento.');
  for (const s of busy) lines.push(`- ${formatTime(s.at)}: ${describeSample(s)}`);
  return lines.join('\n');
}
