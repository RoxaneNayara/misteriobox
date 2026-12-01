/**
 * Configuração do limitador de tentativas (Issue #41). Desativado por padrão (`off`) em todos os
 * ambientes: só é ativado com variáveis explícitas, após aprovação.
 *
 * Configuração inválida (risco R1):
 * - fora de ambiente publicado (local, testes, CI): a carga falha na hora, para correção imediata;
 * - em ambiente publicado: a API continua disponível e a falha é sinalizada no log, sem valores:
 *   - erro que impede proteger com segurança (modo, armazenamento, segredo, credenciais ou URL):
 *     o limitador fica **desligado** (`disabled_invalid_config`);
 *   - limite numérico inválido: vale o padrão aprovado daquele campo (`active_with_defaults`).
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

/**
 * Prazo padrão de uma gravação de métricas: a telemetria nunca atrasa a resposta tanto quanto as
 * operações essenciais (provisório; ver E2 no guia).
 */
export const DEFAULT_TELEMETRY_TIMEOUT_MS = 150;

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
  /**
   * Prazo máximo de uma gravação de métricas, dentro do orçamento da requisição (provisório). Fixo
   * no código; só os testes o alteram.
   */
  telemetryTimeoutMs: number;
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
  /** Resultado da validação, para sinalização segura (somente nomes de variáveis e motivos). */
  diagnostics: RateLimitDiagnostics;
}

export type RateLimitProblemReason =
  'invalid_value' | 'missing' | 'too_short' | 'insecure_url' | 'unsafe_store';

/** Problema de configuração. Nunca contém o valor da variável. */
export interface RateLimitProblem {
  variable: string;
  reason: RateLimitProblemReason;
  message: string;
}

/**
 * - `off`: desligado por configuração;
 * - `active`: `log` ou `enforce`, configuração válida;
 * - `active_with_defaults`: ativo, mas algum limite numérico inválido foi trocado pelo padrão;
 * - `disabled_invalid_config`: a ativação foi pedida (ou o modo é inválido) e a configuração não
 *   permite proteger com segurança; o limitador ficou desligado (só em ambiente publicado).
 */
export type RateLimitConfigStatus =
  'off' | 'active' | 'active_with_defaults' | 'disabled_invalid_config';

export interface RateLimitDiagnostics {
  status: RateLimitConfigStatus;
  /** Modo pedido pela variável (`invalid` se o valor não for reconhecido). */
  requestedMode: RateLimitMode | 'invalid';
  /** Problemas que afetam a configuração em uso. */
  problems: RateLimitProblem[];
  /**
   * Com o limitador desligado e variáveis do limitador cadastradas (fase de preparação): problemas
   * que impediriam a ativação. Vazio quando a configuração está pronta.
   */
  activationProblems: RateLimitProblem[];
  /** Há variáveis de armazenamento ou segredo cadastradas (preparação para ativar). */
  prepared: boolean;
}

export const MIN_RATE_LIMIT_SECRET_LENGTH = 32;

function problem(
  variable: string,
  reason: RateLimitProblemReason,
  message: string,
): RateLimitProblem {
  return { variable, reason, message };
}

function readPositiveInteger(
  source: EnvSource,
  name: string,
  fallback: number,
  problems: RateLimitProblem[],
): number {
  const raw = source[name]?.trim();
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  if (!/^\d+$/.test(raw) || value <= 0) {
    problems.push(
      problem(
        name,
        'invalid_value',
        `Variável de ambiente ${name} inválida: use um número inteiro positivo.`,
      ),
    );
    return fallback;
  }
  return value;
}

function rule(
  source: EnvSource,
  prefix: string,
  max: number,
  windowSeconds: number,
  problems: RateLimitProblem[],
): RateLimitRule {
  return {
    max: readPositiveInteger(source, `${prefix}_MAX`, max, problems),
    windowSeconds: readPositiveInteger(source, `${prefix}_WINDOW_SECONDS`, windowSeconds, problems),
  };
}

/** O que falta para ativar com segurança (segredo, armazenamento e credenciais). */
function checkActivation(
  store: RateLimitStoreKind,
  keySecret: string | undefined,
  upstashUrl: string | undefined,
  upstashToken: string | undefined,
  deployed: boolean,
): RateLimitProblem[] {
  const problems: RateLimitProblem[] = [];
  if (!keySecret) {
    problems.push(
      problem(
        'RATE_LIMIT_KEY_SECRET',
        'missing',
        `RATE_LIMIT_KEY_SECRET é obrigatória com pelo menos ${MIN_RATE_LIMIT_SECRET_LENGTH} caracteres quando RATE_LIMIT_MODE não é off.`,
      ),
    );
  } else if (keySecret.length < MIN_RATE_LIMIT_SECRET_LENGTH) {
    problems.push(
      problem(
        'RATE_LIMIT_KEY_SECRET',
        'too_short',
        `RATE_LIMIT_KEY_SECRET é obrigatória com pelo menos ${MIN_RATE_LIMIT_SECRET_LENGTH} caracteres quando RATE_LIMIT_MODE não é off.`,
      ),
    );
  }
  if (deployed && store === 'memory') {
    problems.push(
      problem(
        'RATE_LIMIT_STORE',
        'unsafe_store',
        'RATE_LIMIT_STORE=memory não protege um ambiente publicado (várias instâncias serverless). Use RATE_LIMIT_STORE=upstash ou mantenha RATE_LIMIT_MODE=off.',
      ),
    );
  }
  if (store === 'upstash') {
    const missingMessage =
      'UPSTASH_REDIS_REST_URL e UPSTASH_REDIS_REST_TOKEN são obrigatórias com RATE_LIMIT_STORE=upstash e o limitador ativo.';
    if (!upstashUrl) problems.push(problem('UPSTASH_REDIS_REST_URL', 'missing', missingMessage));
    if (!upstashToken) {
      problems.push(problem('UPSTASH_REDIS_REST_TOKEN', 'missing', missingMessage));
    }
    if (
      upstashUrl &&
      (!/^https?:\/\//.test(upstashUrl) || (deployed && !upstashUrl.startsWith('https://')))
    ) {
      problems.push(
        problem(
          'UPSTASH_REDIS_REST_URL',
          'insecure_url',
          'UPSTASH_REDIS_REST_URL inválida: use https:// (http:// só é aceito fora de ambiente publicado, para o emulador de testes).',
        ),
      );
    }
  }
  return problems;
}

/**
 * Lê a configuração sem interromper a carga: devolve a configuração efetiva e o diagnóstico.
 * Em ambiente publicado, é este o resultado usado pela API (ver `loadRateLimitConfig`).
 */
export function resolveRateLimitConfig(source: EnvSource, deployed: boolean): RateLimitConfig {
  const blocking: RateLimitProblem[] = [];
  /** Problemas em ajustes (limites, tempos, nível de métricas): vale o padrão aprovado. */
  const adjustable: RateLimitProblem[] = [];

  const rawMode = (source.RATE_LIMIT_MODE?.trim() || 'off').toLowerCase();
  const modeValid = ['off', 'log', 'enforce'].includes(rawMode);
  if (!modeValid) {
    blocking.push(
      problem(
        'RATE_LIMIT_MODE',
        'invalid_value',
        'RATE_LIMIT_MODE inválida: use off, log ou enforce.',
      ),
    );
  }
  const requestedMode: RateLimitMode | 'invalid' = modeValid
    ? (rawMode as RateLimitMode)
    : 'invalid';

  const rawStore = (source.RATE_LIMIT_STORE?.trim() || 'memory').toLowerCase();
  const storeValid = rawStore === 'memory' || rawStore === 'upstash';
  const storeProblem = storeValid
    ? []
    : [
        problem(
          'RATE_LIMIT_STORE',
          'invalid_value',
          'RATE_LIMIT_STORE inválida: use memory ou upstash.',
        ),
      ];
  const store: RateLimitStoreKind = storeValid ? (rawStore as RateLimitStoreKind) : 'memory';
  const upstashUrl = source.UPSTASH_REDIS_REST_URL?.trim() || undefined;
  const upstashToken = source.UPSTASH_REDIS_REST_TOKEN?.trim() || undefined;
  const keySecret = source.RATE_LIMIT_KEY_SECRET?.trim() || undefined;

  const prepared = Boolean(
    source.RATE_LIMIT_STORE?.trim() || upstashUrl || upstashToken || keySecret,
  );
  const activation = [
    ...storeProblem,
    ...(storeValid ? checkActivation(store, keySecret, upstashUrl, upstashToken, deployed) : []),
  ];

  const wantsActive = requestedMode === 'log' || requestedMode === 'enforce';
  if (wantsActive) blocking.push(...activation);
  // Armazenamento desconhecido é erro mesmo com o limitador desligado (como antes).
  else if (requestedMode === 'off') blocking.push(...storeProblem);

  const timeoutMs = readPositiveInteger(source, 'RATE_LIMIT_TIMEOUT_MS', 800, adjustable);
  const circuitOpenSeconds = readPositiveInteger(
    source,
    'RATE_LIMIT_CIRCUIT_OPEN_SECONDS',
    10,
    adjustable,
  );
  const login = {
    ip: rule(source, 'RATE_LIMIT_LOGIN_IP', 60, 300, adjustable),
    ipFailures: rule(source, 'RATE_LIMIT_LOGIN_IP_FAILURES', 30, 900, adjustable),
    accountFailures: rule(source, 'RATE_LIMIT_LOGIN_ACCOUNT_FAILURES', 10, 900, adjustable),
    accountCooldownSeconds: readPositiveInteger(
      source,
      'RATE_LIMIT_LOGIN_ACCOUNT_COOLDOWN_SECONDS',
      30,
      adjustable,
    ),
  };
  const register = {
    ip: rule(source, 'RATE_LIMIT_REGISTER_IP', 40, 600, adjustable),
    ipDaily: rule(source, 'RATE_LIMIT_REGISTER_IP_DAILY', 100, 86400, adjustable),
    email: rule(source, 'RATE_LIMIT_REGISTER_EMAIL', 5, 3600, adjustable),
  };

  // Nível de métricas: ajuste como os limites numéricos. Valor inválido não compromete a proteção;
  // em ambiente publicado vale o padrão (`events`) e o problema é sinalizado (R1 + R2).
  const rawMetrics = (source.RATE_LIMIT_METRICS?.trim() || 'events').toLowerCase();
  const metricsValid = ['off', 'events', 'full'].includes(rawMetrics);
  if (!metricsValid) {
    adjustable.push(
      problem(
        'RATE_LIMIT_METRICS',
        'invalid_value',
        'RATE_LIMIT_METRICS inválida: use off, events ou full.',
      ),
    );
  }
  const metrics: RateLimitMetricsLevel = metricsValid
    ? (rawMetrics as RateLimitMetricsLevel)
    : 'events';

  let mode: RateLimitMode = 'off';
  let status: RateLimitConfigStatus = 'off';
  if (blocking.length > 0 && requestedMode !== 'off') {
    status = 'disabled_invalid_config';
  } else if (wantsActive) {
    mode = requestedMode;
    status = adjustable.length > 0 ? 'active_with_defaults' : 'active';
  }

  const environment = source.VERCEL_ENV?.trim() || (deployed ? 'production' : 'local');
  return {
    mode,
    store,
    upstash:
      mode !== 'off' && store === 'upstash' && upstashUrl && upstashToken
        ? { url: upstashUrl, token: upstashToken }
        : undefined,
    keySecret,
    keyPrefix: `mb:${environment}:rl:`,
    metrics,
    telemetryTimeoutMs: DEFAULT_TELEMETRY_TIMEOUT_MS,
    timeoutMs,
    circuitOpenSeconds,
    trustVercelHeader: source.VERCEL === '1',
    login,
    register,
    diagnostics: {
      status,
      requestedMode,
      problems: [...blocking, ...adjustable],
      activationProblems: requestedMode === 'off' && prepared ? activation : [],
      prepared,
    },
  };
}

/**
 * Configuração usada pela API. Fora de ambiente publicado, qualquer problema interrompe a carga
 * (correção imediata em desenvolvimento, testes e CI). Em ambiente publicado, nunca interrompe:
 * devolve a configuração degradada com o diagnóstico, sinalizado por `reportRateLimitConfig`.
 */
export function loadRateLimitConfig(source: EnvSource, deployed: boolean): RateLimitConfig {
  const config = resolveRateLimitConfig(source, deployed);
  const [first] = config.diagnostics.problems;
  if (!deployed && first) throw new Error(first.message);
  return config;
}

type ReportLogger = Pick<Console, 'info' | 'warn' | 'error'>;

/** Resumo seguro para log: só status, modos, nomes de variáveis e motivos (nunca valores). */
export function rateLimitConfigSummary(config: RateLimitConfig) {
  const { status, requestedMode, problems, activationProblems } = config.diagnostics;
  return {
    status,
    requestedMode,
    effectiveMode: config.mode,
    store: config.store,
    metrics: config.metrics,
    problems: problems.map(({ variable, reason }) => ({ variable, reason })),
    ...(activationProblems.length > 0
      ? {
          activationProblems: activationProblems.map(({ variable, reason }) => ({
            variable,
            reason,
          })),
        }
      : {}),
  };
}

export const DISABLED_INVALID_CONFIG_MESSAGE =
  '[ratelimit] CONFIGURAÇÃO INVÁLIDA: proteção contra tentativas de login e cadastro DESATIVADA. Corrija as variáveis indicadas e faça novo deploy:';

/** Sinaliza a configuração na carga da API. Não registra nada no caso comum (desligado, sem preparo). */
export function reportRateLimitConfig(
  config: RateLimitConfig,
  logger: ReportLogger = console,
): void {
  const summary = JSON.stringify(rateLimitConfigSummary(config));
  const { status, prepared, activationProblems } = config.diagnostics;
  if (status === 'disabled_invalid_config') {
    logger.error(DISABLED_INVALID_CONFIG_MESSAGE, summary);
  } else if (status === 'active_with_defaults') {
    logger.error(
      '[ratelimit] configuração parcialmente inválida: valores padrão aprovados aplicados aos limites indicados:',
      summary,
    );
  } else if (status === 'active') {
    logger.info('[ratelimit] limitador ativo:', summary);
  } else if (prepared && activationProblems.length > 0) {
    logger.warn(
      '[ratelimit] limitador desligado; a configuração cadastrada ainda impediria a ativação:',
      summary,
    );
  } else if (prepared) {
    logger.info('[ratelimit] limitador desligado; configuração pronta para ativação:', summary);
  }
}
