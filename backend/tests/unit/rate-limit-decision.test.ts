import type { NextFunction, Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../../src/errors/app-error';
import {
  currentRateLimiter,
  enforceDecision,
  loginAccountGuard,
  loginRequestGuard,
  registerEmailGuard,
  registerRequestGuard,
  setRateLimiter,
} from '../../src/security/rate-limit';
import {
  isRateLimited,
  RateLimiter,
  type RateLimitDecision,
} from '../../src/security/rate-limit/limiter';

/**
 * Issue #41 — decisões do limitador nos middlewares: `allowed: true` segue sem `Retry-After`;
 * `allowed: false` responde 429 genérico com `Retry-After`. Cobre a correção da tipagem que a
 * Vercel compilou sem `strict` (index.ts, erro TS2339 em `retryAfterSeconds`).
 */
const GENERIC = 'Muitas tentativas. Aguarde alguns minutos e tente novamente.';
const ALLOWED: RateLimitDecision = { allowed: true };
const BLOCKED: RateLimitDecision = { allowed: false, retryAfterSeconds: 42, bucket: 'login-ip' };
const original = currentRateLimiter();

function fakeResponse() {
  const headers: Record<string, string> = {};
  const response = {
    locals: {},
    setHeader: vi.fn((name: string, value: string) => {
      headers[name] = value;
    }),
  } as unknown as Response;
  return { response, headers };
}

function capture(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

afterEach(() => setRateLimiter(original));

describe('isRateLimited', () => {
  it('distingue as duas decisões', () => {
    expect(isRateLimited(ALLOWED)).toBe(false);
    expect(isRateLimited(BLOCKED)).toBe(true);
  });
});

describe('enforceDecision', () => {
  it('allowed: true → segue, sem Retry-After', () => {
    const { response, headers } = fakeResponse();
    expect(capture(() => enforceDecision(response, ALLOWED))).toBeUndefined();
    expect(headers).toEqual({});
  });

  it('allowed: false → 429 genérico com Retry-After em segundos', () => {
    const { response, headers } = fakeResponse();
    const error = capture(() => enforceDecision(response, BLOCKED));
    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ statusCode: 429, code: 'RATE_LIMITED', message: GENERIC });
    expect(headers).toEqual({ 'Retry-After': '42' });
  });
});

describe('Middlewares com cada decisão', () => {
  const guards = [
    ['loginRequestGuard', loginRequestGuard, 'checkLoginRequest'],
    ['loginAccountGuard', loginAccountGuard, 'checkLoginAccount'],
    ['registerRequestGuard', registerRequestGuard, 'checkRegisterRequest'],
    ['registerEmailGuard', registerEmailGuard, 'checkRegisterEmail'],
  ] as const;

  function install(decision: RateLimitDecision) {
    const limiter = Object.create(RateLimiter.prototype) as RateLimiter;
    Object.assign(limiter, {
      config: { ...original.config, mode: 'enforce', trustVercelHeader: false },
      startBudget: () => ({ deadline: Number.POSITIVE_INFINITY, failed: false, limiterMs: 0 }),
      checkLoginRequest: vi.fn(async () => decision),
      checkLoginAccount: vi.fn(async () => decision),
      checkRegisterRequest: vi.fn(async () => decision),
      checkRegisterEmail: vi.fn(async () => decision),
      finishRequest: vi.fn(async () => undefined),
    });
    Object.defineProperty(limiter, 'enabled', { get: () => true });
    setRateLimiter(limiter);
    return limiter;
  }

  const request = {
    body: { email: 'detetive@example.com' },
    socket: { remoteAddress: '198.51.100.9' },
    headers: {},
  } as unknown as Request;

  it.each(guards)('%s: allowed true chama next() sem Retry-After', async (_name, guard, method) => {
    const limiter = install(ALLOWED);
    const { response, headers } = fakeResponse();
    const next = vi.fn() as unknown as NextFunction;
    await guard(request, response, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(headers).toEqual({});
    expect(limiter[method]).toHaveBeenCalledTimes(1);
  });

  it.each(guards)('%s: allowed false → 429 com Retry-After e sem next()', async (_name, guard) => {
    install(BLOCKED);
    const { response, headers } = fakeResponse();
    const next = vi.fn() as unknown as NextFunction;
    await expect(guard(request, response, next)).rejects.toMatchObject({
      statusCode: 429,
      code: 'RATE_LIMITED',
      message: GENERIC,
    });
    expect(next).not.toHaveBeenCalled();
    expect(headers).toEqual({ 'Retry-After': '42' });
  });
});
