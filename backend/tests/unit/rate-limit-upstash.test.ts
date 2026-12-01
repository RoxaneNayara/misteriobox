import { describe, expect, it, vi } from 'vitest';
import { createRateLimitStore } from '../../src/security/rate-limit';
import { loadRateLimitConfig } from '../../src/security/rate-limit/config';
import { RateLimiter } from '../../src/security/rate-limit/limiter';
import { MemoryRateLimitStore } from '../../src/security/rate-limit/store';
import {
  GET_SCRIPT,
  INCREMENT_SCRIPT,
  METRIC_WITH_TTL_SCRIPT,
  UpstashRateLimitStore,
  type RedisScriptClient,
} from '../../src/security/rate-limit/upstash-store';

/**
 * Issue #41, etapa 2 — adaptador Upstash Redis sem rede (cliente simulado).
 * Os testes com Redis real ficam em `tests/integration/rate-limit-redis.test.ts` (CI).
 */
const SECRET = 'segredo-de-teste-do-limitador-com-32+caracteres';
const URL_FICTICIA = 'https://exemplo-ficticio.upstash.io';
const TOKEN_FICTICIO = 'token-ficticio-que-nunca-pode-aparecer-em-logs';

const active = (extra: Record<string, string> = {}) => ({
  RATE_LIMIT_MODE: 'enforce',
  RATE_LIMIT_KEY_SECRET: SECRET,
  RATE_LIMIT_STORE: 'upstash',
  ...extra,
});

describe('Configuração do armazenamento Upstash', () => {
  it('exige URL e token quando ativo, sem exibir valores na mensagem', () => {
    expect(() => loadRateLimitConfig(active(), false)).toThrow(/UPSTASH_REDIS_REST_URL/);
    expect(() =>
      loadRateLimitConfig(active({ UPSTASH_REDIS_REST_URL: URL_FICTICIA }), false),
    ).toThrow(/UPSTASH_REDIS_REST_TOKEN/);
    try {
      loadRateLimitConfig(
        active({ UPSTASH_REDIS_REST_URL: 'ftp://x', UPSTASH_REDIS_REST_TOKEN: TOKEN_FICTICIO }),
        false,
      );
    } catch (error) {
      expect(String(error)).not.toContain(TOKEN_FICTICIO);
    }
  });

  it('com o limitador desativado, não exige credenciais nem cria conexão', () => {
    const config = loadRateLimitConfig({ RATE_LIMIT_STORE: 'upstash' }, true);
    expect(config.mode).toBe('off');
    expect(config.upstash).toBeUndefined();
    expect(createRateLimitStore(config)).toBeInstanceOf(MemoryRateLimitStore);
  });

  it('em ambiente publicado, exige https e recusa o armazenamento em memória', () => {
    const vercel = { VERCEL: '1', VERCEL_ENV: 'production' };
    // R1: em ambiente publicado não interrompe a API; o limitador fica desligado, sem conexão.
    const insecure = loadRateLimitConfig(
      active({
        ...vercel,
        UPSTASH_REDIS_REST_URL: 'http://emulador:8080',
        UPSTASH_REDIS_REST_TOKEN: TOKEN_FICTICIO,
      }),
      true,
    );
    expect(insecure.mode).toBe('off');
    expect(insecure.upstash).toBeUndefined();
    expect(insecure.diagnostics.problems).toEqual([
      expect.objectContaining({ variable: 'UPSTASH_REDIS_REST_URL', reason: 'insecure_url' }),
    ]);
    expect(createRateLimitStore(insecure)).toBeInstanceOf(MemoryRateLimitStore);
    const memory = loadRateLimitConfig(active({ ...vercel, RATE_LIMIT_STORE: 'memory' }), true);
    expect(memory.mode).toBe('off');
    expect(memory.diagnostics.problems[0]).toMatchObject({ reason: 'unsafe_store' });
    const ok = loadRateLimitConfig(
      active({
        ...vercel,
        UPSTASH_REDIS_REST_URL: URL_FICTICIA,
        UPSTASH_REDIS_REST_TOKEN: TOKEN_FICTICIO,
      }),
      true,
    );
    expect(ok.store).toBe('upstash');
    expect(ok.upstash).toEqual({ url: URL_FICTICIA, token: TOKEN_FICTICIO });
    expect(ok.keyPrefix).toBe('mb:production:rl:');
    expect(ok.trustVercelHeader).toBe(true);
  });

  it('fora de ambiente publicado aceita http (emulador de testes)', () => {
    const config = loadRateLimitConfig(
      active({
        UPSTASH_REDIS_REST_URL: 'http://localhost:8079',
        UPSTASH_REDIS_REST_TOKEN: TOKEN_FICTICIO,
      }),
      false,
    );
    expect(config.store).toBe('upstash');
    expect(createRateLimitStore(config)).toBeInstanceOf(UpstashRateLimitStore);
  });

  it('Preview e Production usam prefixos diferentes no mesmo banco', () => {
    const credentials = {
      UPSTASH_REDIS_REST_URL: URL_FICTICIA,
      UPSTASH_REDIS_REST_TOKEN: TOKEN_FICTICIO,
    };
    const preview = loadRateLimitConfig(
      active({ ...credentials, VERCEL: '1', VERCEL_ENV: 'preview' }),
      true,
    );
    const production = loadRateLimitConfig(
      active({ ...credentials, VERCEL: '1', VERCEL_ENV: 'production' }),
      true,
    );
    expect(preview.keyPrefix).toBe('mb:preview:rl:');
    expect(production.keyPrefix).toBe('mb:production:rl:');
  });
});

describe('Adaptador Upstash (cliente simulado)', () => {
  function fakeClient(results: unknown[]) {
    const queue = [...results];
    const client = {
      eval: vi.fn(async () => queue.shift()),
      del: vi.fn(async () => 1),
      hincrby: vi.fn(async () => 1),
    };
    return client as typeof client & RedisScriptClient;
  }

  it('increment usa um único script atômico (INCR + PEXPIRE/PTTL) e devolve o fim da janela', async () => {
    const client = fakeClient([
      [1, 60_000],
      [2, 59_000],
    ]);
    const store = new UpstashRateLimitStore(client, () => 1_000);
    expect(await store.increment('mb:test:rl:k', 60_000)).toEqual({ count: 1, resetAt: 61_000 });
    expect(await store.increment('mb:test:rl:k', 60_000)).toEqual({ count: 2, resetAt: 60_000 });
    expect(client.eval).toHaveBeenCalledWith(INCREMENT_SCRIPT, ['mb:test:rl:k'], ['60000']);
    expect(INCREMENT_SCRIPT).toMatch(/INCR[\s\S]*PEXPIRE/);
  });

  it('get devolve null para contador inexistente e o estado quando existe', async () => {
    const client = fakeClient([null, [3, 1_500]]);
    const store = new UpstashRateLimitStore(client, () => 10_000);
    expect(await store.get('k')).toBeNull();
    expect(await store.get('k')).toEqual({ count: 3, resetAt: 11_500 });
    expect(client.eval).toHaveBeenCalledWith(GET_SCRIPT, ['k'], []);
  });

  it('incrementMetric: HINCRBY simples; com expiração, um único script atômico (R2)', async () => {
    const client = fakeClient([1]);
    const store = new UpstashRateLimitStore(client);
    await store.incrementMetric('mb:test:rl:metrics:2026-11-30', 'block:login-ip', 2_592_000);
    await store.incrementMetric('mb:test:rl:metrics:2026-11-30', 'block:login-ip');
    expect(client.eval).toHaveBeenCalledTimes(1);
    expect(client.eval).toHaveBeenCalledWith(
      METRIC_WITH_TTL_SCRIPT,
      ['mb:test:rl:metrics:2026-11-30'],
      ['block:login-ip', '2592000'],
    );
    expect(client.hincrby).toHaveBeenCalledTimes(1);
    expect(client.hincrby).toHaveBeenCalledWith(
      'mb:test:rl:metrics:2026-11-30',
      'block:login-ip',
      1,
    );
    expect(METRIC_WITH_TTL_SCRIPT).toMatch(/HINCRBY[\s\S]*EXPIRE/);
  });

  it('reset remove a chave com DEL', async () => {
    const client = fakeClient([]);
    await new UpstashRateLimitStore(client).reset('k');
    expect(client.del).toHaveBeenCalledWith('k');
  });

  it('resposta inesperada é tratada como falha (e o limitador libera a requisição)', async () => {
    const store = new UpstashRateLimitStore(fakeClient([['x', 'y']]));
    await expect(store.increment('k', 1_000)).rejects.toThrow(/inesperada/);
    const logger = { warn: vi.fn(), error: vi.fn() };
    const limiter = new RateLimiter(
      loadRateLimitConfig({ RATE_LIMIT_MODE: 'enforce', RATE_LIMIT_KEY_SECRET: SECRET }, false),
      new UpstashRateLimitStore(fakeClient(['lixo', 'lixo'])),
      Date.now,
      logger,
    );
    expect((await limiter.checkLoginRequest('198.51.100.1')).allowed).toBe(true);
    expect(limiter.metrics.storeFailures).toBeGreaterThan(0);
  });

  it('falha de rede do cliente Upstash: fail-open sem URL, token, e-mail ou IP no log', async () => {
    const client: RedisScriptClient = {
      eval: () =>
        Promise.reject(
          Object.assign(new Error(`fetch failed ${URL_FICTICIA} Bearer ${TOKEN_FICTICIO}`), {
            name: 'UpstashError',
          }),
        ),
      del: () => Promise.reject(new Error('down')),
      hincrby: () => Promise.reject(new Error('down')),
    };
    const logger = { warn: vi.fn(), error: vi.fn() };
    const limiter = new RateLimiter(
      loadRateLimitConfig({ RATE_LIMIT_MODE: 'enforce', RATE_LIMIT_KEY_SECRET: SECRET }, false),
      new UpstashRateLimitStore(client),
      Date.now,
      logger,
    );
    expect((await limiter.checkLoginAccount('alvo@example.com')).allowed).toBe(true);
    expect((await limiter.checkLoginRequest('198.51.100.2')).allowed).toBe(true);
    const logged = JSON.stringify(logger.error.mock.calls);
    expect(logged).toContain('UpstashError');
    expect(logged).not.toMatch(/upstash\.io|token-ficticio|alvo@example\.com|198\.51\.100\.2/);
  });
});
