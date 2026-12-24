import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from 'socket.io';
import { isValidPin, loginKey, normalizeDisplayName } from '../../shared/src/names.js';
import { INVALID_SESSION, type LoginRequest, type LoginResponse } from '../../shared/src/protocol.js';
import { LoginThrottle } from './auth.js';
import { handleAvatar, serveAvatar } from './avatars.js';
import { diskUsage } from './disk.js';
import { LatestInstaller } from './download.js';
import type { MusicBot, MusicFactory } from './music/index.js';
import { registerMusic } from './music/socket.js';
import { createEmbeds, type EmbedService } from './embeds/service.js';
import { registerChat } from './realtime/chat.js';
import { registerDiagnostics } from './realtime/diagnostics.js';
import { registerDirect } from './realtime/direct.js';
import { registerAccount } from './realtime/account.js';
import { registerAdmin } from './realtime/admin.js';
import { registerManagement } from './realtime/manage.js';
import { applyMaskChange, installMaskFilter } from './realtime/mask.js';
import { joinPublicSpaces } from './realtime/membership.js';
import { registerEmbeds } from './realtime/embeds.js';
import { announceAvatar, registerPresence } from './realtime/presence.js';
import type { Id } from '../../shared/src/models.js';
import { clientAddress, createRateLimits, isLoopbackAddress, MAX_SOCKETS_PER_USER, type RateLimits } from './rate-limit.js';
import type { IO } from './realtime/types.js';
import { registerVoice } from './realtime/voice.js';
import { sfuConfigFromEnv, type SfuConfig } from './sfu.js';
import type { Store } from './store.js';
import { serveClient } from './static.js';
import { iceConfigFromEnv, type IceConfig } from './turn.js';
import { handleUpload, readBody, serveUpload, UploadDir, uploadQuotaFromEnv } from './uploads.js';
import { handleSoundUpload, serveSound } from './sounds.js';
import { announceSounds, registerSounds } from './realtime/sounds.js';

const MAX_BODY_BYTES = 2_048;

export interface ServerOptions {
  /** 0 escolhe uma porta livre (usado nos testes). */
  port: number;
  clientOrigins: string[];
  /** Pasta dos anexos; é criada se não existir. */
  uploadDir: string;
  /** Espaço máximo dos anexos, em bytes (ver `uploadQuotaFromEnv`); sem ele, o padrão do ambiente. */
  uploadQuotaBytes?: number;
  /** Padrão: lido das variáveis de ambiente (ver turn.ts). */
  ice?: IceConfig;
  /** Pré-visualização de links (ver embeds/service.ts); sem ele, o servidor cria o padrão. */
  embeds?: EmbedService;
  /** Servidor de mídia das transmissões de tela (ver sfu.ts); `null` = só P2P. Padrão: lido do ambiente. */
  sfu?: SfuConfig | null;
  /** Build do client (client/dist) para servir o site na mesma origem; sem ele, só a API. */
  clientDist?: string | null;
  /** Cria o bot de música (ver music/index.ts); sem ele, os comandos de música não existem. */
  music?: MusicFactory;
  /** Limites de ritmo (ver rate-limit.ts); sem eles, os padrões. */
  limits?: RateLimits;
  /** Quanto a sessão de voz de quem perdeu a conexão fica guardada (ver `VOICE_GRACE_MS`); 0 desliga. */
  voiceGraceMs?: number;
}

export interface RunningServer {
  io: IO;
  /** Porta em que o servidor realmente está ouvindo. */
  port: number;
  close(): Promise<void>;
}

/** Sobe o HTTP (saúde, login e anexos) + socket.io sobre um Store já carregado. */
export async function startServer(
  store: Store,
  {
    port,
    clientOrigins,
    uploadDir,
    uploadQuotaBytes = uploadQuotaFromEnv(process.env),
    ice = iceConfigFromEnv(),
    sfu = sfuConfigFromEnv(),
    clientDist = null,
    music: createMusic,
    embeds = createEmbeds(),
    limits = createRateLimits(),
    voiceGraceMs,
  }: ServerOptions,
): Promise<RunningServer> {
  const throttle = new LoginThrottle();
  /** Conexões abertas por conta (abas e janelas), para uma conta não abrir milhares. */
  const openSockets = new Map<Id, number>();
  const uploads = new UploadDir(uploadDir, uploadQuotaBytes);
  await uploads.ensure();
  const installer = new LatestInstaller();
  // O site precisa poder falar com o servidor de mídia (ws → http, wss → https).
  const connectOrigins = sfu ? [new URL(sfu.url.replace(/^ws/, 'http')).origin] : [];

  const httpServer = createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0];
    if (path === '/health') return void diskUsage(uploads.path).then((disk) => sendJson(res, 200, disk ? { ok: true, disk } : { ok: true }));
    if (path === '/download' && (req.method === 'GET' || req.method === 'HEAD')) {
      return void installer.get().then((url) => res.writeHead(302, { location: url, 'cache-control': 'no-store' }).end());
    }
    if (path === '/login') {
      if (preflight(req, res, clientOrigins, 'POST', 'content-type')) return;
      return void handleLogin(req, res, store, throttle, limits);
    }
    if (path === '/uploads') {
      if (preflight(req, res, clientOrigins, 'POST', 'authorization, content-type, x-file-name, x-upload-id, x-upload-offset, x-upload-total')) return;
      return void handleUpload(req, res, store, uploads).catch((err: unknown) => {
        console.error('[upload]', err);
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'Não foi possível guardar o arquivo.' });
      });
    }
    const embedImage = /^\/embed-image\/([0-9a-f-]{36})$/.exec(path);
    if (embedImage && req.method === 'GET') {
      return void embeds.image(embedImage[1]).then((image) => {
        if (!image) return void res.writeHead(404).end();
        res
          .writeHead(200, {
            'content-type': image.type,
            'content-length': image.body.length,
            'cache-control': 'public, max-age=3600',
            // Só pode ser exibido como imagem: nada de executar o que veio de fora.
            'x-content-type-options': 'nosniff',
            'content-security-policy': "default-src 'none'; sandbox",
            'cross-origin-resource-policy': 'same-site',
          })
          .end(image.body);
      });
    }
    if (path === '/avatar') {
      if (preflight(req, res, clientOrigins, 'POST, DELETE', 'authorization, content-type')) return;
      return void handleAvatar(req, res, store, limits, (userId) => announceAvatar(io, store, userId)).catch((err: unknown) => {
        console.error('[avatar]', err);
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'Não foi possível guardar a foto.' });
      });
    }
    const avatar = /^\/avatars\/([^/]+)$/.exec(path);
    if (avatar && (req.method === 'GET' || req.method === 'HEAD')) {
      return void serveAvatar(avatar[1], res, store, req.method === 'HEAD').catch((err: unknown) => {
        console.error('[avatar]', err);
        if (!res.headersSent) res.writeHead(500).end();
      });
    }
    if (path === '/sounds') {
      if (preflight(req, res, clientOrigins, 'POST', 'authorization, content-type, x-space-id, x-sound-name, x-sound-emoji')) return;
      return void handleSoundUpload(req, res, store, uploads, (spaceId) =>
        void announceSounds(io, store, spaceId).catch((err: unknown) => console.error('[sounds]', err)),
      ).catch((err: unknown) => {
        console.error('[sounds]', err);
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'Não foi possível guardar o som.' });
      });
    }
    const sound = /^\/sounds\/([^/]+)$/.exec(path);
    if (sound && (req.method === 'GET' || req.method === 'HEAD')) {
      return void serveSound(sound[1], res, store, uploads, req.method === 'HEAD').catch((err: unknown) => {
        console.error('[sounds]', err);
        if (!res.headersSent) res.writeHead(500).end();
      });
    }
    const file = /^\/uploads\/([^/]+)$/.exec(path);
    if (file && (req.method === 'GET' || req.method === 'HEAD')) {
      return void serveUpload(file[1], res, store, uploads, req.method === 'HEAD', req.headers.range).catch((err: unknown) => {
        console.error('[upload]', err);
        if (!res.headersSent) res.writeHead(500).end();
      });
    }
    if (clientDist) {
      return void serveClient(req, res, clientDist, connectOrigins).catch((err: unknown) => {
        console.error('[site]', err);
        if (!res.headersSent) res.writeHead(500).end();
      });
    }
    res.writeHead(404).end();
  });

  // Os prazos padrão do Socket.IO (25 s + 20 s) demoram mais a notar uma queda do que o navegador segura a chamada.
  const io: IO = new Server(httpServer, { cors: { origin: clientOrigins }, pingInterval: 10_000, pingTimeout: 8_000 });
  installMaskFilter(io, store.masks);
  store.masks.onExpire = (userId) => applyMaskChange(io, store, userId);
  const isMasked = (userId: Id) => store.masks.get(userId) !== null;

  // Só entra quem tem um token de sessão válido (obtido em POST /login).
  io.use((socket, next) => {
    const { token } = (socket.handshake.auth ?? {}) as Record<string, unknown>;
    const invalid = () => next(Object.assign(new Error('Sessão inválida. Entre de novo.'), { data: { code: INVALID_SESSION } }));
    if (typeof token !== 'string' || token.length < 16) return invalid();
    store
      .accounts.userForSession(token)
      .then(async (user) => {
        if (!user) return invalid();
        if ((openSockets.get(user.id) ?? 0) >= MAX_SOCKETS_PER_USER) {
          return next(new Error('Esta conta já está aberta em janelas demais. Feche algumas e tente de novo.'));
        }
        socket.data.userId = user.id;
        await joinPublicSpaces(io, store, user.id);
        next();
      })
      .catch((err: unknown) => {
        console.error('[auth]', err);
        next(new Error('Não foi possível entrar agora. Tente de novo.'));
      });
  });

  let music: MusicBot | null = null;
  io.on('connection', (socket) => {
    const { userId } = socket.data;
    openSockets.set(userId, (openSockets.get(userId) ?? 0) + 1);
    socket.on('disconnect', () => {
      const left = (openSockets.get(userId) ?? 1) - 1;
      if (left > 0) openSockets.set(userId, left);
      else openSockets.delete(userId);
    });
    registerPresence(io, socket, store, limits);
    registerAccount(io, socket, store, limits, throttle);
    registerChat(io, socket, store, uploads, limits, (message, channel) => {
      if (!isMasked(message.authorId)) music?.onMessage(message, channel);
    });
    registerEmbeds(socket, store, embeds, limits);
    registerDirect(socket, store, limits);
    registerManagement(io, socket, store, limits);
    registerAdmin(io, socket, store, uploads, limits);
    registerVoice(io, socket, store, ice, sfu, limits, voiceGraceMs);
    registerDiagnostics(socket, ice, limits);
    registerMusic(socket, () => music, limits, isMasked);
    registerSounds(io, socket, store, uploads, limits);
  });

  music = (await createMusic?.({ io, store, ice })) ?? null;
  if (music) store.voiceObservers.add(music);

  await new Promise<void>((resolve) => httpServer.listen(port, resolve));
  return {
    io,
    port: (httpServer.address() as AddressInfo).port,
    // io.close() também fecha o servidor HTTP.
    close: async () => {
      if (music) {
        store.voiceObservers.delete(music);
        await music.shutdown();
      }
      return io.close();
    },
  };
}

/**
 * O front-end roda em outra origem (porta 5173): libera só as origens
 * configuradas. Devolve `true` se já respondeu (pedido OPTIONS de pré-voo).
 */
function preflight(req: IncomingMessage, res: ServerResponse, clientOrigins: string[], methods: string, headers: string): boolean {
  const origin = req.headers.origin;
  if (origin && clientOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  if (req.method !== 'OPTIONS') return false;
  res.writeHead(204, { 'Access-Control-Allow-Methods': methods, 'Access-Control-Allow-Headers': headers }).end();
  return true;
}

async function handleLogin(
  req: IncomingMessage,
  res: ServerResponse,
  store: Store,
  throttle: LoginThrottle,
  limits: RateLimits,
): Promise<void> {
  if (req.method !== 'POST') return sendJson(res, 405, { ok: false, code: 'invalid_input', error: 'Use POST.' });

  // Conferir um PIN gasta processador (scrypt): antes de ler o pedido, vê se este endereço não está exagerando.
  // Quem chega da própria máquina (desenvolvimento e testes) não conta.
  const address = clientAddress(req);
  const counted = !isLoopbackAddress(address);
  if (counted && !limits.login.take(address)) {
    return sendLogin(res, 429, { ok: false, code: 'rate_limited', error: 'Muitas tentativas de entrar deste endereço. Espere um minuto.' });
  }

  let body: Partial<LoginRequest>;
  try {
    body = (await readJson(req)) as Partial<LoginRequest>;
  } catch {
    return sendJson(res, 400, { ok: false, code: 'invalid_input', error: 'Pedido inválido.' });
  }

  const name = typeof body.name === 'string' ? normalizeDisplayName(body.name) : '';
  const pin = typeof body.pin === 'string' ? body.pin : '';
  if (!name) return sendLogin(res, 400, { ok: false, code: 'invalid_input', error: 'Digite um nome.' });
  if (!isValidPin(pin)) {
    return sendLogin(res, 400, { ok: false, code: 'invalid_input', error: 'O PIN tem exatamente 4 números.' });
  }

  // Nome livre = conta nova: o limite de contas novas protege o banco de um programa criando milhares delas.
  if (counted && !store.accounts.exists(name) && !(limits.newAccountByAddress.take(address) && limits.newAccountAnywhere.take('todos'))) {
    return sendLogin(res, 429, {
      ok: false,
      code: 'rate_limited',
      error: 'Muitas contas novas criadas agora. Tente de novo mais tarde, ou peça a quem cuida do servidor.',
    });
  }

  const key = loginKey(name);
  const lockedMs = throttle.remainingLock(key);
  if (lockedMs > 0) {
    const seconds = Math.ceil(lockedMs / 1000);
    return sendLogin(res, 429, {
      ok: false,
      code: 'locked',
      error: `Muitas tentativas erradas. Tente de novo em ${seconds} s.`,
    });
  }

  // A tentativa conta antes de conferir o PIN, para pedidos em paralelo não escaparem do bloqueio.
  throttle.recordFailure(key);
  try {
    const result = await store.accounts.login(name, pin);
    if (result.status === 'reserved_name') {
      throttle.forgive(key);
      return sendLogin(res, 403, { ok: false, code: 'reserved_name', error: 'Esse nome é reservado. Escolha outro.' });
    }
    if (result.status === 'wrong_pin') {
      return sendLogin(res, 401, { ok: false, code: 'wrong_pin', error: 'PIN incorreto para esse nome.' });
    }
    throttle.recordSuccess(key);
    sendLogin(res, 200, { ok: true, token: result.token, user: result.user, created: result.created });
  } catch (err) {
    throttle.forgive(key);
    console.error('[login]', err);
    sendJson(res, 500, { ok: false, error: 'Não foi possível entrar agora. Tente de novo.' });
  }
}

const sendLogin = (res: ServerResponse, status: number, body: LoginResponse) => sendJson(res, status, body);

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const body = await readBody(req, MAX_BODY_BYTES);
  if (!body) throw new Error('Corpo grande demais.');
  return JSON.parse(body.toString('utf8'));
}
