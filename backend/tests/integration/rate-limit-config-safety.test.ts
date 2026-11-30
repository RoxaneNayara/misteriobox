import type { Express } from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { connectDatabase, disconnectDatabase } from '../../src/database/connection';
import { seedDatabase } from '../../src/database/seed';
import {
  DISABLED_REMINDER_INTERVAL_MS,
  currentRateLimiter,
  resetDisabledReminder,
  setRateLimiter,
} from '../../src/security/rate-limit';
import { resolveRateLimitConfig } from '../../src/security/rate-limit/config';
import { RateLimiter } from '../../src/security/rate-limit/limiter';
import { MemoryRateLimitStore } from '../../src/security/rate-limit/store';

/**
 * Issue #41, risco R1 — com a configuração do limitador inválida em ambiente publicado, login e
 * cadastro continuam funcionando, sem 429, e a proteção desativada é lembrada no log (no máximo
 * uma vez por minuto por instância), sem e-mail, IP, segredo ou token.
 */
let app: Express;
const original = currentRateLimiter();

beforeAll(async () => {
  await connectDatabase();
  await seedDatabase();
  app = createApp();
});

afterEach(() => {
  setRateLimiter(original);
  resetDisabledReminder();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await disconnectDatabase();
});

describe('Configuração inválida do limitador em ambiente publicado', () => {
  it('login e cadastro seguem disponíveis e a proteção desativada é lembrada sem dados pessoais', async () => {
    const config = resolveRateLimitConfig(
      {
        VERCEL: '1',
        VERCEL_ENV: 'production',
        RATE_LIMIT_MODE: 'enforce',
        RATE_LIMIT_STORE: 'upstash',
        RATE_LIMIT_KEY_SECRET: 'curto-SENSIVEL',
        UPSTASH_REDIS_REST_URL: 'https://banco-SENSIVEL.upstash.io',
        UPSTASH_REDIS_REST_TOKEN: 'token-SENSIVEL',
      },
      true,
    );
    expect(config.diagnostics.status).toBe('disabled_invalid_config');
    setRateLimiter(new RateLimiter(config, new MemoryRateLimitStore()));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-30T12:00:00Z'));

    const email = 'r1.config@example.com';
    const register = await request(app)
      .post('/api/auth/register')
      .set('x-vercel-forwarded-for', '203.0.113.7')
      .send({ name: 'Ana Souza', email, password: 'Detetive2026' });
    expect(register.status).toBe(201);
    for (let attempt = 0; attempt < 15; attempt += 1) {
      const response = await request(app)
        .post('/api/auth/login')
        .set('x-vercel-forwarded-for', '203.0.113.7')
        .send({ email, password: 'SenhaErrada1' });
      expect(response.status).toBe(401);
    }

    // Um lembrete por minuto, não um por requisição.
    let lines = consoleError.mock.calls.map((call) => call.join(' '));
    expect(lines.filter((line) => line.includes('CONFIGURAÇÃO INVÁLIDA'))).toHaveLength(1);
    vi.setSystemTime(Date.now() + DISABLED_REMINDER_INTERVAL_MS);
    await request(app).post('/api/auth/login').send({ email, password: 'Detetive2026' });
    lines = consoleError.mock.calls.map((call) => call.join(' '));
    const reminders = lines.filter((line) => line.includes('CONFIGURAÇÃO INVÁLIDA'));
    expect(reminders).toHaveLength(2);
    for (const line of reminders) {
      expect(line).toContain('"variable":"RATE_LIMIT_KEY_SECRET"');
      expect(line).not.toMatch(/SENSIVEL|r1\.config|203\.0\.113/);
    }
  });
});
