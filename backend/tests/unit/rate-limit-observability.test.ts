import { describe, expect, it, vi } from 'vitest';
import {
  RATE_LIMIT_METRICS_RETENTION_DAYS,
  loadRateLimitConfig,
  reportRateLimitConfig,
  type RateLimitConfig,
} from '../../src/security/rate-limit/config';
import { RateLimiter, latencyBand, metricsDay } from '../../src/security/rate-limit/limiter';
import { MemoryRateLimitStore, type RateLimitStore } from '../../src/security/rate-limit/store';

/**
 * Issue #41, risco R2 — eventos estruturados e métricas agregadas por dia, sem dados pessoais.
 * Relógio simulado e armazenamento em memória; nenhum acesso à rede.
 */
const SECRET = 'segredo-de-teste-do-limitador-com-32+caracteres';
const EMAIL = 'Detetive.Observado@Example.com';
const IP = '198.51.100.77';
const START = Date.parse('2026-11-30T12:00:00Z');
const DAY_KEY = 'mb:local:rl:metrics:2026-11-30';
const RETENTION_SECONDS = RATE_LIMIT_METRICS_RETENTION_DAYS * 24 * 60 * 60;

function setup(overrides: Partial<RateLimitConfig> = {}, customStore?: RateLimitStore) {
  let now = START;
  let real = 0;
  const clock = () => now;
  const store = new MemoryRateLimitStore(clock);
  const used = customStore ?? store;
  const spy = vi.spyOn(used, 'incrementMetric');
  const logger = { warn: vi.fn(), error: vi.fn() };
  const config: RateLimitConfig = {
    ...loadRateLimitConfig({ RATE_LIMIT_MODE: 'enforce', RATE_LIMIT_KEY_SECRET: SECRET }, false),
    register: {
      ip: { max: 1, windowSeconds: 600 },
      ipDaily: { max: 100, windowSeconds: 86400 },
      email: { max: 5, windowSeconds: 3600 },
    },
    ...overrides,
  };
  const limiter = new RateLimiter(config, used, clock, logger, () => real);
  const lines = () =>
    [...logger.warn.mock.calls, ...logger.error.mock.calls].map((call) => call.join(' '));
  return {
    limiter,
    store,
    spy,
    logger,
    lines,
    advance: (ms: number) => (now += ms),
    advanceReal: (ms: number) => (real += ms),
  };
}

function expectNoPersonalData(lines: string[], limiter: RateLimiter) {
  const digest = limiter.key('register-ip', IP).split(':').pop()!;
  for (const line of lines) {
    expect(line).not.toContain(IP);
    expect(line.toLowerCase()).not.toContain(EMAIL.toLowerCase());
    expect(line).not.toContain(SECRET);
    expect(line).not.toContain(digest);
  }
}

describe('R2 — eventos estruturados', () => {
  it('bloqueio real: linha JSON com evento, modo e contador; +1 no hash diário com retenção', async () => {
    const { limiter, store, spy, lines } = setup();
    await limiter.checkRegisterRequest(IP);
    const decision = await limiter.checkRegisterRequest(IP);
    expect(decision.allowed).toBe(false);

    const [line] = lines();
    expect(line.startsWith('[ratelimit] tentativa recusada: ')).toBe(true);
    const payload = JSON.parse(line.slice(line.indexOf('{')));
    expect(payload).toEqual({
      event: 'block',
      mode: 'enforce',
      bucket: 'register-ip',
      retryAfterSeconds: 600,
    });
    expect(store.readMetrics(DAY_KEY)).toEqual({
      fields: { 'block:register-ip': 1 },
      expiresAt: START + RETENTION_SECONDS * 1000,
    });
    expect(spy).toHaveBeenCalledWith(DAY_KEY, 'block:register-ip', RETENTION_SECONDS);
    expectNoPersonalData(lines(), limiter);
  });

  it('modo log: evento simulated_block, sem bloquear, e a expiração só é definida uma vez por dia', async () => {
    const { limiter, store, spy, lines, advance } = setup({ mode: 'log' });
    for (let attempt = 0; attempt < 4; attempt += 1) {
      expect((await limiter.checkRegisterRequest(IP)).allowed).toBe(true);
    }
    expect(store.readMetrics(DAY_KEY)?.fields).toEqual({ 'simulated_block:register-ip': 3 });
    expect(spy.mock.calls.map((call) => call[2])).toEqual([
      RETENTION_SECONDS,
      undefined,
      undefined,
    ]);
    for (const line of lines())
      expect(JSON.parse(line.slice(line.indexOf('{'))).event).toBe('simulated_block');

    // Novo dia (UTC): novo hash, com nova expiração.
    advance(24 * 60 * 60 * 1000);
    await limiter.checkRegisterRequest(IP);
    await limiter.checkRegisterRequest(IP);
    expect(spy).toHaveBeenLastCalledWith(
      'mb:local:rl:metrics:2026-12-01',
      'simulated_block:register-ip',
      RETENTION_SECONDS,
    );
    expectNoPersonalData(lines(), limiter);
  });

  it('RATE_LIMIT_METRICS=off: só o log, nenhuma escrita extra', async () => {
    const { limiter, spy, lines } = setup({ metrics: 'off' });
    await limiter.checkRegisterRequest(IP);
    await limiter.checkRegisterRequest(IP);
    await limiter.finishRequest('register', limiter.startBudget());
    expect(spy).not.toHaveBeenCalled();
    expect(lines()).toHaveLength(1);
  });

  it('falha do armazenamento: store_failure e circuit_open só no log (não no próprio armazenamento)', async () => {
    const failing: RateLimitStore = {
      increment: () =>
        Promise.reject(Object.assign(new Error(`falha ${IP}`), { code: 'ECONNRESET' })),
      get: () => Promise.reject(new Error('down')),
      reset: () => Promise.reject(new Error('down')),
      incrementMetric: () => Promise.reject(new Error('down')),
    };
    const { limiter, spy, logger, lines, advanceReal } = setup({ metrics: 'full' }, failing);
    expect((await limiter.checkRegisterRequest(IP)).allowed).toBe(true);
    const events = lines().map((line) => JSON.parse(line.slice(line.indexOf('{'))).event);
    expect(events).toEqual(['store_failure', 'circuit_open']);
    expect(logger.error).toHaveBeenCalledTimes(2);
    expect(limiter.metrics.circuitOpenings).toBe(1);

    // Disjuntor aberto: nada é tentado, nada é registrado de novo.
    await limiter.checkRegisterRequest(IP);
    expect(logger.error).toHaveBeenCalledTimes(2);
    // Depois do intervalo, nova falha: nova abertura registrada.
    advanceReal(limiter.config.circuitOpenSeconds * 1000 + 1);
    await limiter.checkRegisterRequest(IP);
    expect(limiter.metrics.circuitOpenings).toBe(2);
    expect(spy).not.toHaveBeenCalled();
    expectNoPersonalData(lines(), limiter);
    for (const line of lines()) expect(line).not.toContain('falha');
  });
});

describe('R2 — latência do limitador (RATE_LIMIT_METRICS=full)', () => {
  it('faixas provisórias', () => {
    expect(latencyBand(0, 800)).toBe('le50');
    expect(latencyBand(50, 800)).toBe('le50');
    expect(latencyBand(51, 800)).toBe('le200');
    expect(latencyBand(200, 800)).toBe('le200');
    expect(latencyBand(799, 800)).toBe('lt800');
    expect(latencyBand(800, 800)).toBe('budget_exhausted');
    expect(metricsDay(Date.parse('2026-11-30T23:59:59Z'))).toBe('2026-11-30');
  });

  it('soma o tempo das etapas do limitador e registra a faixa no fim da requisição', async () => {
    let real = 0;
    const slow = new MemoryRateLimitStore(() => START);
    const increment = slow.increment.bind(slow);
    slow.increment = async (key, windowMs) => {
      real += 70; // cada operação avança o relógio real simulado em 70 ms
      return increment(key, windowMs);
    };
    const logger = { warn: vi.fn(), error: vi.fn() };
    const limiter = new RateLimiter(
      {
        ...loadRateLimitConfig({ RATE_LIMIT_MODE: 'log', RATE_LIMIT_KEY_SECRET: SECRET }, false),
        metrics: 'full',
      },
      slow,
      () => START,
      logger,
      () => real,
    );
    const budget = limiter.startBudget();
    await limiter.checkRegisterRequest(IP, budget);
    await limiter.checkRegisterEmail(EMAIL, budget);
    // 3 operações × 70 ms no relógio simulado (as 2 do IP, iniciadas juntas, avançam o relógio
    // cada uma). Em produção, operações paralelas reais contam pelo tempo de parede da etapa.
    expect(budget.limiterMs).toBe(210);
    await limiter.finishRequest('register', budget);
    expect(slow.readMetrics(DAY_KEY)?.fields).toEqual({ 'requests:register:lt800': 1 });

    const failedBudget = { ...limiter.startBudget(), failed: true };
    await limiter.finishRequest('login', failedBudget);
    // Requisição com falha anterior: a escrita é pulada (a falha já está no log).
    expect(slow.readMetrics(DAY_KEY)?.fields).toEqual({ 'requests:register:lt800': 1 });
  });

  it('com métricas em events, o fim da requisição não escreve nada', async () => {
    const { limiter, spy } = setup({ metrics: 'events' });
    await limiter.finishRequest('login', limiter.startBudget());
    expect(spy).not.toHaveBeenCalled();
  });

  it('RATE_LIMIT_METRICS: padrão events; aceita off e full; fora de ambiente publicado recusa outros valores', () => {
    const base = { RATE_LIMIT_MODE: 'log', RATE_LIMIT_KEY_SECRET: SECRET };
    expect(loadRateLimitConfig(base, false).metrics).toBe('events');
    expect(loadRateLimitConfig({ ...base, RATE_LIMIT_METRICS: 'FULL' }, false).metrics).toBe(
      'full',
    );
    expect(loadRateLimitConfig({ ...base, RATE_LIMIT_METRICS: 'off' }, false).metrics).toBe('off');
    expect(() => loadRateLimitConfig({ ...base, RATE_LIMIT_METRICS: 'sim' }, false)).toThrow(
      /RATE_LIMIT_METRICS/,
    );
  });
});

describe('Integração R1 + R2', () => {
  const READY = {
    VERCEL: '1',
    VERCEL_ENV: 'production',
    RATE_LIMIT_STORE: 'upstash',
    RATE_LIMIT_KEY_SECRET: 'segredo-ficticio-SENSIVEL-com-mais-de-32-caracteres',
    UPSTASH_REDIS_REST_URL: 'https://banco-ficticio-SENSIVEL.upstash.io',
    UPSTASH_REDIS_REST_TOKEN: 'token-ficticio-SENSIVEL',
  };

  it('RATE_LIMIT_METRICS inválida em ambiente publicado: não derruba a API, vale events e é sinalizada', () => {
    const active = loadRateLimitConfig(
      { ...READY, RATE_LIMIT_MODE: 'enforce', RATE_LIMIT_METRICS: 'completo-SENSIVEL' },
      true,
    );
    expect(active.mode).toBe('enforce');
    expect(active.metrics).toBe('events');
    expect(active.diagnostics.status).toBe('active_with_defaults');
    expect(active.diagnostics.problems).toEqual([
      expect.objectContaining({ variable: 'RATE_LIMIT_METRICS', reason: 'invalid_value' }),
    ]);
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    reportRateLimitConfig(active, logger);
    const line = logger.error.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(line).toContain('"variable":"RATE_LIMIT_METRICS"');
    expect(line).toContain('"metrics":"events"');
    expect(line).toContain('"effectiveMode":"enforce"');
    expect(line).not.toMatch(/SENSIVEL|upstash\.io/);

    // Com o limitador desligado, o mesmo erro não muda nada além do aviso.
    const off = loadRateLimitConfig({ ...READY, RATE_LIMIT_METRICS: 'x' }, true);
    expect(off.mode).toBe('off');
    expect(off.diagnostics.status).toBe('off');
  });

  it('modo efetivo manda: com o limitador desligado (off ou configuração inválida), métricas não escrevem nada', async () => {
    for (const source of [
      { ...READY, RATE_LIMIT_MODE: 'off', RATE_LIMIT_METRICS: 'full' },
      { ...READY, RATE_LIMIT_MODE: 'enforcee', RATE_LIMIT_METRICS: 'full' },
      {
        ...READY,
        RATE_LIMIT_MODE: 'enforce',
        RATE_LIMIT_KEY_SECRET: 'curto',
        RATE_LIMIT_METRICS: 'full',
      },
    ]) {
      const config = loadRateLimitConfig(source, true);
      expect(config.mode).toBe('off');
      const store = new MemoryRateLimitStore();
      const spy = vi.spyOn(store, 'incrementMetric');
      const limiter = new RateLimiter(config, store);
      for (let attempt = 0; attempt < 5; attempt += 1) {
        expect((await limiter.checkRegisterRequest(IP)).allowed).toBe(true);
      }
      await limiter.finishRequest('register', limiter.startBudget());
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it('falha ao gravar métricas nunca bloqueia indevidamente (fail-open)', async () => {
    const store = new MemoryRateLimitStore(() => START);
    store.incrementMetric = () => Promise.reject(new Error('métricas indisponíveis'));
    const logger = { warn: vi.fn(), error: vi.fn() };
    const config: RateLimitConfig = {
      ...loadRateLimitConfig({ RATE_LIMIT_MODE: 'log', RATE_LIMIT_KEY_SECRET: SECRET }, false),
      metrics: 'full',
      register: {
        ip: { max: 1, windowSeconds: 600 },
        ipDaily: { max: 100, windowSeconds: 86400 },
        email: { max: 5, windowSeconds: 3600 },
      },
    };
    // Modo log: acima do limite, a gravação do evento falha e a requisição segue.
    const logLimiter = new RateLimiter(config, store, () => START, logger);
    await logLimiter.checkRegisterRequest(IP);
    expect((await logLimiter.checkRegisterRequest(IP)).allowed).toBe(true);

    // Modo enforce: a falha de métricas no fim de uma requisição permitida não gera 429 depois.
    const failingMetrics = new MemoryRateLimitStore(() => START);
    failingMetrics.incrementMetric = () => Promise.reject(new Error('métricas indisponíveis'));
    const enforcing = new RateLimiter(
      { ...config, mode: 'enforce' },
      failingMetrics,
      () => START,
      logger,
    );
    const budget = enforcing.startBudget();
    expect((await enforcing.checkRegisterRequest('198.51.100.1', budget)).allowed).toBe(true);
    await enforcing.finishRequest('register', budget); // falha aqui
    // Requisições seguintes de outros IPs continuam aceitas (disjuntor aberto = fail-open).
    for (const other of ['198.51.100.2', '198.51.100.3', '198.51.100.4']) {
      expect((await enforcing.checkRegisterRequest(other)).allowed).toBe(true);
    }
    expect(enforcing.metrics.blocked).toBe(0);
    expect(enforcing.metrics.storeFailures).toBe(1);
  });

  it('gravação de métricas lenta respeita o orçamento total da requisição (tempo real)', async () => {
    const store = new MemoryRateLimitStore();
    store.incrementMetric = () => new Promise(() => undefined); // nunca responde
    const config: RateLimitConfig = {
      ...loadRateLimitConfig({ RATE_LIMIT_MODE: 'enforce', RATE_LIMIT_KEY_SECRET: SECRET }, false),
      metrics: 'full',
      timeoutMs: 60,
      register: {
        ip: { max: 1, windowSeconds: 600 },
        ipDaily: { max: 100, windowSeconds: 86400 },
        email: { max: 5, windowSeconds: 3600 },
      },
    };
    const limiter = new RateLimiter(config, store, Date.now, { warn: vi.fn(), error: vi.fn() });
    await limiter.checkRegisterRequest(IP);
    const started = performance.now();
    const budget = limiter.startBudget();
    const decision = await limiter.checkRegisterRequest(IP, budget); // bloqueio + evento que trava
    await limiter.checkRegisterEmail(EMAIL, budget);
    await limiter.finishRequest('register', budget);
    const elapsed = performance.now() - started;
    expect(decision.allowed).toBe(false); // o bloqueio real não depende da métrica
    expect(elapsed).toBeLessThan(60 + 150);
    expect(budget.failed).toBe(true);
  });

  it('expiração de 30 dias: se a expiração falhar, a próxima escrita tenta de novo', async () => {
    const store = new MemoryRateLimitStore(() => START);
    const calls: Array<number | undefined> = [];
    let failNextTtl = true;
    const original = store.incrementMetric.bind(store);
    store.incrementMetric = async (key, field, ttl) => {
      calls.push(ttl);
      if (ttl !== undefined && failNextTtl) {
        failNextTtl = false;
        await original(key, field); // HINCRBY gravou, EXPIRE falhou
        throw new Error('expire falhou');
      }
      return original(key, field, ttl);
    };
    let real = 0;
    const limiter = new RateLimiter(
      {
        ...loadRateLimitConfig({ RATE_LIMIT_MODE: 'log', RATE_LIMIT_KEY_SECRET: SECRET }, false),
        metrics: 'full',
      },
      store,
      () => START,
      { warn: vi.fn(), error: vi.fn() },
      () => real,
    );
    await limiter.finishRequest('login', limiter.startBudget());
    real += limiter.config.circuitOpenSeconds * 1000 + 1; // disjuntor fecha
    await limiter.finishRequest('login', limiter.startBudget());
    await limiter.finishRequest('login', limiter.startBudget());
    expect(calls).toEqual([RETENTION_SECONDS, RETENTION_SECONDS, undefined]);
    expect(store.readMetrics(DAY_KEY)?.expiresAt).toBe(START + RETENTION_SECONDS * 1000);
  });
});
