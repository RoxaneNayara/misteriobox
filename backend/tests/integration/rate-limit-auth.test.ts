import type { Express } from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { connectDatabase, disconnectDatabase } from '../../src/database/connection';
import { seedDatabase } from '../../src/database/seed';
import { currentRateLimiter, setRateLimiter } from '../../src/security/rate-limit';
import { loadRateLimitConfig, type RateLimitConfig } from '../../src/security/rate-limit/config';
import { RateLimiter } from '../../src/security/rate-limit/limiter';
import { MemoryRateLimitStore, type RateLimitStore } from '../../src/security/rate-limit/store';

/**
 * Issue #41 — limitador nas rotas reais de login e cadastro (Supertest + MongoDB em memória).
 * Os IPs são simulados com `x-vercel-forwarded-for` e `trustVercelHeader: true`, como na Vercel.
 * Limites pequenos, só para o teste; nenhum acesso à produção.
 */
const PASSWORD = 'Detetive2026';
const SECRET = 'segredo-de-teste-do-limitador-com-32+caracteres';
const GENERIC = 'Muitas tentativas. Aguarde alguns minutos e tente novamente.';

let app: Express;
let sequence = 0;
let now = 1_800_000_000_000;
const original = currentRateLimiter();

function install(overrides: Partial<RateLimitConfig> = {}, store?: RateLimitStore) {
  const clock = () => now;
  const config: RateLimitConfig = {
    ...loadRateLimitConfig({ RATE_LIMIT_MODE: 'enforce', RATE_LIMIT_KEY_SECRET: SECRET }, false),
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
  const limiter = new RateLimiter(config, store ?? new MemoryRateLimitStore(clock), clock, {
    warn: vi.fn(),
    error: vi.fn(),
  });
  setRateLimiter(limiter);
  return limiter;
}

const fromIp = (ip: string) => ({ 'x-vercel-forwarded-for': ip });
const uniqueEmail = () => `limite${(sequence += 1)}@example.com`;

async function register(ip: string, email = uniqueEmail()) {
  return request(app)
    .post('/api/auth/register')
    .set(fromIp(ip))
    .send({ name: 'Ana Souza', email, password: PASSWORD });
}

async function login(ip: string, email: string, password = PASSWORD) {
  return request(app).post('/api/auth/login').set(fromIp(ip)).send({ email, password });
}

function expectRateLimited(response: request.Response) {
  expect(response.status).toBe(429);
  expect(response.body).toEqual({ error: { code: 'RATE_LIMITED', message: GENERIC } });
  const retryAfter = Number(response.headers['retry-after']);
  expect(Number.isInteger(retryAfter) && retryAfter > 0).toBe(true);
  return retryAfter;
}

beforeAll(async () => {
  await connectDatabase();
  await seedDatabase();
  app = createApp();
});

afterEach(() => {
  setRateLimiter(original);
});

afterAll(async () => {
  await disconnectDatabase();
});

describe('Limitador desativado (padrão)', () => {
  it('não altera nenhuma resposta, mesmo com muitas falhas seguidas', async () => {
    expect(currentRateLimiter().enabled).toBe(false);
    const email = uniqueEmail();
    await register('198.51.100.1', email);
    for (let attempt = 1; attempt <= 15; attempt += 1) {
      expect((await login('198.51.100.1', email, 'SenhaErrada1')).status).toBe(401);
    }
    expect((await login('198.51.100.1', email)).status).toBe(200);
  });
});

describe('CA01 — uso legítimo dentro dos limites', () => {
  it('cadastro e login funcionam como hoje, sem cabeçalho Retry-After', async () => {
    install();
    const email = uniqueEmail();
    const created = await register('198.51.100.2', email);
    expect(created.status).toBe(201);
    const wrong = await login('198.51.100.2', email, 'SenhaErrada1');
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');
    const ok = await login('198.51.100.2', email);
    expect(ok.status).toBe(200);
    expect(ok.headers['retry-after']).toBeUndefined();
  });
});

describe('CA02/CA04 — login', () => {
  it('ataque distribuído contra uma conta: espera curta para a conta, sem bloqueio rígido', async () => {
    install();
    const email = uniqueEmail();
    await register('198.51.100.3', email);
    for (const ip of ['203.0.113.1', '203.0.113.2', '203.0.113.3']) {
      expect((await login(ip, email, 'SenhaErrada1')).status).toBe(401);
    }
    // Uma tentativa passa (ainda pode ser o jogador legítimo); a seguinte espera.
    expect((await login('203.0.113.4', email, 'SenhaErrada1')).status).toBe(401);
    const waiting = await login('203.0.113.5', email, 'SenhaErrada1');
    expect(expectRateLimited(waiting)).toBeLessThanOrEqual(30);
    // Depois da espera, o jogador legítimo entra normalmente e os contadores da conta são zerados.
    now += 31_000;
    expect((await login('198.51.100.3', email)).status).toBe(200);
    expect((await login('203.0.113.6', email, 'SenhaErrada1')).status).toBe(401);
    expect((await login('203.0.113.6', email, 'SenhaErrada1')).status).toBe(401);
  });

  it('um IP que erra em várias contas recebe 429 em qualquer conta (password spraying)', async () => {
    install();
    for (let account = 1; account <= 6; account += 1) {
      expect((await login('203.0.113.20', uniqueEmail(), 'SenhaErrada1')).status).toBe(401);
    }
    expectRateLimited(await login('203.0.113.20', uniqueEmail(), 'SenhaErrada1'));
    // Outro IP não é afetado.
    expect((await login('203.0.113.21', uniqueEmail(), 'SenhaErrada1')).status).toBe(401);
  });

  it('inundação de tentativas de um IP recebe 429 antes da validação', async () => {
    install({ login: { ...install().config.login, ip: { max: 3, windowSeconds: 60 } } });
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expect(
        (await request(app).post('/api/auth/login').set(fromIp('203.0.113.30')).send({})).status,
      ).toBe(400);
    }
    expectRateLimited(
      await request(app).post('/api/auth/login').set(fromIp('203.0.113.30')).send({}),
    );
  });

  it('CA06 — e-mail inexistente recebe o mesmo tratamento de um existente', async () => {
    install();
    const existing = uniqueEmail();
    await register('198.51.100.4', existing);
    const missing = uniqueEmail();
    for (const email of [existing, missing]) {
      for (let attempt = 1; attempt <= 4; attempt += 1) {
        await login(`203.0.113.${40 + attempt}`, email, 'SenhaErrada1');
      }
    }
    const a = await login('203.0.113.50', existing, 'SenhaErrada1');
    const b = await login('203.0.113.51', missing, 'SenhaErrada1');
    expect(a.status).toBe(b.status);
    expect(a.body).toEqual(b.body);
  });
});

describe('CA05 — cadastro', () => {
  it('criação em massa a partir de um IP recebe 429; outro IP segue normal', async () => {
    install();
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      expect((await register('203.0.113.60')).status).toBe(201);
    }
    expectRateLimited(await register('203.0.113.60'));
    expect((await register('203.0.113.61')).status).toBe(201);
    now += 601_000;
    expect((await register('203.0.113.60')).status).toBe(201);
  });

  it('tentativas repetidas com o mesmo e-mail recebem 429, de qualquer IP', async () => {
    install();
    const email = uniqueEmail();
    expect((await register('203.0.113.70', email)).status).toBe(201);
    expect((await register('203.0.113.71', email)).status).toBe(409);
    expectRateLimited(await register('203.0.113.72', email));
  });
});

describe('CA03 — concorrência', () => {
  it('requisições simultâneas do mesmo IP: exatamente o limite é aceito', async () => {
    install();
    const responses = await Promise.all(Array.from({ length: 10 }, () => register('203.0.113.80')));
    const statuses = responses.map((response) => response.status).sort();
    expect(statuses.filter((status) => status === 201)).toHaveLength(4);
    expect(statuses.filter((status) => status === 429)).toHaveLength(6);
  });
});

describe('Modo log e falhas do armazenamento', () => {
  it('modo log nunca responde 429', async () => {
    const limiter = install({ mode: 'log' });
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      expect((await register('203.0.113.90')).status).toBe(201);
    }
    expect(limiter.metrics.simulatedBlocks).toBe(2);
  });

  it('fail-open: com o armazenamento fora do ar, cadastro e login continuam funcionando', async () => {
    const down: RateLimitStore = {
      increment: () => Promise.reject(new Error('indisponível')),
      get: () => Promise.reject(new Error('indisponível')),
      reset: () => Promise.reject(new Error('indisponível')),
      incrementMetric: () => Promise.reject(new Error('indisponível')),
    };
    const limiter = install({}, down);
    const email = uniqueEmail();
    expect((await register('203.0.113.95', email)).status).toBe(201);
    expect((await login('203.0.113.95', email, 'SenhaErrada1')).status).toBe(401);
    expect((await login('203.0.113.95', email)).status).toBe(200);
    expect(limiter.metrics.storeFailures).toBeGreaterThan(0);
  });
});

describe('IP de origem', () => {
  it('fora da Vercel, x-vercel-forwarded-for forjado não cria IPs novos', async () => {
    install({
      trustVercelHeader: false,
      register: {
        ip: { max: 2, windowSeconds: 600 },
        ipDaily: { max: 100, windowSeconds: 86400 },
        email: { max: 5, windowSeconds: 3600 },
      },
    });
    expect((await register('10.0.0.1')).status).toBe(201);
    expect((await register('10.0.0.2')).status).toBe(201);
    expectRateLimited(await register('10.0.0.3'));
  });
});

describe('Concorrência entre atacante e jogador legítimo (risco residual documentado)', () => {
  async function pushToCooldown(email: string) {
    for (const ip of ['203.0.113.101', '203.0.113.102', '203.0.113.103']) {
      expect((await login(ip, email, 'SenhaErrada1')).status).toBe(401);
    }
  }

  it('no mesmo instante, só uma tentativa (atacante ou jogador) ocupa o intervalo da conta', async () => {
    install();
    const email = uniqueEmail();
    await register('198.51.100.110', email);
    await pushToCooldown(email);
    const responses = await Promise.all([
      ...[1, 2, 3, 4, 5].map((n) => login(`203.0.113.${110 + n}`, email, 'SenhaErrada1')),
      login('198.51.100.110', email),
    ]);
    const passed = responses.filter((response) => response.status !== 429);
    expect(passed).toHaveLength(1);
    responses.filter((response) => response.status === 429).forEach(expectRateLimited);
  });

  it('ataque contínuo: o jogador pode receber 429 repetidamente enquanto o ataque durar', async () => {
    install();
    const email = uniqueEmail();
    await register('198.51.100.120', email);
    await pushToCooldown(email);
    for (let cycle = 1; cycle <= 4; cycle += 1) {
      now += 31_000;
      // O atacante chega primeiro a cada novo intervalo e ocupa a única tentativa.
      expect((await login(`203.0.113.${120 + cycle}`, email, 'SenhaErrada1')).status).toBe(401);
      expect(expectRateLimited(await login('198.51.100.120', email))).toBeLessThanOrEqual(30);
    }
    // Quando o ataque para, o jogador entra no intervalo seguinte e os contadores são zerados.
    now += 31_000;
    expect((await login('198.51.100.120', email)).status).toBe(200);
    expect((await login('203.0.113.130', email, 'SenhaErrada1')).status).toBe(401);
  });
});

describe('Tempo limite real com o armazenamento sem resposta', () => {
  it('cadastro e login respondem dentro do orçamento e o disjuntor evita novas esperas', async () => {
    let calls = 0;
    const hanging: RateLimitStore = {
      increment: () => {
        calls += 1;
        return new Promise(() => undefined);
      },
      get: () => {
        calls += 1;
        return new Promise(() => undefined);
      },
      reset: () => {
        calls += 1;
        return new Promise(() => undefined);
      },
      incrementMetric: () => new Promise(() => undefined),
    };
    install({ timeoutMs: 300, circuitOpenSeconds: 10 }, hanging);
    const email = uniqueEmail();

    const startedRegister = performance.now();
    expect((await register('203.0.113.140', email)).status).toBe(201);
    const registerElapsed = performance.now() - startedRegister;
    expect(registerElapsed).toBeGreaterThanOrEqual(290);
    expect(registerElapsed).toBeLessThan(1_500);
    const callsAfterFirst = calls;

    // Disjuntor aberto: as próximas requisições não esperam o armazenamento.
    const startedLogin = performance.now();
    expect((await login('203.0.113.140', email, 'SenhaErrada1')).status).toBe(401);
    expect((await login('203.0.113.140', email)).status).toBe(200);
    expect(performance.now() - startedLogin).toBeLessThan(registerElapsed);
    expect(calls).toBe(callsAfterFirst);
  });
});
