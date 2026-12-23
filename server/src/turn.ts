// Servidores ICE entregues a quem entra numa sala de voz.
//
// STUN basta na mesma rede ou com NATs simples. Atrás de NAT simétrico ou de
// firewall corporativo, o áudio só passa por um servidor TURN. Com coturn em
// `use-auth-secret`, o servidor gera credenciais temporárias por usuário
// (padrão "TURN REST API"): o segredo nunca vai para o navegador.
//
//   ICE_SERVERS          JSON com servidores fixos (padrão: STUN do Google)
//   TURN_URLS            ex.: "turn:turn.exemplo.com:3478,turns:turn.exemplo.com:5349"
//   TURN_SECRET          o mesmo `static-auth-secret` do coturn
//   TURN_SECRET_FILE     ou um arquivo com o segredo (ex.: volume gerado pelo coturn de deploy/coturn)
//   TURN_TTL_SECONDS     validade das credenciais (padrão: 1 dia)
//   ICE_TRANSPORT_POLICY "relay" força tudo pelo TURN (para testar o TURN)
//
// TURN da Cloudflare (opcional): quem cai na retransmissão usa o datacenter mais perto em vez do servidor do Coreto, o que
// reduz o atraso quando o servidor fica longe de quem conversa. Com ele, o coturn acima vira a reserva: usada enquanto não
// houver credencial da Cloudflare, e pela conexão que não se firmar com ela. A cobrança é por tráfego retransmitido, com uma franquia mensal.
//
//   CLOUDFLARE_TURN_KEY_ID     o id da chave TURN (painel da Cloudflare, Realtime → TURN)
//   CLOUDFLARE_TURN_API_TOKEN  o token dela (só o servidor o usa; nunca vai para o navegador)

import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Id } from '../../shared/src/models.js';
import type { IceServer } from '../../shared/src/protocol.js';

const DEFAULT_ICE_SERVERS: IceServer[] = [{ urls: 'stun:stun.l.google.com:19302' }];
const DEFAULT_TTL_SECONDS = 24 * 60 * 60;

export interface IceConfig {
  iceServers(userId: Id, now?: number): IceServer[];
  /** O coturn, quando a principal é a Cloudflare: o navegador troca para ele se a conexão não se firmar. */
  fallbackIceServers(userId: Id, now?: number): IceServer[] | undefined;
  transportPolicy: 'all' | 'relay';
}

/** Lê a configuração das variáveis de ambiente; falha cedo se estiverem malformadas. */
export function iceConfigFromEnv(env: NodeJS.ProcessEnv = process.env, request: typeof fetch = fetch): IceConfig {
  const fixed = env.ICE_SERVERS ? (JSON.parse(env.ICE_SERVERS) as IceServer[]) : DEFAULT_ICE_SERVERS;
  if (!Array.isArray(fixed)) throw new Error('ICE_SERVERS precisa ser uma lista JSON.');

  const turnUrls = (env.TURN_URLS ?? '').split(',').map((url) => url.trim()).filter(Boolean);
  const secret = env.TURN_SECRET
    ? () => env.TURN_SECRET!
    : env.TURN_SECRET_FILE
      ? secretFromFile(env.TURN_SECRET_FILE)
      : null;
  if (turnUrls.length > 0 && !secret) throw new Error('TURN_URLS definido sem TURN_SECRET nem TURN_SECRET_FILE.');
  const ttl = Number(env.TURN_TTL_SECONDS ?? DEFAULT_TTL_SECONDS);
  if (!Number.isFinite(ttl) || ttl <= 0) throw new Error('TURN_TTL_SECONDS precisa ser um número positivo.');

  const keyId = env.CLOUDFLARE_TURN_KEY_ID?.trim();
  const apiToken = env.CLOUDFLARE_TURN_API_TOKEN?.trim();
  if (Boolean(keyId) !== Boolean(apiToken)) throw new Error('Defina CLOUDFLARE_TURN_KEY_ID e CLOUDFLARE_TURN_API_TOKEN juntos.');
  const cloudflare = keyId && apiToken ? cloudflareTurn(keyId, apiToken, request) : null;

  const transportPolicy = env.ICE_TRANSPORT_POLICY === 'relay' ? 'relay' : 'all';
  if (transportPolicy === 'relay' && !cloudflare && turnUrls.length === 0 && !fixed.some(isTurn)) {
    throw new Error('ICE_TRANSPORT_POLICY=relay sem nenhum servidor TURN configurado.');
  }

  const coturn = (userId: Id, now: number): IceServer | null => {
    const key = secret?.();
    // Sem segredo ainda (o coturn não gerou o arquivo): a chamada segue só com STUN.
    if (turnUrls.length === 0 || !key) return null;
    return { urls: turnUrls, ...turnCredentials(key, userId, Math.floor(now / 1000) + ttl) };
  };
  const withRelay = (relay: IceServer | null) => (relay ? [...fixed, relay] : fixed);

  return {
    transportPolicy,
    iceServers(userId, now = Date.now()) {
      // Só a Cloudflare quando há credencial: com os dois na lista, o navegador poderia escolher o coturn, mais longe.
      return withRelay(cloudflare?.(now) ?? coturn(userId, now));
    },
    fallbackIceServers(userId, now = Date.now()) {
      const own = cloudflare?.(now) ? coturn(userId, now) : null;
      return own ? withRelay(own) : undefined;
    },
  };
}

const CLOUDFLARE_TTL_SECONDS = 24 * 60 * 60;
const CLOUDFLARE_RETRY_MS = 60_000;
/** UDP, TCP e TLS na 443 bastam; endereços demais atrasam a conexão, e a porta 53 os navegadores bloqueiam. */
const CLOUDFLARE_URL = /^turn:[^?]+:3478\?|^turns:[^?]+:443\?/;

/**
 * A credencial da Cloudflare, pedida ao subir e renovada na metade da validade, sempre em segundo plano: quem entra na
 * chamada não espera por ela. A mesma serve a todos. `null` enquanto não há uma válida.
 */
function cloudflareTurn(keyId: string, apiToken: string, request: typeof fetch): (now: number) => IceServer | null {
  let cached: { server: IceServer; expiresAt: number } | null = null;
  let renewAt = 0;
  let renewing = false;

  async function renew(now: number): Promise<void> {
    renewing = true;
    try {
      const res = await request(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ttl: CLOUDFLARE_TTL_SECONDS }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) throw new Error(`a Cloudflare respondeu ${res.status}`);
      const body = (await res.json()) as { iceServers?: IceServer[] };
      const turn = body.iceServers?.find(isTurn);
      const urls = [turn?.urls ?? []].flat().filter((url) => CLOUDFLARE_URL.test(url));
      if (!turn?.username || !turn.credential || urls.length === 0) throw new Error('resposta da Cloudflare sem servidor TURN');
      if (!cached) console.log('[turn] retransmissão pela Cloudflare ligada.');
      cached = { server: { urls, username: turn.username, credential: turn.credential }, expiresAt: now + CLOUDFLARE_TTL_SECONDS * 1000 };
      renewAt = now + (CLOUDFLARE_TTL_SECONDS * 1000) / 2;
    } catch (err) {
      renewAt = now + CLOUDFLARE_RETRY_MS;
      console.warn('[turn] sem credencial da Cloudflare; tentando de novo em 1 minuto.', (err as Error).message);
    } finally {
      renewing = false;
    }
  }

  const current = (now: number) => {
    if (!renewing && now >= renewAt) void renew(now);
    return cached && now < cached.expiresAt ? cached.server : null;
  };
  current(Date.now());
  return current;
}

/**
 * Lê o segredo de um arquivo na primeira vez que ele existir e guarda na memória.
 * Enquanto o arquivo não existir, devolve `null` (e avisa uma vez no log).
 */
function secretFromFile(path: string): () => string | null {
  let cached: string | null = null;
  let warned = false;
  return () => {
    if (cached) return cached;
    try {
      cached = readFileSync(path, 'utf8').trim() || null;
    } catch (err) {
      if (!warned) console.warn(`[turn] sem segredo em ${path}; chamadas só com STUN por enquanto.`, (err as Error).message);
      warned = true;
    }
    return cached;
  };
}

/** Credencial temporária do coturn: usuário "expiração:id", senha = base64(HMAC-SHA1(segredo, usuário)). */
export function turnCredentials(secret: string, userId: Id, expiresAt: number): { username: string; credential: string } {
  const username = `${expiresAt}:${userId}`;
  return { username, credential: createHmac('sha1', secret).update(username).digest('base64') };
}

const isTurn = (server: IceServer) =>
  [server.urls].flat().some((url) => url.startsWith('turn:') || url.startsWith('turns:'));
