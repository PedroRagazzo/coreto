// Foto de perfil: POST /avatar troca, DELETE /avatar tira, GET /avatars/<id> serve.
//
// A imagem é reconhecida pelo conteúdo e servida só como imagem (nunca como página). O id é um UUID aleatório que muda a
// cada troca, e o link não exige login, como nos anexos.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { AVATAR_TYPES, MAX_AVATAR_BYTES, MAX_AVATAR_SIDE } from '../../shared/src/avatar.js';
import type { Id } from '../../shared/src/models.js';
import type { AvatarResponse } from '../../shared/src/protocol.js';
import { imageInfo } from './images.js';
import { TOO_FAST, type RateLimits } from './rate-limit.js';
import type { Store } from './store.js';
import { readBody } from './uploads.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export async function handleAvatar(
  req: IncomingMessage,
  res: ServerResponse,
  store: Store,
  limits: RateLimits,
  onChange: (userId: Id) => void,
): Promise<void> {
  const send = (status: number, body: AvatarResponse) =>
    void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));

  if (req.method !== 'POST' && req.method !== 'DELETE') return send(405, { ok: false, error: 'Use POST ou DELETE.' });
  const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
  const user = token ? await store.accounts.userForSession(token) : null;
  if (!user) return send(401, { ok: false, error: 'Sessão inválida. Entre de novo.' });
  if (!limits.avatar.take(user.id)) return send(429, { ok: false, error: TOO_FAST.error });

  if (req.method === 'DELETE') {
    await store.avatars.remove(user.id);
    send(200, { ok: true, avatarId: null });
    return onChange(user.id);
  }

  const tooBig = () => send(413, { ok: false, error: `A foto passa de ${MAX_AVATAR_BYTES / 1024} KB.` });
  if (Number(req.headers['content-length']) > MAX_AVATAR_BYTES) {
    req.resume();
    return tooBig();
  }
  const data = await readBody(req, MAX_AVATAR_BYTES);
  if (!data) return tooBig();
  const info = imageInfo(data);
  if (!info || !AVATAR_TYPES.includes(info.contentType) || info.width > MAX_AVATAR_SIDE || info.height > MAX_AVATAR_SIDE) {
    return send(415, { ok: false, error: 'A foto precisa ser uma imagem PNG, JPEG ou WebP pequena.' });
  }
  const avatarId = await store.avatars.set(user.id, info.contentType, data);
  send(200, { ok: true, avatarId });
  onChange(user.id);
}

/** GET /avatars/<id>. */
export async function serveAvatar(id: string, res: ServerResponse, store: Store, headOnly = false): Promise<void> {
  const avatar = UUID.test(id) ? await store.avatars.find(id) : null;
  if (!avatar) return void res.writeHead(404).end();
  res.writeHead(200, {
    'content-type': avatar.contentType,
    'content-length': avatar.data.byteLength,
    'cache-control': 'public, max-age=31536000, immutable',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    // O site em desenvolvimento (outra porta) também mostra a foto.
    'cross-origin-resource-policy': 'cross-origin',
  });
  res.end(headOnly ? undefined : avatar.data);
}
