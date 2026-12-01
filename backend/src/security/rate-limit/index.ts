import type { NextFunction, Request, Response } from 'express';
import { env } from '../../config/env';
import { HttpErrors } from '../../errors/app-error';
import { clientIp } from './client-ip';
import { RateLimiter, isRateLimited, type RateLimitDecision, type RequestBudget } from './limiter';
import {
  DISABLED_INVALID_CONFIG_MESSAGE,
  rateLimitConfigSummary,
  reportRateLimitConfig,
  type RateLimitConfig,
} from './config';
import { MemoryRateLimitStore, type RateLimitStore } from './store';
import { UpstashRateLimitStore } from './upstash-store';

/**
 * Proteção contra tentativas repetidas no login e no cadastro (Issue #41).
 * Desativada por padrão (`RATE_LIMIT_MODE=off`): os middlewares apenas seguem adiante.
 */
/**
 * Armazenamento conforme a configuração: Upstash Redis (compartilhado entre instâncias) quando
 * ativo com `RATE_LIMIT_STORE=upstash`; memória do processo nos demais casos (inclusive `off`, em
 * que o armazenamento nem é consultado). Nenhuma conexão é aberta com o limitador desativado.
 */
export function createRateLimitStore(config: RateLimitConfig): RateLimitStore {
  if (config.mode !== 'off' && config.store === 'upstash' && config.upstash) {
    return UpstashRateLimitStore.fromConnection(config.upstash);
  }
  return new MemoryRateLimitStore();
}

reportRateLimitConfig(env.rateLimit);
let current = new RateLimiter(env.rateLimit, createRateLimitStore(env.rateLimit));

/** Intervalo mínimo entre lembretes de proteção desativada por configuração inválida (por instância). */
export const DISABLED_REMINDER_INTERVAL_MS = 60_000;
let lastDisabledReminder = Number.NEGATIVE_INFINITY;

/**
 * Com a proteção desativada por configuração inválida, lembra no log (no máximo uma vez por
 * minuto por instância) a cada login ou cadastro, para que a falha apareça em qualquer janela de
 * logs, e não só na partida da função.
 */
function remindIfDisabledByConfig(limiter: RateLimiter, now = Date.now()): void {
  if (limiter.config.diagnostics.status !== 'disabled_invalid_config') return;
  if (now - lastDisabledReminder < DISABLED_REMINDER_INTERVAL_MS) return;
  lastDisabledReminder = now;
  console.error(
    DISABLED_INVALID_CONFIG_MESSAGE,
    JSON.stringify(rateLimitConfigSummary(limiter.config)),
  );
}

/** Reinicia o intervalo dos lembretes (uso exclusivo em testes). */
export function resetDisabledReminder(): void {
  lastDisabledReminder = Number.NEGATIVE_INFINITY;
}

export function currentRateLimiter(): RateLimiter {
  return current;
}

/** Substitui o limitador (uso exclusivo em testes). */
export function setRateLimiter(limiter: RateLimiter): void {
  current = limiter;
}

function ipOf(request: Request, response: Response, limiter: RateLimiter): string {
  const known = response.locals.rateLimitIp as string | undefined;
  if (known) return known;
  const ip = clientIp(request, limiter.config.trustVercelHeader);
  response.locals.rateLimitIp = ip;
  return ip;
}

/** Um único orçamento de tempo por requisição, compartilhado por todas as verificações dela. */
function budgetOf(response: Response, limiter: RateLimiter): RequestBudget {
  const known = response.locals.rateLimitBudget as RequestBudget | undefined;
  if (known) return known;
  const budget = limiter.startBudget();
  response.locals.rateLimitBudget = budget;
  return budget;
}

/** Recusa com 429, mensagem genérica e `Retry-After`, sem indicar qual limite foi atingido. */
export function enforceDecision(response: Response, decision: RateLimitDecision): void {
  if (!isRateLimited(decision)) return;
  response.setHeader('Retry-After', String(decision.retryAfterSeconds));
  throw HttpErrors.tooManyRequests();
}

/** Antes da validação e do bcrypt: tentativas e falhas por IP. */
export async function loginRequestGuard(request: Request, response: Response, next: NextFunction) {
  const limiter = current;
  if (!limiter.enabled) {
    remindIfDisabledByConfig(limiter);
    return next();
  }
  enforceDecision(
    response,
    await limiter.checkLoginRequest(ipOf(request, response, limiter), budgetOf(response, limiter)),
  );
  next();
}

/** Depois da validação (e-mail normalizado) e antes do bcrypt: falhas por conta. */
export async function loginAccountGuard(request: Request, response: Response, next: NextFunction) {
  const limiter = current;
  if (!limiter.enabled) {
    remindIfDisabledByConfig(limiter);
    return next();
  }
  enforceDecision(
    response,
    await limiter.checkLoginAccount(String(request.body.email), budgetOf(response, limiter)),
  );
  next();
}

/** Resultado do login: falha conta para IP e conta; sucesso zera os contadores da conta. */
export async function recordLoginOutcome(
  request: Request,
  response: Response,
  succeeded: boolean,
): Promise<void> {
  const limiter = current;
  if (!limiter.enabled) return;
  const email = String(request.body.email);
  const budget = budgetOf(response, limiter);
  if (succeeded) await limiter.recordLoginSuccess(email, budget);
  else await limiter.recordLoginFailure(ipOf(request, response, limiter), email, budget);
  await limiter.finishRequest('login', budget);
}

/** Antes da validação e do bcrypt: cadastros por IP (janela curta e diária). */
export async function registerRequestGuard(
  request: Request,
  response: Response,
  next: NextFunction,
) {
  const limiter = current;
  if (!limiter.enabled) {
    remindIfDisabledByConfig(limiter);
    return next();
  }
  enforceDecision(
    response,
    await limiter.checkRegisterRequest(
      ipOf(request, response, limiter),
      budgetOf(response, limiter),
    ),
  );
  next();
}

/** Depois da validação: tentativas de cadastro com o mesmo e-mail. */
export async function registerEmailGuard(request: Request, response: Response, next: NextFunction) {
  const limiter = current;
  if (!limiter.enabled) {
    remindIfDisabledByConfig(limiter);
    return next();
  }
  enforceDecision(
    response,
    await limiter.checkRegisterEmail(String(request.body.email), budgetOf(response, limiter)),
  );
  await limiter.finishRequest('register', budgetOf(response, limiter));
  next();
}
