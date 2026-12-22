// O que muda o tempo todo durante uma chamada fica fora do estado global: quem está falando muda várias vezes por segundo e
// a qualidade da conexão a cada 2 s. Cada pessoa na tela assina só a própria parte, e o resto da interface não se redesenha.

import type { ConnectionQuality } from '@shared/connection-quality';
import type { Id } from '@shared/models';
import { valueStore, type ValueStore } from '@shared/value-store';
import { createContext, useContext, useSyncExternalStore } from 'react';

export interface LiveStores {
  /** Quem está falando agora na sua chamada (medido localmente). */
  speaking: ValueStore<ReadonlySet<Id>>;
  /** A qualidade da conexão com cada pessoa da sua chamada, e a sua quando dá para saber (medido localmente). */
  quality: ValueStore<Record<Id, ConnectionQuality>>;
}

export const createLiveStores = (): LiveStores => ({ speaking: valueStore<ReadonlySet<Id>>(new Set()), quality: valueStore({}) });

export const LiveContext = createContext<LiveStores | null>(null);

/** Os valores ao vivo, para quem só os lê na hora de um clique (sem se redesenhar a cada mudança). */
export function useLiveStores(): LiveStores {
  const live = useContext(LiveContext);
  if (!live) throw new Error('LiveContext ausente: falta o <RealtimeProvider>.');
  return live;
}

export function useIsSpeaking(userId: Id): boolean {
  const { speaking } = useLiveStores();
  return useSyncExternalStore(speaking.subscribe, () => speaking.get().has(userId));
}

export function useConnectionQuality(userId: Id): ConnectionQuality | undefined {
  const { quality } = useLiveStores();
  return useSyncExternalStore(quality.subscribe, () => quality.get()[userId]);
}
