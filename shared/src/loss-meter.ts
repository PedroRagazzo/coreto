// Perda de pacotes recente. O WebRTC só entrega contadores que crescem desde o começo da conexão; dividir um pelo outro dá a
// média da transmissão inteira: uma rajada no começo continua pesando depois que a rede voltou (e a resolução adaptável segue
// reduzindo), e uma perda forte depois de muito tempo no ar fica diluída. Aqui a conta é sobre a diferença entre leituras.

/** O intervalo olhado: a resolução adaptável lê a cada ~3 s e o painel de estatísticas a cada 1 s. */
const WINDOW_MS = 2_500;
/** Sem leitura há mais que isto, o que está guardado não diz nada sobre agora. */
const STALE_MS = 10_000;

interface Reading {
  at: number;
  lost: number;
  total: number;
}

export class LossMeter {
  private readonly history = new Map<string, Reading[]>();

  /** A perda (%) nos últimos segundos, a partir dos contadores de pacotes perdidos e do total até agora. */
  percent(key: string, lost: number, total: number, now: number): number {
    let readings = this.history.get(key) ?? [];
    const last = readings[readings.length - 1];
    // Pausa longa ou contador que voltou (conexão nova com o mesmo nome): recomeça.
    if (last && (now - last.at > STALE_MS || total < last.total)) readings = [];
    readings.push({ at: now, lost, total });
    while (readings.length > 2 && now - readings[1].at >= WINDOW_MS) readings.shift();
    this.history.set(key, readings);
    const sent = total - readings[0].total;
    if (sent <= 0) return 0;
    return Math.min(100, (Math.max(0, lost - readings[0].lost) / sent) * 100);
  }
}
