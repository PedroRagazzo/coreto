import type { Id } from '@shared/models';

/** As telas que chegam de outras pessoas, por onde chegam, e a que cada pessoa está vendo agora. */
export class RemoteScreens {
  private readonly sources = { sfu: new Map<Id, MediaStream>(), p2p: new Map<Id, MediaStream>() };
  private readonly shown = new Map<Id, MediaStream>();
  private interrupted = false;

  constructor(private readonly onShow: (userId: Id, stream: MediaStream | null) => void) {}

  /** O servidor de mídia está fora do ar por um instante: o que veio dele está congelado. */
  get sfuInterrupted(): boolean {
    return this.interrupted;
  }

  setSfuInterrupted(interrupted: boolean): void {
    this.interrupted = interrupted;
    for (const userId of new Set([...this.sources.sfu.keys(), ...this.sources.p2p.keys()])) this.showBest(userId);
  }

  clear(): void {
    this.sources.sfu.clear();
    this.sources.p2p.clear();
    this.shown.clear();
    this.interrupted = false;
  }

  /**
   * A tela de alguém chega pelo servidor de mídia, pela malha P2P ou pelas duas (numa troca de uma para
   * a outra). Quem vê só recebe uma: a do servidor de mídia, se existe, senão a da malha.
   */
  set(source: 'sfu' | 'p2p', userId: Id, stream: MediaStream | null): void {
    const sources = this.sources[source];
    if (stream) sources.set(userId, stream);
    else sources.delete(userId);
    this.showBest(userId);
  }

  private showBest(userId: Id): void {
    // Com o servidor de mídia fora do ar o que ele mostra está congelado: vale a malha, se ela tem imagem.
    const fromSfu = this.interrupted ? undefined : this.sources.sfu.get(userId);
    const best = fromSfu ?? this.sources.p2p.get(userId) ?? null;
    if ((this.shown.get(userId) ?? null) === best) return;
    if (best) this.shown.set(userId, best);
    else this.shown.delete(userId);
    this.onShow(userId, best);
  }
}
