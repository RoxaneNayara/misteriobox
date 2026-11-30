import type { Request } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { clientIp, normalizeIp } from '../../src/security/rate-limit/client-ip';
import { loadRateLimitConfig, type RateLimitConfig } from '../../src/security/rate-limit/config';
import { RateLimiter } from '../../src/security/rate-limit/limiter';
import { MemoryRateLimitStore, type RateLimitStore } from '../../src/security/rate-limit/store';

/**
 * Issue #41 — núcleo do limitador de tentativas (sem dependência externa).
 * Relógio simulado; armazenamento em memória; nenhum acesso à rede.
 */
const SECRET = 'segredo-de-teste-do-limitador-com-32+caracteres';

function testConfig(overrides: Partial<RateLimitConfig> = {}): RateLimitConfig {
  return {
    ...loadRateLimitConfig({ RATE_LIMIT_MODE: 'enforce', RATE_LIMIT_KEY_SECRET: SECRET }, false),
    login: {
      ip: { max: 5, windowSeconds: 60 },
      ipFailures: { max: 4, windowSeconds: 120 },
      accountFailures: { max: 3, windowSeconds: 300 },
      accountCooldownSeconds: 30,
    },
    register: {
      ip: { max: 3, windowSeconds: 60 },
      ipDaily: { max: 5, windowSeconds: 86400 },
      email: { max: 2, windowSeconds: 3600 },
    },
    ...overrides,
  };
}

function setup(overrides: Partial<RateLimitConfig> = {}, store?: RateLimitStore) {
  let now = 1_800_000_000_000;
  const clock = () => now;
  const logger = { warn: vi.fn(), error: vi.fn() };
  const limiter = new RateLimiter(
    testConfig(overrides),
    store ?? new MemoryRateLimitStore(clock),
    clock,
    logger,
  );
  return { limiter, logger, advance: (seconds: number) => (now += seconds * 1000) };
}

const fakeRequest = (headers: Record<string, string>, remoteAddress = '203.0.113.9') =>
  ({ headers, socket: { remoteAddress } }) as unknown as Request;

describe('Configuração', () => {
  it('é desativada por padrão e usa os limites aprovados', () => {
    const config = loadRateLimitConfig({}, false);
    expect(config.mode).toBe('off');
    expect(config.login.ip).toEqual({ max: 60, windowSeconds: 300 });
    expect(config.login.ipFailures).toEqual({ max: 30, windowSeconds: 900 });
    expect(config.login.accountFailures).toEqual({ max: 10, windowSeconds: 900 });
    expect(config.login.accountCooldownSeconds).toBe(30);
    expect(config.register.ip).toEqual({ max: 40, windowSeconds: 600 });
    expect(config.register.ipDaily).toEqual({ max: 100, windowSeconds: 86400 });
    expect(config.register.email).toEqual({ max: 5, windowSeconds: 3600 });
    expect(config.timeoutMs).toBe(800);
  });

  it('exige segredo próprio (≥ 32 caracteres) quando ativado', () => {
    expect(() => loadRateLimitConfig({ RATE_LIMIT_MODE: 'log' }, false)).toThrow(
      /RATE_LIMIT_KEY_SECRET/,
    );
    expect(() =>
      loadRateLimitConfig({ RATE_LIMIT_MODE: 'enforce', RATE_LIMIT_KEY_SECRET: 'curto' }, false),
    ).toThrow(/32/);
  });

  it('recusa modo inválido, armazenamento desconhecido e limite não numérico', () => {
    expect(() => loadRateLimitConfig({ RATE_LIMIT_MODE: 'sim' }, false)).toThrow(/RATE_LIMIT_MODE/);
    expect(() => loadRateLimitConfig({ RATE_LIMIT_STORE: 'redis' }, false)).toThrow(
      /RATE_LIMIT_STORE/,
    );
    expect(() => loadRateLimitConfig({ RATE_LIMIT_LOGIN_IP_MAX: '0' }, false)).toThrow(
      /RATE_LIMIT_LOGIN_IP_MAX/,
    );
  });

  it('não permite ativar com armazenamento em memória em ambiente publicado', () => {
    // R1: em ambiente publicado não interrompe a API; o limitador fica desligado e sinalizado.
    const config = loadRateLimitConfig(
      { RATE_LIMIT_MODE: 'enforce', RATE_LIMIT_KEY_SECRET: SECRET },
      true,
    );
    expect(config.mode).toBe('off');
    expect(config.diagnostics.status).toBe('disabled_invalid_config');
    expect(config.diagnostics.problems).toEqual([
      expect.objectContaining({ variable: 'RATE_LIMIT_STORE', reason: 'unsafe_store' }),
    ]);
    expect(loadRateLimitConfig({}, true).mode).toBe('off');
  });

  it('isola os ambientes pelo prefixo das chaves e só confia no IP da Vercel na Vercel', () => {
    expect(loadRateLimitConfig({}, false).keyPrefix).toBe('mb:local:rl:');
    expect(loadRateLimitConfig({ VERCEL: '1', VERCEL_ENV: 'preview' }, true).keyPrefix).toBe(
      'mb:preview:rl:',
    );
    expect(loadRateLimitConfig({ VERCEL: '1', VERCEL_ENV: 'production' }, true).keyPrefix).toBe(
      'mb:production:rl:',
    );
    expect(loadRateLimitConfig({}, false).trustVercelHeader).toBe(false);
    expect(loadRateLimitConfig({ VERCEL: '1' }, true).trustVercelHeader).toBe(true);
  });

  it('aceita limites ajustados por variável de ambiente', () => {
    const config = loadRateLimitConfig(
      { RATE_LIMIT_REGISTER_IP_MAX: '80', RATE_LIMIT_REGISTER_IP_WINDOW_SECONDS: '900' },
      false,
    );
    expect(config.register.ip).toEqual({ max: 80, windowSeconds: 900 });
  });
});

describe('IP do cliente', () => {
  it('fora da Vercel ignora cabeçalhos (inclusive forjados) e usa o endereço da conexão', () => {
    const request = fakeRequest({
      'x-forwarded-for': '1.1.1.1',
      'x-real-ip': '2.2.2.2',
      'x-vercel-forwarded-for': '3.3.3.3',
    });
    expect(clientIp(request, false)).toBe('203.0.113.9');
  });

  it('na Vercel usa x-vercel-forwarded-for, e só se for um IP válido', () => {
    expect(clientIp(fakeRequest({ 'x-vercel-forwarded-for': '198.51.100.7' }), true)).toBe(
      '198.51.100.7',
    );
    expect(clientIp(fakeRequest({ 'x-vercel-forwarded-for': 'não-é-ip' }), true)).toBe(
      '203.0.113.9',
    );
    expect(clientIp(fakeRequest({ 'x-forwarded-for': '1.1.1.1' }), true)).toBe('203.0.113.9');
  });

  it('normaliza IPv4 mapeado e agrupa IPv6 pelo prefixo /64', () => {
    expect(normalizeIp('::ffff:192.0.2.10')).toBe('192.0.2.10');
    expect(normalizeIp('2001:db8:abcd:12:1::1')).toBe('2001:db8:abcd:12::/64');
    expect(normalizeIp('2001:0db8:abcd:0012:ffff:eeee:dddd:cccc')).toBe('2001:db8:abcd:12::/64');
    expect(normalizeIp('2001:db8::1')).toBe('2001:db8:0:0::/64');
  });
});

describe('Chaves protegidas por HMAC', () => {
  it('não contêm e-mail nem IP em texto e dependem do segredo e do ambiente', () => {
    const { limiter } = setup();
    const key = limiter.key('login-account-fail', 'jogadora@example.com');
    expect(key).toMatch(/^mb:local:rl:login-account-fail:[0-9a-f]{64}$/);
    expect(key).not.toContain('jogadora');
    const other = new RateLimiter(
      { ...testConfig(), keySecret: `${SECRET}-outro` },
      new MemoryRateLimitStore(),
    );
    expect(other.key('login-account-fail', 'jogadora@example.com')).not.toBe(key);
  });
});

describe('Login — limites por IP', () => {
  it('permite até o limite de tentativas, recusa a seguinte e libera após a janela', async () => {
    const { limiter, advance } = setup();
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      expect((await limiter.checkLoginRequest('198.51.100.1')).allowed).toBe(true);
    }
    const blocked = await limiter.checkLoginRequest('198.51.100.1');
    expect(blocked).toMatchObject({ allowed: false, bucket: 'login-ip' });
    expect(blocked.allowed === false && blocked.retryAfterSeconds).toBeGreaterThan(0);
    expect((await limiter.checkLoginRequest('198.51.100.2')).allowed).toBe(true);
    advance(61);
    expect((await limiter.checkLoginRequest('198.51.100.1')).allowed).toBe(true);
  });

  it('recusa um IP que acumulou falhas em várias contas (password spraying)', async () => {
    const { limiter } = setup();
    for (let account = 1; account <= 4; account += 1) {
      await limiter.recordLoginFailure('198.51.100.3', `conta${account}@example.com`);
    }
    expect(await limiter.checkLoginRequest('198.51.100.3')).toMatchObject({
      allowed: false,
      bucket: 'login-ip-fail',
    });
  });
});

describe('Login — falhas por conta, sem bloqueio rígido', () => {
  it('abaixo do limite de falhas, a conta não é afetada', async () => {
    const { limiter } = setup();
    await limiter.recordLoginFailure('198.51.100.4', 'alvo@example.com');
    await limiter.recordLoginFailure('198.51.100.5', 'alvo@example.com');
    expect((await limiter.checkLoginAccount('alvo@example.com')).allowed).toBe(true);
    expect((await limiter.checkLoginAccount('alvo@example.com')).allowed).toBe(true);
  });

  it('no limite, a conta passa a aceitar 1 tentativa a cada 30 s, vinda de qualquer IP', async () => {
    const { limiter, advance } = setup();
    for (const ip of ['198.51.100.10', '198.51.100.11', '198.51.100.12']) {
      await limiter.recordLoginFailure(ip, 'Alvo@Example.com');
    }
    expect((await limiter.checkLoginAccount('alvo@example.com')).allowed).toBe(true);
    const waiting = await limiter.checkLoginAccount('alvo@example.com');
    expect(waiting).toMatchObject({ allowed: false, bucket: 'login-account-cooldown' });
    expect(waiting.allowed === false && waiting.retryAfterSeconds).toBeLessThanOrEqual(30);
    expect((await limiter.checkLoginAccount('outra@example.com')).allowed).toBe(true);
    advance(31);
    expect((await limiter.checkLoginAccount('alvo@example.com')).allowed).toBe(true);
  });

  it('o login bem-sucedido zera as falhas e a espera da conta', async () => {
    const { limiter } = setup();
    for (let failure = 1; failure <= 3; failure += 1) {
      await limiter.recordLoginFailure('198.51.100.13', 'alvo@example.com');
    }
    await limiter.checkLoginAccount('alvo@example.com');
    await limiter.recordLoginSuccess('alvo@example.com');
    expect((await limiter.checkLoginAccount('alvo@example.com')).allowed).toBe(true);
    expect((await limiter.checkLoginAccount('alvo@example.com')).allowed).toBe(true);
  });

  it('a espera da conta termina com a janela de falhas', async () => {
    const { limiter, advance } = setup();
    for (let failure = 1; failure <= 3; failure += 1) {
      await limiter.recordLoginFailure('198.51.100.14', 'alvo@example.com');
    }
    advance(301);
    expect((await limiter.checkLoginAccount('alvo@example.com')).allowed).toBe(true);
    expect((await limiter.checkLoginAccount('alvo@example.com')).allowed).toBe(true);
  });
});

describe('Cadastro', () => {
  it('limita por IP na janela curta e na diária', async () => {
    const { limiter, advance } = setup();
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expect((await limiter.checkRegisterRequest('198.51.100.20')).allowed).toBe(true);
    }
    expect(await limiter.checkRegisterRequest('198.51.100.20')).toMatchObject({
      allowed: false,
      bucket: 'register-ip',
    });
    advance(61);
    expect((await limiter.checkRegisterRequest('198.51.100.20')).allowed).toBe(true);
    // 5 tentativas contabilizadas no dia: a próxima excede o limite diário.
    const daily = await limiter.checkRegisterRequest('198.51.100.20');
    expect(daily).toMatchObject({ allowed: false, bucket: 'register-ip-daily' });
  });

  it('limita tentativas repetidas com o mesmo e-mail', async () => {
    const { limiter } = setup();
    expect((await limiter.checkRegisterEmail('nova@example.com')).allowed).toBe(true);
    expect((await limiter.checkRegisterEmail(' NOVA@example.com ')).allowed).toBe(true);
    expect(await limiter.checkRegisterEmail('nova@example.com')).toMatchObject({
      allowed: false,
      bucket: 'register-email',
    });
  });
});

describe('Modos e falhas do armazenamento', () => {
  it('off não acessa o armazenamento', async () => {
    const store = { increment: vi.fn(), get: vi.fn(), reset: vi.fn(), incrementMetric: vi.fn() };
    const limiter = new RateLimiter({ ...testConfig(), mode: 'off' }, store);
    for (let attempt = 1; attempt <= 20; attempt += 1) {
      expect((await limiter.checkLoginRequest('198.51.100.30')).allowed).toBe(true);
    }
    await limiter.recordLoginFailure('198.51.100.30', 'a@example.com');
    expect(store.increment).not.toHaveBeenCalled();
    expect(store.get).not.toHaveBeenCalled();
  });

  it('log registra o que seria bloqueado, sem bloquear e sem dados pessoais', async () => {
    const { limiter, logger } = setup({ mode: 'log' });
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      expect((await limiter.checkLoginRequest('198.51.100.31')).allowed).toBe(true);
    }
    expect(limiter.metrics.simulatedBlocks).toBe(3);
    expect(limiter.metrics.blocked).toBe(0);
    const logged = JSON.stringify(logger.warn.mock.calls);
    expect(logged).toContain('bloqueio simulado');
    expect(logged).not.toContain('198.51.100.31');
  });

  it('fail-open: erro do armazenamento libera a requisição e registra só tipo e código', async () => {
    const failing: RateLimitStore = {
      increment: () =>
        Promise.reject(
          Object.assign(new Error('conexão recusada a 10.0.0.1 para alvo@example.com'), {
            name: 'StoreError',
            code: 'ECONNREFUSED',
          }),
        ),
      get: () => Promise.reject(new Error('falha')),
      reset: () => Promise.reject(new Error('falha')),
      incrementMetric: () => Promise.reject(new Error('falha')),
    };
    const { limiter, logger } = setup({}, failing);
    expect((await limiter.checkLoginRequest('198.51.100.32')).allowed).toBe(true);
    expect((await limiter.checkLoginAccount('alvo@example.com')).allowed).toBe(true);
    await limiter.recordLoginFailure('198.51.100.32', 'alvo@example.com');
    expect(limiter.metrics.storeFailures).toBeGreaterThan(0);
    const logged = JSON.stringify(logger.error.mock.calls);
    expect(logged).toContain('fail-open');
    expect(logged).toContain('ECONNREFUSED');
    expect(logged).not.toMatch(/alvo@example\.com|10\.0\.0\.1|198\.51\.100\.32/);
  });

  it('fail-open: armazenamento lento além do tempo limite libera a requisição', async () => {
    const slow: RateLimitStore = {
      increment: () => new Promise(() => undefined),
      get: () => new Promise(() => undefined),
      reset: () => new Promise(() => undefined),
      incrementMetric: () => new Promise(() => undefined),
    };
    const { limiter, logger } = setup({ timeoutMs: 20 }, slow);
    const started = Date.now();
    expect((await limiter.checkLoginRequest('198.51.100.33')).allowed).toBe(true);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(JSON.stringify(logger.error.mock.calls)).toContain('RateLimitTimeout');
  });
});

describe('Orçamento de tempo por requisição e disjuntor (tempo real)', () => {
  const sleepingStore = (delayMs: number, calls: { count: number }): RateLimitStore => {
    const wait = <T>(value: T) =>
      new Promise<T>((resolve) => {
        calls.count += 1;
        setTimeout(() => resolve(value), delayMs);
      });
    return {
      increment: () => wait({ count: 1, resetAt: Date.now() + 60_000 }),
      get: () => wait(null),
      reset: () => wait(undefined),
      incrementMetric: () => wait(undefined),
    };
  };

  it('um armazenamento lento não acumula esperas: a requisição inteira respeita um só orçamento', async () => {
    const calls = { count: 0 };
    const limiter = new RateLimiter(
      { ...testConfig(), timeoutMs: 300 },
      sleepingStore(5_000, calls),
      Date.now,
      { warn: vi.fn(), error: vi.fn() },
    );
    const budget = limiter.startBudget();
    const started = performance.now();
    await limiter.checkLoginRequest('198.51.100.40', budget);
    await limiter.checkLoginAccount('alvo@example.com', budget);
    await limiter.recordLoginFailure('198.51.100.40', 'alvo@example.com', budget);
    const elapsed = performance.now() - started;
    // Antes: até 800 ms por operação (5 operações). Agora: um único prazo para a requisição.
    expect(elapsed).toBeGreaterThanOrEqual(290);
    expect(elapsed).toBeLessThan(800);
    // Só as 2 operações paralelas da primeira verificação chegaram ao armazenamento.
    expect(calls.count).toBe(2);
    expect(limiter.metrics.skippedOperations).toBe(3);
  });

  it('operações independentes rodam em paralelo', async () => {
    const calls = { count: 0 };
    const limiter = new RateLimiter(
      { ...testConfig(), timeoutMs: 2_000 },
      sleepingStore(200, calls),
    );
    const started = performance.now();
    await limiter.checkRegisterRequest('198.51.100.41');
    expect(calls.count).toBe(2);
    expect(performance.now() - started).toBeLessThan(380);
  });

  it('disjuntor: após uma falha, a instância pula o armazenamento e volta depois do intervalo', async () => {
    let real = 0;
    const store = {
      increment: vi.fn(() =>
        Promise.reject(Object.assign(new Error('down'), { code: 'ECONNRESET' })),
      ),
      get: vi.fn(() => Promise.reject(new Error('down'))),
      reset: vi.fn(() => Promise.reject(new Error('down'))),
      incrementMetric: vi.fn(() => Promise.reject(new Error('down'))),
    };
    const logger = { warn: vi.fn(), error: vi.fn() };
    const limiter = new RateLimiter(
      { ...testConfig(), circuitOpenSeconds: 10 },
      store,
      Date.now,
      logger,
      () => real,
    );
    expect((await limiter.checkRegisterRequest('198.51.100.42')).allowed).toBe(true);
    const callsAfterFailure = store.increment.mock.calls.length;
    // R2: uma linha da falha (store_failure) e uma da abertura do disjuntor (circuit_open).
    expect(logger.error).toHaveBeenCalledTimes(2);
    real += 9_000;
    expect((await limiter.checkRegisterRequest('198.51.100.42')).allowed).toBe(true);
    expect(store.increment.mock.calls.length).toBe(callsAfterFailure);
    real += 2_000;
    await limiter.checkRegisterRequest('198.51.100.42');
    expect(store.increment.mock.calls.length).toBeGreaterThan(callsAfterFailure);
  });
});
