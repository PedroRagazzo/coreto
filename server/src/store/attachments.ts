// Os anexos no banco. Os arquivos em si ficam no disco, com quem chama.

import type { Attachment, Id } from '../../../shared/src/models.js';
import type { Db } from '../db/client.js';
import { toAttachment } from '../db/mappers.js';

export interface NewAttachment {
  uploaderId: Id;
  fileName: string;
  contentType: string;
  size: number;
  width: number | null;
  height: number | null;
}

export class AttachmentStore {
  constructor(private readonly db: Db) {}

  /** Registra um anexo ainda solto (sem mensagem). Grave o arquivo depois disso. */
  async create(input: NewAttachment): Promise<Attachment> {
    return toAttachment(await this.db.attachment.create({ data: input }));
  }

  /** Quanto espaço os anexos já ocupam, em bytes (para a cota de espaço do servidor). Os já apagados não contam. */
  async bytes(): Promise<number> {
    const { _sum } = await this.db.attachment.aggregate({ _sum: { size: true }, where: { expiredAt: null } });
    return _sum.size ?? 0;
  }

  async discard(id: Id): Promise<void> {
    await this.db.attachment.deleteMany({ where: { id } });
  }

  /** Anexo já publicado numa mensagem; os soltos e os que passaram do prazo não são servidos. */
  async published(id: Id): Promise<Attachment | null> {
    const row = await this.db.attachment.findFirst({ where: { id, messageId: { not: null }, expiredAt: null } });
    return row ? toAttachment(row) : null;
  }
}
