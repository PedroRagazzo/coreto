// Os sons da mesa de som.

import type { Id, SoundClip } from '../../../shared/src/models.js';
import type { Db } from '../db/client.js';
import { toSound } from '../db/mappers.js';

export class SoundStore {
  constructor(private readonly db: Db) {}

  /** Os sons do espaço, do mais antigo ao mais novo. */
  async of(spaceId: Id): Promise<SoundClip[]> {
    return (await this.db.soundClip.findMany({ where: { spaceId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })).map(toSound);
  }

  count(spaceId: Id): Promise<number> {
    return this.db.soundClip.count({ where: { spaceId } });
  }

  /** Quanto espaço os sons ocupam, em bytes (entra na cota de espaço do servidor). */
  async bytes(): Promise<number> {
    const { _sum } = await this.db.soundClip.aggregate({ _sum: { size: true } });
    return _sum.size ?? 0;
  }

  async find(id: Id): Promise<SoundClip | null> {
    const row = await this.db.soundClip.findUnique({ where: { id } });
    return row ? toSound(row) : null;
  }

  async create(input: Pick<SoundClip, 'spaceId' | 'uploaderId' | 'name' | 'emoji' | 'contentType' | 'size'>): Promise<SoundClip> {
    return toSound(await this.db.soundClip.create({ data: input }));
  }

  async delete(id: Id): Promise<void> {
    await this.db.soundClip.deleteMany({ where: { id } });
  }
}
