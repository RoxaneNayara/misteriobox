import { randomBytes } from 'node:crypto';
import { Redis } from '@upstash/redis';
import type { Express } from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { connectDatabase, disconnectDatabase } from '../../src/database/connection';
import { seedDatabase } from '../../src/database/seed';
import { currentRateLimiter, setRateLimiter } from '../../src/security/rate-limit';
import { loadRateLimitConfig, type RateLimitConfig } from '../../src/security/rate-limit/config';
import { RateLimiter } from '../../src/security/rate-limit/limiter';
import {
  GET_SCRIPT,
  INCREMENT_SCRIPT,
  METRIC_WITH_TTL_SCRIPT,
  UpstashRateLimitStore,
  type RedisScriptClient,
} from '../../src/security/rate-limit/upstash-store';

/**
 * Issue #41, etapa 2 — adaptador Upstash contra **Redis real**, através do emulador da API REST
 * do Upstash (`serverless-redis-http`), com o mesmo cliente HTTP usado em produção.
 *
 * Executado no CI (serviços `redis` e `serverless-redis-http`). Sem as variáveis
 * RATE_LIMIT_TEST_UPSTASH_URL/TOKEN (ex.: máquina local sem Redis), o arquivo é ignorado.
 * Nenhum banco de produção ou recurso externo é usado. As chaves usam um prefixo exclusivo desta
 * execução e são removidas ao final.
 */
const URL = process.env.RATE_LIMIT_TEST_UPSTASH_URL;
const TOKEN = process.env.RATE_LIMIT_TEST_UPSTASH_TOKEN;
// No CI estes testes são obrigatórios: sem o emulador, a execução falha em vez de ignorá-los.
if (process.env.CI && (!URL || !TOKEN)) {
  throw new Error(
    'CI sem RATE_LIMIT_TEST_UPSTASH_URL/TOKEN: os testes com Redis real não podem ser ignorados.',
  );
}
const SECRET = 'segredo-de-teste-do-limitador-com-32+caracteres';
const PASSWORD = 'Detetive2026';
const GENERIC = 'Muitas tentativas. Aguarde alguns minutos e tente novamente.';
const RUN = `ci-${randomBytes(4).toString('hex')}`;
const PREFIX = `mb:${RUN}:rl:`;

/** Comando bruto na API REST (somente para inspeção e limpeza no teste). */
async function raw<T = unknown>(command: Array<string | number>): Promise<T> {
  const response = await fetch(URL!, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(command),
  });
  const body = (await response.json()) as { result?: T; error?: string };
  if (body.error) throw new Error(body.error);
  return body.result as T;
}

async function keysWith(prefix: string): Promise<string[]> {
  const found: string[] = [];
  let cursor = '0';
  do {
    const [next, keys] = await raw<[string, string[]]>([
      'SCAN',
      cursor,
      'MATCH',
      `${prefix}*`,
      'COUNT',
      1000,
    ]);
    found.push(...keys);
    cursor = String(next);
  } while (cursor !== '0');
  return found;
}

/**
 * Cliente real com contagem de comandos pelo **modelo de contagem** (EVAL + comandos internos de
 * cada ramo do script, e DEL). Estimativa verificada contra o Redis real; não é a medição do
 * faturamento do Upstash, que só existe no serviço gerenciado.
 */
function countingClient() {
  const client = new Redis({
    url: URL!,
    token: TOKEN!,
    retry: false,
    enableTelemetry: false,
    automaticDeserialization: false,
  }) as unknown as RedisScriptClient;
  const usage = { commands: 0, scripts: 0 };
  const counted: RedisScriptClient = {
    async eval(script, keys, args) {
      const result = await client.eval(script, keys, args);
      usage.scripts += 1;
      if (script === INCREMENT_SCRIPT)
        usage.commands += 3; // EVAL + INCR + (PEXPIRE ou PTTL)
      else if (script === METRIC_WITH_TTL_SCRIPT)
        usage.commands += 3; // EVAL + HINCRBY + EXPIRE
      else if (script === GET_SCRIPT) usage.commands += result === null ? 2 : 3; // EVAL + GET (+ PTTL)
      return result as never;
    },
    async del(...keys) {
      usage.commands += 1;
      return client.del(...keys);
    },
    async hincrby(key, field, increment) {
      usage.commands += 1;
      return client.hincrby(key, field, increment);
    },
  };
  return { client: counted, usage };
}

function config(overrides: Partial<RateLimitConfig> = {}): RateLimitConfig {
  return {
    ...loadRateLimitConfig(
      {
        RATE_LIMIT_MODE: 'enforce',
        RATE_LIMIT_KEY_SECRET: SECRET,
        RATE_LIMIT_STORE: 'upstash',
        UPSTASH_REDIS_REST_URL: URL,
        UPSTASH_REDIS_REST_TOKEN: TOKEN,
      },
      false,
    ),
    keyPrefix: PREFIX,
    // Os testes 1–10 e a contagem de comandos medem só os contadores; as métricas (R2) têm teste próprio.
    metrics: 'off',
    trustVercelHeader: true,
    login: {
      ip: { max: 20, windowSeconds: 60 },
      ipFailures: { max: 6, windowSeconds: 600 },
      accountFailures: { max: 3, windowSeconds: 600 },
      accountCooldownSeconds: 30,
    },
    register: {
      ip: { max: 4, windowSeconds: 600 },
      ipDaily: { max: 100, windowSeconds: 86400 },
      email: { max: 2, windowSeconds: 3600 },
    },
    ...overrides,
  };
}

const quietLogger = () => ({ warn: vi.fn(), error: vi.fn() });

describe.skipIf(!URL || !TOKEN)('Limitador com Upstash Redis real (emulador REST)', () => {
  let app: Express;
  let sequence = 0;
  const original = currentRateLimiter();
  const uniqueEmail = () => `redis${(sequence += 1)}.${RUN}@example.com`;
  const fromIp = (ip: string) => ({ 'x-vercel-forwarded-for': ip });
  const install = (overrides: Partial<RateLimitConfig> = {}) => {
    const { client, usage } = countingClient();
    const limiter = new RateLimiter(
      config(overrides),
      new UpstashRateLimitStore(client),
      Date.now,
      quietLogger(),
    );
    setRateLimiter(limiter);
    return { limiter, usage };
  };
  const register = (ip: string, email = uniqueEmail()) =>
    request(app)
      .post('/api/auth/register')
      .set(fromIp(ip))
      .send({ name: 'Ana Souza', email, password: PASSWORD });
  const login = (ip: string, email: string, password = PASSWORD) =>
    request(app).post('/api/auth/login').set(fromIp(ip)).send({ email, password });

  beforeAll(async () => {
    await connectDatabase();
    await seedDatabase();
    app = createApp();
    expect(await raw(['PING'])).toBe('PONG');
  });

  afterEach(() => setRateLimiter(original));

  afterAll(async () => {
    const keys = await keysWith(`mb:${RUN}`);
    if (keys.length > 0) await raw(['DEL', ...keys]);
    await disconnectDatabase();
  });

  it('1. incrementa e expira os contadores (janela real de 1 s)', async () => {
    const store = new UpstashRateLimitStore(countingClient().client);
    const key = `${PREFIX}expira:${randomBytes(4).toString('hex')}`;
    const first = await store.increment(key, 1_000);
    const second = await store.increment(key, 1_000);
    expect([first.count, second.count]).toEqual([1, 2]);
    expect(first.resetAt - Date.now()).toBeLessThanOrEqual(1_000);
    expect(await store.get(key)).toMatchObject({ count: 2 });
    await new Promise((resolve) => setTimeout(resolve, 1_300));
    expect(await store.get(key)).toBeNull();
    expect((await store.increment(key, 1_000)).count).toBe(1);
  });

  it('2. atomicidade: 50 incrementos simultâneos produzem exatamente 1..50', async () => {
    const store = new UpstashRateLimitStore(countingClient().client);
    const key = `${PREFIX}concorrencia:${randomBytes(4).toString('hex')}`;
    const results = await Promise.all(
      Array.from({ length: 50 }, () => store.increment(key, 60_000)),
    );
    const counts = results.map((state) => state.count).sort((a, b) => a - b);
    expect(counts).toEqual(Array.from({ length: 50 }, (_, index) => index + 1));
    expect(await store.get(key)).toMatchObject({ count: 50 });
  });

  it('3. contadores compartilhados entre instâncias independentes (clientes separados)', async () => {
    const instanceA = new RateLimiter(
      config(),
      new UpstashRateLimitStore(countingClient().client),
      Date.now,
      quietLogger(),
    );
    const instanceB = new RateLimiter(
      config(),
      new UpstashRateLimitStore(countingClient().client),
      Date.now,
      quietLogger(),
    );
    const ip = '203.0.113.10';
    expect((await instanceA.checkRegisterRequest(ip)).allowed).toBe(true);
    expect((await instanceB.checkRegisterRequest(ip)).allowed).toBe(true);
    expect((await instanceA.checkRegisterRequest(ip)).allowed).toBe(true);
    expect((await instanceB.checkRegisterRequest(ip)).allowed).toBe(true);
    // 5ª tentativa (limite 4), feita por qualquer instância, é recusada.
    expect(await instanceA.checkRegisterRequest(ip)).toMatchObject({
      allowed: false,
      bucket: 'register-ip',
    });
  });

  it('2b. atomicidade via HTTP: 10 cadastros simultâneos do mesmo IP → exatamente 4 aceitos', async () => {
    install();
    const responses = await Promise.all(Array.from({ length: 10 }, () => register('203.0.113.20')));
    const statuses = responses.map((response) => response.status);
    expect(statuses.filter((status) => status === 201)).toHaveLength(4);
    expect(statuses.filter((status) => status === 429)).toHaveLength(6);
  });

  it('4/5. limites por conta e por IP com 429 genérico e Retry-After real', async () => {
    install();
    const email = uniqueEmail();
    expect((await register('203.0.113.30', email)).status).toBe(201);
    for (const ip of ['203.0.113.31', '203.0.113.32', '203.0.113.33']) {
      expect((await login(ip, email, 'SenhaErrada1')).status).toBe(401);
    }
    expect((await login('203.0.113.34', email, 'SenhaErrada1')).status).toBe(401);
    const limited = await login('203.0.113.35', email, 'SenhaErrada1');
    expect(limited.status).toBe(429);
    expect(limited.body).toEqual({ error: { code: 'RATE_LIMITED', message: GENERIC } });
    const retryAfter = Number(limited.headers['retry-after']);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(30);
    // Password spraying: um IP que erra em várias contas.
    for (let account = 1; account <= 6; account += 1) {
      await login('203.0.113.40', uniqueEmail(), 'SenhaErrada1');
    }
    expect((await login('203.0.113.40', uniqueEmail(), 'SenhaErrada1')).status).toBe(429);
  });

  it('6. modos: off não toca o Redis; log conta sem bloquear; enforce bloqueia', async () => {
    const before = (await keysWith(PREFIX)).length;
    const off = new RateLimiter(
      config({ mode: 'off' }),
      new UpstashRateLimitStore(countingClient().client),
    );
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      expect((await off.checkRegisterRequest('203.0.113.50')).allowed).toBe(true);
    }
    expect((await keysWith(PREFIX)).length).toBe(before);

    const { limiter } = install({ mode: 'log' });
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      expect((await register('203.0.113.51')).status).toBe(201);
    }
    expect(limiter.metrics.simulatedBlocks).toBe(2);
    expect(limiter.metrics.blocked).toBe(0);
  });

  it('7. Redis indisponível ou credencial inválida: fail-open dentro do orçamento e disjuntor', async () => {
    const unreachable = new RateLimiter(
      config({ timeoutMs: 300 }),
      UpstashRateLimitStore.fromConnection({ url: 'http://127.0.0.1:9', token: 'x' }),
      Date.now,
      quietLogger(),
    );
    setRateLimiter(unreachable);
    const email = uniqueEmail();
    const started = performance.now();
    expect((await register('203.0.113.60', email)).status).toBe(201);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect((await login('203.0.113.60', email)).status).toBe(200);
    expect(unreachable.metrics.storeFailures).toBeGreaterThan(0);
    expect(unreachable.metrics.skippedOperations).toBeGreaterThan(0);

    const wrongToken = new RateLimiter(
      config(),
      UpstashRateLimitStore.fromConnection({ url: URL!, token: 'token-invalido-de-teste' }),
      Date.now,
      quietLogger(),
    );
    setRateLimiter(wrongToken);
    expect((await register('203.0.113.61')).status).toBe(201);
    expect(wrongToken.metrics.storeFailures).toBeGreaterThan(0);
  });

  it('8. isolamento: Production e Preview não compartilham contadores', async () => {
    const production = new RateLimiter(
      config({ keyPrefix: `mb:${RUN}:production:rl:` }),
      new UpstashRateLimitStore(countingClient().client),
    );
    const preview = new RateLimiter(
      config({ keyPrefix: `mb:${RUN}:preview:rl:` }),
      new UpstashRateLimitStore(countingClient().client),
    );
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      await production.checkRegisterRequest('203.0.113.70');
    }
    expect((await production.checkRegisterRequest('203.0.113.70')).allowed).toBe(false);
    expect((await preview.checkRegisterRequest('203.0.113.70')).allowed).toBe(true);
    expect((await keysWith(`mb:${RUN}:production:`)).length).toBeGreaterThan(0);
    expect((await keysWith(`mb:${RUN}:preview:`)).length).toBeGreaterThan(0);
  });

  it('9. HMAC e retenção limitada: nenhuma chave contém e-mail ou IP, e todas expiram', async () => {
    const keys = await keysWith(`mb:${RUN}`);
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) {
      expect(key).not.toMatch(/@|203\.0\.113|example\.com/);
      if (!key.includes(':expira:') && !key.includes(':concorrencia:')) {
        expect(key).toMatch(/:[0-9a-f]{64}$/);
      }
      expect(await raw<number>(['PTTL', key])).toBeGreaterThan(0);
    }
  });

  it('10. regressão: com o limitador ativo e dentro dos limites, cadastro e login seguem iguais', async () => {
    install();
    const email = uniqueEmail();
    const created = await register('203.0.113.80', email);
    expect(created.status).toBe(201);
    expect(created.body.data.user.email).toBe(email);
    const wrong = await login('203.0.113.80', email, 'SenhaErrada1');
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');
    const ok = await login('203.0.113.80', email);
    expect(ok.status).toBe(200);
    expect(ok.headers['retry-after']).toBeUndefined();
  });

  it('consumo estimado de comandos por requisição (modelo de contagem, Redis real)', async () => {
    const measure = async (action: () => Promise<unknown>) => {
      const { usage } = install();
      await action();
      return usage.commands;
    };
    const email = uniqueEmail();
    const register1 = await measure(() => register('203.0.113.90', email));
    const loginFailure = await measure(() => login('203.0.113.91', email, 'SenhaErrada1'));
    const loginSuccess = await measure(() => login('203.0.113.91', email));
    const loginFirst = await measure(() => login('203.0.113.92', email));
    // Contadores novos: 3 incrementos → 9 comandos.
    expect(register1).toBe(9);
    // Falha com contadores novos: incremento IP (3) + leitura de falhas IP vazia (2)
    // + leitura de falhas da conta vazia (2) + 2 incrementos de falha (6) = 13.
    expect(loginFailure).toBe(13);
    // Sucesso após a falha: incremento IP (3) + leitura de falhas IP existente (3)
    // + leitura de falhas da conta existente (3) + 2 DEL (2) = 11.
    expect(loginSuccess).toBe(11);
    // Sucesso sem falhas anteriores na conta: 3 + 2 + 2 + 2 = 9.
    expect(loginFirst).toBe(9);
    console.info(
      '[consumo estimado]',
      JSON.stringify({
        cadastro: register1,
        loginFalha: loginFailure,
        loginSucessoAposFalha: loginSuccess,
        loginSucesso: loginFirst,
      }),
    );
  });

  it('11. métricas agregadas (R2): HINCRBY no hash diário, expiração de 30 dias e custo medido', async () => {
    const { limiter, usage } = install({
      metrics: 'full',
      telemetryTimeoutMs: 800, // CI compartilhado: evita perder escritas por lentidão do runner
      mode: 'log',
      register: {
        ip: { max: 1, windowSeconds: 600 },
        ipDaily: { max: 100, windowSeconds: 86400 },
        email: { max: 50, windowSeconds: 3600 },
      },
    });
    const ip = '203.0.113.211';
    expect((await register(ip)).status).toBe(201);
    const afterFirst = usage.commands;
    expect((await register(ip)).status).toBe(201); // modo log: bloqueio simulado, sem 429
    const afterSecond = usage.commands;

    const day = new Date().toISOString().slice(0, 10);
    const key = `${PREFIX}metrics:${day}`;
    const fields = await raw<string[]>(['HGETALL', key]);
    const hash = Object.fromEntries(
      Array.from({ length: fields.length / 2 }, (_, index) => [
        fields[2 * index],
        Number(fields[2 * index + 1]),
      ]),
    );
    expect(hash['simulated_block:register-ip']).toBe(1);
    const latency = Object.entries(hash).filter(([field]) =>
      field.startsWith('requests:register:'),
    );
    expect(latency.reduce((sum, [, count]) => sum + count, 0)).toBe(2);
    const ttl = await raw<number>(['TTL', key]);
    expect(ttl).toBeGreaterThan(29 * 24 * 3600);
    expect(ttl).toBeLessThanOrEqual(30 * 24 * 3600);
    // Nenhum dado pessoal no nome dos campos.
    for (const field of Object.keys(hash)) expect(field).toMatch(/^[a-z_]+:[a-z0-9_:-]+$/);

    // Custo medido no Redis real (modelo de contagem): cadastro = 9 comandos dos contadores;
    // 1º cadastro: + script atômico EVAL + HINCRBY + EXPIRE (1ª escrita do dia nesta instância) = 12;
    // 2º cadastro com bloqueio simulado: 9 + HINCRBY do bloqueio + HINCRBY da latência = 11.
    expect(afterFirst).toBe(12);
    expect(afterSecond - afterFirst).toBe(11);
    expect(limiter.metrics.storeFailures).toBe(0);
  });

  it('12. métricas com instâncias concorrentes: soma exata e expiração de 30 dias mantida', async () => {
    const instances = Array.from({ length: 3 }, () => {
      const { client, usage } = countingClient();
      let expires = 0;
      const counted: RedisScriptClient = {
        ...client,
        async eval(script, keys, args) {
          if (script === METRIC_WITH_TTL_SCRIPT) expires += 1;
          return client.eval(script, keys, args);
        },
      };
      const limiter = new RateLimiter(
        config({
          metrics: 'full',
          telemetryTimeoutMs: 800,
          mode: 'log',
          keyPrefix: `${PREFIX}concorrentes:`,
        }),
        new UpstashRateLimitStore(counted),
        Date.now,
        quietLogger(),
      );
      return { limiter, usage, expireCalls: () => expires };
    });
    // 3 instâncias × 20 fins de requisição simultâneos no mesmo hash diário.
    await Promise.all(
      instances.flatMap(({ limiter }) =>
        Array.from({ length: 20 }, () => limiter.finishRequest('login', limiter.startBudget())),
      ),
    );
    const key = `${PREFIX}concorrentes:metrics:${new Date().toISOString().slice(0, 10)}`;
    const fields = await raw<string[]>(['HGETALL', key]);
    const total = fields
      .filter((_, index) => index % 2 === 1)
      .reduce((sum, value) => sum + Number(value), 0);
    expect(total).toBe(60);
    const ttl = await raw<number>(['TTL', key]);
    expect(ttl).toBeGreaterThan(29 * 24 * 3600);
    expect(ttl).toBeLessThanOrEqual(30 * 24 * 3600);
    for (const instance of instances) {
      // Cada instância define a expiração ao menos uma vez (as primeiras escritas simultâneas
      // podem repetir o EXPIRE, que é idempotente) e nenhuma falha ocorre.
      expect(instance.expireCalls()).toBeGreaterThanOrEqual(1);
      expect(instance.limiter.metrics.storeFailures).toBe(0);
      expect(instance.limiter.metrics.telemetryFailures).toBe(0);
    }
    // Depois das primeiras escritas, novas escritas não repetem o EXPIRE.
    const before = instances.map((instance) => instance.expireCalls());
    await Promise.all(
      instances.map(({ limiter }) => limiter.finishRequest('login', limiter.startBudget())),
    );
    expect(instances.map((instance) => instance.expireCalls())).toEqual(before);
  });

  it('13. falha de telemetria com Redis real: HINCRBY/EXPIRE falham, contadores funcionam, 429 e TTL preservados', async () => {
    const { client } = countingClient();
    let failMetrics = true;
    let ttlScriptsLost = 1;
    const flaky: RedisScriptClient = {
      ...client,
      async hincrby(key, field, increment) {
        if (failMetrics)
          throw Object.assign(new Error('HINCRBY indisponível'), { name: 'UpstashError' });
        return client.hincrby(key, field, increment);
      },
      async eval(script, keys, args) {
        if (script !== METRIC_WITH_TTL_SCRIPT) return client.eval(script, keys, args);
        const result = await client.eval(script, keys, args);
        // Falha parcial vista pelo cliente: o script executou, mas a resposta "se perdeu".
        if (ttlScriptsLost > 0) {
          ttlScriptsLost -= 1;
          throw Object.assign(new Error('fetch failed'), { name: 'TypeError' });
        }
        return result as never;
      },
    };
    const logger = quietLogger();
    const prefix = `${PREFIX}telemetria:`;
    const limiter = new RateLimiter(
      config({
        metrics: 'full',
        telemetryTimeoutMs: 800,
        keyPrefix: prefix,
        register: {
          ip: { max: 2, windowSeconds: 600 },
          ipDaily: { max: 100, windowSeconds: 86400 },
          email: { max: 50, windowSeconds: 3600 },
        },
      }),
      new UpstashRateLimitStore(flaky),
      Date.now,
      logger,
    );
    setRateLimiter(limiter);
    const ip = '203.0.113.213';
    expect((await register(ip)).status).toBe(201); // script com TTL: resposta perdida
    expect((await register(ip)).status).toBe(201); // script com TTL de novo (sucesso)
    const blocked = await register(ip); // bloqueio real; HINCRBY do evento falha
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    // A falha de telemetria não abriu o disjuntor: a próxima tentativa ainda é limitada.
    expect((await register(ip)).status).toBe(429);
    expect(limiter.metrics.storeFailures).toBe(0);
    expect(limiter.metrics.circuitOpenings).toBe(0);
    expect(limiter.metrics.telemetryFailures).toBeGreaterThanOrEqual(3);
    // Outro IP segue normal.
    expect((await register('203.0.113.214')).status).toBe(201);

    // Hash do dia existe e tem expiração (definida mesmo com a 1ª resposta perdida).
    const key = `${prefix}metrics:${new Date().toISOString().slice(0, 10)}`;
    const ttl = await raw<number>(['TTL', key]);
    expect(ttl).toBeGreaterThan(29 * 24 * 3600);
    expect(ttl).toBeLessThanOrEqual(30 * 24 * 3600);
    // Log seguro: só telemetry_failure (limitado), sem e-mail, IP, URL ou token.
    const lines = [...logger.warn.mock.calls, ...logger.error.mock.calls].map((call) =>
      call.join(' '),
    );
    expect(lines.some((line) => line.includes('telemetry_failure'))).toBe(true);
    expect(lines.some((line) => /store_failure|circuit_open/.test(line))).toBe(false);
    for (const line of lines) {
      expect(line).not.toContain('203.0.113');
      expect(line).not.toContain(TOKEN!);
      expect(line).not.toContain(URL!);
      expect(line).not.toMatch(/@example\.com/);
    }
    failMetrics = false;
  });
});
