/**
 * Configuração do limitador de tentativas (Issue #41). Desativado por padrão (`off`) em todos os
 * ambientes: só é ativado com variáveis explícitas, após aprovação.
 */
type EnvSource = Record<string, string | undefined>;

export type RateLimitMode = 'off' | 'log' | 'enforce';
export type RateLimitStoreKind = 'memory' | 'upstash';
/**
 * Métricas agregadas no armazenamento (risco R2):
 * - `off`: nenhuma escrita extra (só logs);
 * - `events` (padrão): +1 comando por decisão de bloqueio real ou simulado;
 * - `full`: `events` + 1 comando por login ou cadastro concluído (faixa de latência do limitador).
 */
export type RateLimitMetricsLevel = 'off' | 'events' | 'full';

/** Retenção das métricas diárias no armazenamento. */
export const RATE_LIMIT_METRICS_RETENTION_DAYS = 30;

export interface RateLimitRule {
  max: number;
  windowSeconds: number;
}

export interface RateLimitConfig {
  /** `off`: sem efeito; `log`: conta e registra o que seria bloqueado; `enforce`: bloqueia. */
  mode: RateLimitMode;
  store: RateLimitStoreKind;
  /** Conexão com o Upstash Redis (somente com `store: 'upstash'`). Nunca registrar estes valores. */
  upstash: { url: string; token: string } | undefined;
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
  /** Métricas agregadas por dia no armazenamento (sem dados pessoais). */
  metrics: RateLimitMetricsLevel;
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
  if (rawStore !== 'memory' && rawStore !== 'upstash') {
    throw new Error('RATE_LIMIT_STORE inválida: use memory ou upstash.');
  }
  const store = rawStore as RateLimitStoreKind;
  const upstashUrl = source.UPSTASH_REDIS_REST_URL?.trim() || undefined;
  const upstashToken = source.UPSTASH_REDIS_REST_TOKEN?.trim() || undefined;

  const keySecret = source.RATE_LIMIT_KEY_SECRET?.trim() || undefined;
  if (mode !== 'off') {
    if (!keySecret || keySecret.length < MIN_RATE_LIMIT_SECRET_LENGTH) {
      throw new Error(
        `RATE_LIMIT_KEY_SECRET é obrigatória com pelo menos ${MIN_RATE_LIMIT_SECRET_LENGTH} caracteres quando RATE_LIMIT_MODE não é off.`,
      );
    }
    if (deployed && store === 'memory') {
      throw new Error(
        'RATE_LIMIT_STORE=memory não protege um ambiente publicado (várias instâncias serverless). Use RATE_LIMIT_STORE=upstash ou mantenha RATE_LIMIT_MODE=off.',
      );
    }
    if (store === 'upstash') {
      if (!upstashUrl || !upstashToken) {
        throw new Error(
          'UPSTASH_REDIS_REST_URL e UPSTASH_REDIS_REST_TOKEN são obrigatórias com RATE_LIMIT_STORE=upstash e o limitador ativo.',
        );
      }
      if (!/^https?:\/\//.test(upstashUrl) || (deployed && !upstashUrl.startsWith('https://'))) {
        throw new Error(
          'UPSTASH_REDIS_REST_URL inválida: use https:// (http:// só é aceito fora de ambiente publicado, para o emulador de testes).',
        );
      }
    }
  }

  const rawMetrics = (source.RATE_LIMIT_METRICS?.trim() || 'events').toLowerCase();
  if (!['off', 'events', 'full'].includes(rawMetrics)) {
    throw new Error('RATE_LIMIT_METRICS inválida: use off, events ou full.');
  }
  const metrics = rawMetrics as RateLimitMetricsLevel;

  const environment = source.VERCEL_ENV?.trim() || (deployed ? 'production' : 'local');
  return {
    mode,
    store,
    upstash:
      store === 'upstash' && upstashUrl && upstashToken
        ? { url: upstashUrl, token: upstashToken }
        : undefined,
    keySecret,
    keyPrefix: `mb:${environment}:rl:`,
    metrics,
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
