/**
 * Configuração do limitador de tentativas (Issue #41). Desativado por padrão (`off`) em todos os
 * ambientes: só é ativado com variáveis explícitas, após aprovação.
 */
type EnvSource = Record<string, string | undefined>;

export type RateLimitMode = 'off' | 'log' | 'enforce';
export type RateLimitStoreKind = 'memory';

export interface RateLimitRule {
  max: number;
  windowSeconds: number;
}

export interface RateLimitConfig {
  /** `off`: sem efeito; `log`: conta e registra o que seria bloqueado; `enforce`: bloqueia. */
  mode: RateLimitMode;
  store: RateLimitStoreKind;
  /** Segredo do HMAC que protege as chaves (e-mail e IP nunca são gravados em texto). */
  keySecret: string | undefined;
  /** Prefixo por ambiente, para isolar Production, Preview, local e testes. */
  keyPrefix: string;
  /**
   * Orçamento de tempo **total por requisição** para todas as operações do limitador. Esgotado o
   * orçamento, as operações restantes são puladas e a requisição segue (fail-open).
   */
  timeoutMs: number;
  /** Após uma falha do armazenamento, a instância pula o limitador por N segundos (disjuntor). */
  circuitOpenSeconds: number;
  /** Na Vercel, o IP do cliente vem de `x-vercel-forwarded-for` (cabeçalho controlado pela Vercel). */
  trustVercelHeader: boolean;
  login: {
    ip: RateLimitRule;
    ipFailures: RateLimitRule;
    accountFailures: RateLimitRule;
    /** Depois do limite de falhas da conta: no máximo 1 tentativa a cada N segundos (sem bloqueio rígido). */
    accountCooldownSeconds: number;
  };
  register: {
    ip: RateLimitRule;
    ipDaily: RateLimitRule;
    email: RateLimitRule;
  };
}

export const MIN_RATE_LIMIT_SECRET_LENGTH = 32;

function readPositiveInteger(source: EnvSource, name: string, fallback: number): number {
  const raw = source[name]?.trim();
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  if (!/^\d+$/.test(raw) || value <= 0) {
    throw new Error(`Variável de ambiente ${name} inválida: use um número inteiro positivo.`);
  }
  return value;
}

function rule(
  source: EnvSource,
  prefix: string,
  max: number,
  windowSeconds: number,
): RateLimitRule {
  return {
    max: readPositiveInteger(source, `${prefix}_MAX`, max),
    windowSeconds: readPositiveInteger(source, `${prefix}_WINDOW_SECONDS`, windowSeconds),
  };
}

export function loadRateLimitConfig(source: EnvSource, deployed: boolean): RateLimitConfig {
  const rawMode = (source.RATE_LIMIT_MODE?.trim() || 'off').toLowerCase();
  if (!['off', 'log', 'enforce'].includes(rawMode)) {
    throw new Error('RATE_LIMIT_MODE inválida: use off, log ou enforce.');
  }
  const mode = rawMode as RateLimitMode;

  const rawStore = (source.RATE_LIMIT_STORE?.trim() || 'memory').toLowerCase();
  if (rawStore !== 'memory') {
    throw new Error(
      'RATE_LIMIT_STORE inválida: nesta versão só existe "memory" (o armazenamento compartilhado será adicionado em etapa posterior).',
    );
  }

  const keySecret = source.RATE_LIMIT_KEY_SECRET?.trim() || undefined;
  if (mode !== 'off') {
    if (!keySecret || keySecret.length < MIN_RATE_LIMIT_SECRET_LENGTH) {
      throw new Error(
        `RATE_LIMIT_KEY_SECRET é obrigatória com pelo menos ${MIN_RATE_LIMIT_SECRET_LENGTH} caracteres quando RATE_LIMIT_MODE não é off.`,
      );
    }
    if (deployed && rawStore === 'memory') {
      throw new Error(
        'RATE_LIMIT_STORE=memory não protege um ambiente publicado (várias instâncias serverless). Mantenha RATE_LIMIT_MODE=off até configurar o armazenamento compartilhado.',
      );
    }
  }

  const environment = source.VERCEL_ENV?.trim() || (deployed ? 'production' : 'local');
  return {
    mode,
    store: 'memory',
    keySecret,
    keyPrefix: `mb:${environment}:rl:`,
    timeoutMs: readPositiveInteger(source, 'RATE_LIMIT_TIMEOUT_MS', 800),
    circuitOpenSeconds: readPositiveInteger(source, 'RATE_LIMIT_CIRCUIT_OPEN_SECONDS', 10),
    trustVercelHeader: source.VERCEL === '1',
    login: {
      ip: rule(source, 'RATE_LIMIT_LOGIN_IP', 60, 300),
      ipFailures: rule(source, 'RATE_LIMIT_LOGIN_IP_FAILURES', 30, 900),
      accountFailures: rule(source, 'RATE_LIMIT_LOGIN_ACCOUNT_FAILURES', 10, 900),
      accountCooldownSeconds: readPositiveInteger(
        source,
        'RATE_LIMIT_LOGIN_ACCOUNT_COOLDOWN_SECONDS',
        30,
      ),
    },
    register: {
      ip: rule(source, 'RATE_LIMIT_REGISTER_IP', 40, 600),
      ipDaily: rule(source, 'RATE_LIMIT_REGISTER_IP_DAILY', 100, 86400),
      email: rule(source, 'RATE_LIMIT_REGISTER_EMAIL', 5, 3600),
    },
  };
}
