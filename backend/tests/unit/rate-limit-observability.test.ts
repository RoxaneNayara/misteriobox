import { describe, expect, it, vi } from 'vitest';
import {
  RATE_LIMIT_METRICS_RETENTION_DAYS,
  loadRateLimitConfig,
  reportRateLimitConfig,
  type RateLimitConfig,
} from '../../src/security/rate-limit/config';
import {
  RateLimiter,
  TELEMETRY_TIMEOUT_MS,
  latencyBand,
  metricsDay,
} from '../../src/security/rate-limit/limiter';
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
});

/**
 * Telemetria separada da proteção (revisão do #49): uma falha exclusiva das métricas (HINCRBY ou o
 * script com EXPIRE) não abre o disjuntor, não marca a requisição como falha e não muda decisões.
 */
describe('R2 — falhas de telemetria isoladas da proteção principal', () => {
  const LIMITED = {
    register: {
      ip: { max: 1, windowSeconds: 600 },
      ipDaily: { max: 100, windowSeconds: 86400 },
      email: { max: 5, windowSeconds: 3600 },
    },
  };

  /** Contadores em memória funcionando; métricas falham conforme `fail` (null = sucesso). */
  function telemetryFailing(fail: (ttl: number | undefined) => 'reject' | 'hang' | 'lost' | null) {
    let real = 0;
    const store = new MemoryRateLimitStore(() => START);
    const increment = vi.spyOn(store, 'increment');
    const original = store.incrementMetric.bind(store);
    const metricCalls: Array<number | undefined> = [];
    store.incrementMetric = async (key, field, ttl) => {
      metricCalls.push(ttl);
      const mode = fail(ttl);
      if (mode === 'reject') {
        throw Object.assign(new Error(`HINCRBY recusado ${IP} ${EMAIL} token-SENSIVEL`), {
          name: 'UpstashError',
        });
      }
      if (mode === 'hang') return new Promise<void>(() => undefined);
      await original(key, field, ttl);
      // 'lost': o script executou no Redis, mas a resposta se perdeu (falha de rede).
      if (mode === 'lost') throw Object.assign(new Error('fetch failed'), { name: 'TypeError' });
    };
    const logger = { warn: vi.fn(), error: vi.fn() };
    const limiter = (overrides: Partial<RateLimitConfig> = {}) =>
      new RateLimiter(
        {
          ...loadRateLimitConfig(
            { RATE_LIMIT_MODE: 'enforce', RATE_LIMIT_KEY_SECRET: SECRET },
            false,
          ),
          metrics: 'full',
          ...LIMITED,
          ...overrides,
        },
        store,
        () => START,
        logger,
        () => real,
      );
    const lines = () =>
      [...logger.warn.mock.calls, ...logger.error.mock.calls].map((call) => call.join(' '));
    return {
      store,
      increment,
      metricCalls,
      logger,
      lines,
      limiter,
      advanceReal: (ms: number) => (real += ms),
    };
  }

  it('falha em HINCRBY: disjuntor fechado, nenhuma falha essencial e a próxima tentativa passa pelo limitador', async () => {
    const t = telemetryFailing((ttl) => (ttl === undefined ? 'reject' : null));
    const limiter = t.limiter();
    // 1ª: permitida; a métrica do fim da requisição grava com TTL (sucesso).
    let budget = limiter.startBudget();
    expect((await limiter.checkRegisterRequest(IP, budget)).allowed).toBe(true);
    await limiter.finishRequest('register', budget);
    // 2ª: acima do limite → bloqueio; a métrica do bloqueio (HINCRBY, sem TTL) falha.
    budget = limiter.startBudget();
    const blocked = await limiter.checkRegisterRequest(IP, budget);
    expect(blocked.allowed).toBe(false);
    expect(budget.failed).toBe(false);
    expect(limiter.metrics.telemetryFailures).toBe(1);
    expect(limiter.metrics.storeFailures).toBe(0);
    expect(limiter.metrics.circuitOpenings).toBe(0);

    // Próxima tentativa: o armazenamento essencial é consultado (sem disjuntor) e a decisão vale.
    const before = t.increment.mock.calls.length;
    const again = await limiter.checkRegisterRequest(IP);
    expect(t.increment.mock.calls.length).toBe(before + 2);
    expect(again.allowed).toBe(false);
    // Outro IP continua aceito normalmente.
    expect((await limiter.checkRegisterRequest('198.51.100.200')).allowed).toBe(true);
    expect(limiter.metrics.skippedOperations).toBe(0);
  });

  it('falha no script com EXPIRE (1ª escrita do dia): proteção intacta e a próxima escrita pede a expiração de novo', async () => {
    let first = true;
    const t = telemetryFailing((ttl) => {
      if (ttl !== undefined && first) {
        first = false;
        return 'reject';
      }
      return null;
    });
    const limiter = t.limiter({ mode: 'log' });
    await limiter.checkRegisterRequest(IP);
    expect((await limiter.checkRegisterRequest(IP)).allowed).toBe(true); // simulado; escrita falha
    expect((await limiter.checkRegisterRequest(IP)).allowed).toBe(true); // nova escrita, com TTL
    expect((await limiter.checkRegisterRequest(IP)).allowed).toBe(true); // TTL já definido
    expect(t.metricCalls).toEqual([RETENTION_SECONDS, RETENTION_SECONDS, undefined]);
    expect(t.store.readMetrics(DAY_KEY)).toEqual({
      fields: { 'simulated_block:register-ip': 2 },
      expiresAt: START + RETENTION_SECONDS * 1000,
    });
    expect(limiter.metrics.storeFailures).toBe(0);
  });

  it('resposta perdida depois de executar o script: a expiração é pedida de novo e fica definida', async () => {
    let first = true;
    const t = telemetryFailing((ttl) => {
      if (ttl !== undefined && first) {
        first = false;
        return 'lost';
      }
      return null;
    });
    const limiter = t.limiter({ mode: 'log' });
    await limiter.finishRequest('login', limiter.startBudget());
    await limiter.finishRequest('login', limiter.startBudget());
    await limiter.finishRequest('login', limiter.startBudget());
    expect(t.metricCalls).toEqual([RETENTION_SECONDS, RETENTION_SECONDS, undefined]);
    expect(t.store.readMetrics(DAY_KEY)?.expiresAt).toBe(START + RETENTION_SECONDS * 1000);
    expect(limiter.metrics.telemetryFailures).toBe(1);
  });

  it('log seguro e limitado: uma linha telemetry_failure por minuto por instância, sem dados pessoais', async () => {
    const t = telemetryFailing(() => 'reject');
    const limiter = t.limiter({ mode: 'log' });
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await limiter.finishRequest('login', limiter.startBudget());
    }
    expect(limiter.metrics.telemetryFailures).toBe(5);
    let telemetry = t.lines().filter((line) => line.includes('telemetry_failure'));
    expect(telemetry).toHaveLength(1);
    expect(JSON.parse(telemetry[0].slice(telemetry[0].indexOf('{')))).toEqual({
      event: 'telemetry_failure',
      mode: 'log',
      name: 'UpstashError',
      telemetryFailures: 1,
    });
    t.advanceReal(60_000);
    await limiter.finishRequest('login', limiter.startBudget());
    telemetry = t.lines().filter((line) => line.includes('telemetry_failure'));
    expect(telemetry).toHaveLength(2);
    expect(telemetry[1]).toContain('"telemetryFailures":6');
    // Nenhuma linha de falha essencial nem de disjuntor; nada de IP, e-mail ou credenciais.
    expect(t.lines().some((line) => /store_failure|circuit_open/.test(line))).toBe(false);
    for (const line of t.lines())
      expect(line).not.toMatch(/198\.51|detetive|SENSIVEL|HINCRBY recusado/i);
  });
});

describe('R2 — orçamento de tempo com telemetria lenta (tempo real)', () => {
  it('a gravação lenta é cortada em TELEMETRY_TIMEOUT_MS, sem marcar falha e sem pular as operações seguintes', async () => {
    const store = new MemoryRateLimitStore();
    store.incrementMetric = () => new Promise(() => undefined); // nunca responde
    const increment = vi.spyOn(store, 'increment');
    const limiter = new RateLimiter(
      {
        ...loadRateLimitConfig(
          { RATE_LIMIT_MODE: 'enforce', RATE_LIMIT_KEY_SECRET: SECRET },
          false,
        ),
        metrics: 'full',
        timeoutMs: 800,
        register: {
          ip: { max: 1, windowSeconds: 600 },
          ipDaily: { max: 100, windowSeconds: 86400 },
          email: { max: 5, windowSeconds: 3600 },
        },
      },
      store,
      Date.now,
      { warn: vi.fn(), error: vi.fn() },
    );
    await limiter.checkRegisterRequest(IP);
    const budget = limiter.startBudget();
    const started = performance.now();
    const decision = await limiter.checkRegisterRequest(IP, budget); // bloqueio + métrica travada
    const afterBlock = performance.now() - started;
    expect(decision.allowed).toBe(false);
    expect(afterBlock).toBeGreaterThanOrEqual(TELEMETRY_TIMEOUT_MS - 20);
    expect(afterBlock).toBeLessThan(TELEMETRY_TIMEOUT_MS + 150);
    expect(budget.failed).toBe(false);
    // A operação essencial seguinte da mesma requisição ainda é executada.
    const callsBefore = increment.mock.calls.length;
    await limiter.checkRegisterEmail(EMAIL, budget);
    expect(increment.mock.calls.length).toBe(callsBefore + 1);
    expect(limiter.metrics.telemetryFailures).toBe(1);
    expect(limiter.metrics.storeFailures).toBe(0);
  });

  it('com orçamento menor que TELEMETRY_TIMEOUT_MS, vale o orçamento', async () => {
    const store = new MemoryRateLimitStore();
    store.incrementMetric = () => new Promise(() => undefined);
    const limiter = new RateLimiter(
      {
        ...loadRateLimitConfig({ RATE_LIMIT_MODE: 'log', RATE_LIMIT_KEY_SECRET: SECRET }, false),
        metrics: 'full',
        timeoutMs: 40,
      },
      store,
      Date.now,
      { warn: vi.fn(), error: vi.fn() },
    );
    const started = performance.now();
    await limiter.finishRequest('login', limiter.startBudget());
    expect(performance.now() - started).toBeLessThan(40 + 150);
  });
});
