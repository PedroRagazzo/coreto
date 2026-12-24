// O que o bot de música estava fazendo, para retomar depois de um reinício do servidor (uma atualização, uma queda).

import type { Id } from '../../../shared/src/models.js';
import type { MusicRepeat } from '../../../shared/src/protocol.js';
import type { Db } from '../db/client.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { Track } from '../music/queue.js';

export interface MusicSnapshot {
  channelId: Id;
  /** Onde o bot respondia no chat, se foi chamado por lá. */
  textChannelId: Id | null;
  current: { track: Track; positionMs: number } | null;
  queue: Track[];
  paused: boolean;
  volume: number;
  repeat: MusicRepeat;
}

/** O bot toca numa sala por vez, então há no máximo uma linha. */
const ROW = 1;

export class MusicSnapshotStore {
  constructor(private readonly db: Db) {}

  async load(): Promise<{ snapshot: MusicSnapshot; savedAt: Date } | null> {
    const row = await this.db.musicSnapshot.findUnique({ where: { id: ROW } });
    return row ? { snapshot: row.data as unknown as MusicSnapshot, savedAt: row.savedAt } : null;
  }

  async save(snapshot: MusicSnapshot): Promise<void> {
    const row = { data: snapshot as unknown as Prisma.InputJsonValue, savedAt: new Date() };
    await this.db.musicSnapshot.upsert({ where: { id: ROW }, create: { id: ROW, ...row }, update: row });
  }

  async clear(): Promise<void> {
    await this.db.musicSnapshot.deleteMany();
  }
}
