// As fotos de perfil.

import { randomUUID } from 'node:crypto';
import type { Id, User } from '../../../shared/src/models.js';
import type { Db } from '../db/client.js';

export class AvatarStore {
  constructor(
    private readonly db: Db,
    private readonly users: Map<Id, User>,
  ) {}

  /** Guarda a foto nova no lugar da anterior e devolve o id dela, que muda a cada troca. */
  async set(userId: Id, contentType: string, data: Buffer): Promise<Id> {
    const id = randomUUID();
    const fields = { id, contentType, data: new Uint8Array(data) };
    await this.db.avatar.upsert({ where: { userId }, create: { userId, ...fields }, update: fields });
    const user = this.users.get(userId);
    if (user) user.avatarId = id;
    return id;
  }

  async remove(userId: Id): Promise<void> {
    await this.db.avatar.deleteMany({ where: { userId } });
    const user = this.users.get(userId);
    if (user) user.avatarId = null;
  }

  find(id: Id): Promise<{ contentType: string; data: Uint8Array } | null> {
    return this.db.avatar.findUnique({ where: { id } });
  }
}
