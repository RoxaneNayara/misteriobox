import { describe, expect, it, vi } from 'vitest';
import { loadEnv } from '../../src/config/env';
import { createRateLimitStore } from '../../src/security/rate-limit';
import {
  loadRateLimitConfig,
  reportRateLimitConfig,
  resolveRateLimitConfig,
} from '../../src/security/rate-limit/config';
import { MemoryRateLimitStore } from '../../src/security/rate-limit/store';

/**
 * Issue #41, risco R1 — configuração inválida do limitador em ambiente publicado: a API continua
 * disponível, a proteção desativada é sinalizada e nenhum valor de variável aparece nos logs.
 * Todos os valores abaixo são fictícios e marcados com "SENSIVEL" para a verificação dos logs.
 */
const SECRET = 'segredo-ficticio-SENSIVEL-com-mais-de-32-caracteres';
const TOKEN = 'token-ficticio-SENSIVEL-nunca-em-logs';
const URL_OK = 'https://banco-ficticio-SENSIVEL.upstash.io';
const PRODUCTION = { VERCEL: '1', VERCEL_ENV: 'production' };
const READY = {
  ...PRODUCTION,
  RATE_LIMIT_STORE: 'upstash',
  RATE_LIMIT_KEY_SECRET: SECRET,
  UPSTASH_REDIS_REST_URL: URL_OK,
  UPSTASH_REDIS_REST_TOKEN: TOKEN,
};

function capture() {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const lines = () =>
    [...logger.info.mock.calls, ...logger.warn.mock.calls, ...logger.error.mock.calls].map((call) =>
      call.join(' '),
    );
  return { logger, lines };
}

function expectNoSensitiveValues(lines: string[]) {
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) {
    expect(line).not.toMatch(/SENSIVEL|senha|usuario@|upstash\.io/i);
  }
}

describe('R1 — erro que impede proteger com segurança: limitador desligado e sinalizado', () => {
  it.each([
    [
      'modo inválido',
      { ...READY, RATE_LIMIT_MODE: 'enforcee-SENSIVEL' },
      'RATE_LIMIT_MODE',
      'invalid_value',
    ],
    [
      'armazenamento desconhecido',
      { ...READY, RATE_LIMIT_MODE: 'log', RATE_LIMIT_STORE: 'redis-SENSIVEL' },
      'RATE_LIMIT_STORE',
      'invalid_value',
    ],
    [
      'segredo ausente',
      { ...READY, RATE_LIMIT_MODE: 'log', RATE_LIMIT_KEY_SECRET: '' },
      'RATE_LIMIT_KEY_SECRET',
      'missing',
    ],
    [
      'segredo curto',
      { ...READY, RATE_LIMIT_MODE: 'enforce', RATE_LIMIT_KEY_SECRET: 'curto-SENSIVEL' },
      'RATE_LIMIT_KEY_SECRET',
      'too_short',
    ],
    [
      'memória em ambiente publicado',
      { ...READY, RATE_LIMIT_MODE: 'enforce', RATE_LIMIT_STORE: 'memory' },
      'RATE_LIMIT_STORE',
      'unsafe_store',
    ],
    [
      'token ausente',
      { ...READY, RATE_LIMIT_MODE: 'log', UPSTASH_REDIS_REST_TOKEN: '' },
      'UPSTASH_REDIS_REST_TOKEN',
      'missing',
    ],
    [
      'URL ausente',
      { ...READY, RATE_LIMIT_MODE: 'log', UPSTASH_REDIS_REST_URL: '' },
      'UPSTASH_REDIS_REST_URL',
      'missing',
    ],
    [
      'URL http com credenciais',
      {
        ...READY,
        RATE_LIMIT_MODE: 'log',
        UPSTASH_REDIS_REST_URL: 'http://usuario@SENSIVEL:senha@exemplo:8080',
      },
      'UPSTASH_REDIS_REST_URL',
      'insecure_url',
    ],
  ])('%s', (_name, source, variable, reason) => {
    // Não interrompe a carga em ambiente publicado.
    const config = loadRateLimitConfig(source, true);
    expect(config.mode).toBe('off');
    expect(config.upstash).toBeUndefined();
    expect(createRateLimitStore(config)).toBeInstanceOf(MemoryRateLimitStore);
    expect(config.diagnostics.status).toBe('disabled_invalid_config');
    expect(config.diagnostics.problems).toContainEqual(
      expect.objectContaining({ variable, reason }),
    );

    // Sinalização explícita, sem valores.
    const { logger, lines } = capture();
    reportRateLimitConfig(config, logger);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(lines()[0]).toContain('CONFIGURAÇÃO INVÁLIDA');
    expect(lines()[0]).toContain('DESATIVADA');
    expect(lines()[0]).toContain(`"variable":"${variable}"`);
    expect(lines()[0]).toContain(`"reason":"${reason}"`);
    expectNoSensitiveValues(lines());

    // Fora de ambiente publicado, a mesma configuração interrompe a carga, também sem valores.
    let message = '';
    try {
      loadRateLimitConfig({ ...source, VERCEL: undefined, VERCEL_ENV: undefined }, false);
    } catch (error) {
      message = (error as Error).message;
    }
    if (reason !== 'unsafe_store' && reason !== 'insecure_url') {
      expect(message).toContain(variable === 'UPSTASH_REDIS_REST_TOKEN' ? 'UPSTASH' : variable);
      expect(message).not.toMatch(/SENSIVEL/);
    }
  });

  it('a API carrega em ambiente publicado mesmo com o limitador mal configurado', () => {
    const env = loadEnv({
      NODE_ENV: 'production',
      ...PRODUCTION,
      JWT_SECRET: 'jwt-ficticio-com-mais-de-32-caracteres-0123456789',
      MONGODB_URI: 'mongodb+srv://cluster-ficticio.example.net',
      MONGODB_DB_NAME: 'misteriobox',
      RATE_LIMIT_MODE: 'enforce',
      RATE_LIMIT_KEY_SECRET: 'curto',
    });
    expect(env.rateLimit.mode).toBe('off');
    expect(env.rateLimit.diagnostics.status).toBe('disabled_invalid_config');
  });
});

describe('R1 — limite numérico inválido: padrão aprovado, proteção mantida e sinalizada', () => {
  it('troca só o campo inválido pelo padrão e mantém o modo pedido', () => {
    const config = loadRateLimitConfig(
      {
        ...READY,
        RATE_LIMIT_MODE: 'enforce',
        RATE_LIMIT_LOGIN_IP_MAX: 'abc-SENSIVEL',
        RATE_LIMIT_TIMEOUT_MS: '0',
        RATE_LIMIT_REGISTER_IP_MAX: '80',
      },
      true,
    );
    expect(config.mode).toBe('enforce');
    expect(config.diagnostics.status).toBe('active_with_defaults');
    expect(config.login.ip.max).toBe(60);
    expect(config.timeoutMs).toBe(800);
    expect(config.register.ip.max).toBe(80);
    expect(config.diagnostics.problems.map((p) => p.variable)).toEqual([
      'RATE_LIMIT_TIMEOUT_MS',
      'RATE_LIMIT_LOGIN_IP_MAX',
    ]);
    const { logger, lines } = capture();
    reportRateLimitConfig(config, logger);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(lines()[0]).toContain('parcialmente inválida');
    expectNoSensitiveValues(lines());
  });

  it('com o limitador desligado, limite inválido não derruba a API publicada (antes derrubava)', () => {
    const config = loadRateLimitConfig({ ...PRODUCTION, RATE_LIMIT_TIMEOUT_MS: 'x' }, true);
    expect(config.mode).toBe('off');
    expect(config.diagnostics.status).toBe('off');
    expect(config.diagnostics.problems).toEqual([
      expect.objectContaining({ variable: 'RATE_LIMIT_TIMEOUT_MS', reason: 'invalid_value' }),
    ]);
  });
});

describe('R1 — sinalização na preparação (fase 1, modo off) e na ativação', () => {
  it('sem variáveis do limitador, não registra nada', () => {
    const { logger, lines } = capture();
    reportRateLimitConfig(resolveRateLimitConfig(PRODUCTION, true), logger);
    expect(lines()).toEqual([]);
  });

  it('off com variáveis cadastradas: informa se a ativação seria aceita, sem conectar', () => {
    const ready = resolveRateLimitConfig({ ...READY, RATE_LIMIT_MODE: 'off' }, true);
    expect(ready.upstash).toBeUndefined();
    let log = capture();
    reportRateLimitConfig(ready, log.logger);
    expect(log.lines()).toEqual([expect.stringContaining('configuração pronta para ativação')]);
    expectNoSensitiveValues(log.lines());

    const notReady = resolveRateLimitConfig(
      { ...READY, RATE_LIMIT_MODE: 'off', RATE_LIMIT_KEY_SECRET: 'curto-SENSIVEL' },
      true,
    );
    expect(notReady.diagnostics.status).toBe('off');
    log = capture();
    reportRateLimitConfig(notReady, log.logger);
    expect(log.logger.warn).toHaveBeenCalledTimes(1);
    expect(log.lines()[0]).toContain('impediria a ativação');
    expect(log.lines()[0]).toContain('"variable":"RATE_LIMIT_KEY_SECRET"');
    expectNoSensitiveValues(log.lines());
  });

  it('ativo e válido: uma linha informativa com modo e armazenamento, sem valores', () => {
    const config = resolveRateLimitConfig({ ...READY, RATE_LIMIT_MODE: 'log' }, true);
    expect(config.diagnostics.status).toBe('active');
    expect(config.mode).toBe('log');
    const { logger, lines } = capture();
    reportRateLimitConfig(config, logger);
    expect(lines()).toEqual([expect.stringContaining('"effectiveMode":"log"')]);
    expect(lines()[0]).toContain('"store":"upstash"');
    expectNoSensitiveValues(lines());
  });
});
