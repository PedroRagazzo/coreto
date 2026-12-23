import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { iceConfigFromEnv, turnCredentials } from '../../src/turn.js';

describe('turnCredentials', () => {
  it('segue o formato do coturn (conferido com openssl)', () => {
    // printf '1700000000:ana' | openssl dgst -sha1 -hmac segredo -binary | base64
    expect(turnCredentials('segredo', 'ana', 1_700_000_000)).toEqual({
      username: '1700000000:ana',
      credential: 'SrmCfwL1NEeme25PEvh3+kCYiMU=',
    });
  });
});

describe('iceConfigFromEnv', () => {
  it('sem configuração, usa só STUN', () => {
    const config = iceConfigFromEnv({});
    expect(config.iceServers('ana')).toEqual([{ urls: 'stun:stun.l.google.com:19302' }]);
    expect(config.transportPolicy).toBe('all');
  });

  it('com TURN_SECRET, gera credenciais por usuário que expiram', () => {
    const config = iceConfigFromEnv({
      TURN_URLS: 'turn:turn.exemplo.com:3478, turns:turn.exemplo.com:5349',
      TURN_SECRET: 'segredo',
      TURN_TTL_SECONDS: '600',
    });
    const [stun, turn] = config.iceServers('ana', 1_699_999_400_000);
    expect(stun.urls).toBe('stun:stun.l.google.com:19302');
    expect(turn).toEqual({
      urls: ['turn:turn.exemplo.com:3478', 'turns:turn.exemplo.com:5349'],
      username: '1700000000:ana',
      credential: 'SrmCfwL1NEeme25PEvh3+kCYiMU=',
    });
  });

  it('lê o segredo de um arquivo quando ele aparece', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coreto-turn-'));
    const file = join(dir, 'segredo');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const config = iceConfigFromEnv({ TURN_URLS: 'turn:x:3478', TURN_SECRET_FILE: file, TURN_TTL_SECONDS: '600' });
      // Arquivo ainda não existe: só STUN, sem quebrar a chamada.
      expect(config.iceServers('ana', 1_699_999_400_000)).toHaveLength(1);
      writeFileSync(file, 'segredo\n');
      expect(config.iceServers('ana', 1_699_999_400_000)[1]).toMatchObject({
        username: '1700000000:ana',
        credential: 'SrmCfwL1NEeme25PEvh3+kCYiMU=',
      });
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recusa configurações incompletas', () => {
    expect(() => iceConfigFromEnv({ TURN_URLS: 'turn:x:3478' })).toThrow(/TURN_SECRET/);
    expect(() => iceConfigFromEnv({ ICE_TRANSPORT_POLICY: 'relay' })).toThrow(/relay/);
    expect(() => iceConfigFromEnv({ TURN_URLS: 'turn:x', TURN_SECRET: 's', TURN_TTL_SECONDS: 'nunca' })).toThrow();
  });

  it('aceita relay com TURN fixo em ICE_SERVERS', () => {
    const fixed = [{ urls: 'turn:x:3478', username: 'u', credential: 'c' }];
    const config = iceConfigFromEnv({ ICE_SERVERS: JSON.stringify(fixed), ICE_TRANSPORT_POLICY: 'relay' });
    expect(config.transportPolicy).toBe('relay');
    expect(config.iceServers('ana')).toEqual(fixed);
  });
});

describe('TURN da Cloudflare', () => {
  const NOW = 1_700_000_000_000;
  const HOUR = 60 * 60 * 1000;
  const ENV = { CLOUDFLARE_TURN_KEY_ID: 'chave', CLOUDFLARE_TURN_API_TOKEN: 'segredo-da-chave', TURN_URLS: 'turn:coturn:3490', TURN_SECRET: 's' };
  const answer = (username = 'u1') => ({
    iceServers: [
      { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:53'] },
      {
        urls: [
          'turn:turn.cloudflare.com:3478?transport=udp',
          'turn:turn.cloudflare.com:53?transport=udp',
          'turn:turn.cloudflare.com:3478?transport=tcp',
          'turn:turn.cloudflare.com:80?transport=tcp',
          'turns:turn.cloudflare.com:5349?transport=tcp',
          'turns:turn.cloudflare.com:443?transport=tcp',
        ],
        username,
        credential: 'c',
      },
    ],
  });
  const ok = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status: 201 }));
  const settle = () => vi.advanceTimersByTimeAsync(0);
  const urls = (servers: { urls: string | string[] }[]) => servers.flatMap((server) => server.urls);

  beforeEach(() => vi.useFakeTimers({ now: NOW }));
  afterEach(() => vi.useRealTimers());

  it('pede a credencial à Cloudflare e a entrega no lugar do coturn, só com três endereços', async () => {
    const request = vi.fn((_url: string | URL | Request, _init?: RequestInit) => ok(answer()));
    const config = iceConfigFromEnv(ENV, request);
    await settle();

    const [url, init] = request.mock.calls[0]!;
    expect(url).toBe('https://rtc.live.cloudflare.com/v1/turn/keys/chave/credentials/generate-ice-servers');
    expect(init).toMatchObject({ method: 'POST', body: JSON.stringify({ ttl: 86_400 }) });
    expect(new Headers(init!.headers).get('authorization')).toBe('Bearer segredo-da-chave');
    expect(config.iceServers('ana')).toEqual([
      { urls: 'stun:stun.l.google.com:19302' },
      {
        urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turn:turn.cloudflare.com:3478?transport=tcp', 'turns:turn.cloudflare.com:443?transport=tcp'],
        username: 'u1',
        credential: 'c',
      },
    ]);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('renova na metade da validade, sem deixar de entregar a que ainda vale', async () => {
    let n = 0;
    const request = vi.fn(() => ok(answer(`u${++n}`)));
    const config = iceConfigFromEnv(ENV, request);
    await settle();
    vi.setSystemTime(NOW + 12 * HOUR);
    expect(config.iceServers('ana')[1]).toMatchObject({ username: 'u1' });
    await settle();
    expect(config.iceServers('ana')[1]).toMatchObject({ username: 'u2' });
  });

  it('se a Cloudflare falha, usa o coturn e tenta de novo depois de um minuto, sem vazar o token no log', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const request = vi.fn().mockResolvedValueOnce(new Response('não', { status: 401 })).mockImplementation(() => ok(answer()));
      const config = iceConfigFromEnv(ENV, request);
      await settle();
      expect(urls(config.iceServers('ana'))).toContain('turn:coturn:3490');
      expect(request).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls.flat().join(' ')).not.toContain('segredo-da-chave');

      vi.setSystemTime(NOW + 60_000);
      config.iceServers('ana');
      await settle();
      expect(urls(config.iceServers('ana'))).not.toContain('turn:coturn:3490');
    } finally {
      warn.mockRestore();
    }
  });

  it('o coturn vai à parte, como reserva, só enquanto a Cloudflare é a principal', async () => {
    const config = iceConfigFromEnv(ENV, vi.fn(() => ok(answer())));
    expect(config.fallbackIceServers('ana')).toBeUndefined();
    await settle();
    expect(urls(config.fallbackIceServers('ana')!)).toContain('turn:coturn:3490');
    expect(iceConfigFromEnv({ TURN_URLS: 'turn:coturn:3490', TURN_SECRET: 's' }).fallbackIceServers('ana')).toBeUndefined();
  });

  it('credencial vencida não é entregue', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const request = vi.fn().mockImplementationOnce(() => ok(answer())).mockRejectedValue(new Error('sem rede'));
      const config = iceConfigFromEnv(ENV, request);
      await settle();
      vi.setSystemTime(NOW + 24 * HOUR);
      expect(urls(config.iceServers('ana'))).toContain('turn:coturn:3490');
    } finally {
      warn.mockRestore();
    }
  });

  it('serve para o modo relay e recusa configuração pela metade', () => {
    const request = vi.fn(() => ok(answer()));
    expect(iceConfigFromEnv({ CLOUDFLARE_TURN_KEY_ID: 'a', CLOUDFLARE_TURN_API_TOKEN: 'b', ICE_TRANSPORT_POLICY: 'relay' }, request).transportPolicy).toBe('relay');
    expect(() => iceConfigFromEnv({ CLOUDFLARE_TURN_KEY_ID: 'a' }, request)).toThrow(/CLOUDFLARE_TURN_API_TOKEN/);
  });
});
