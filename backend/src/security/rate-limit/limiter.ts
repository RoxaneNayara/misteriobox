import { createHmac } from 'node:crypto';
import { describeDatabaseError } from '../../errors/database-errors';
import {
  DEFAULT_TELEMETRY_TIMEOUT_MS,
  RATE_LIMIT_METRICS_RETENTION_DAYS,
  type RateLimitConfig,
  type RateLimitRule,
} from './config';
import type { Clock, CounterState, RateLimitStore } from './store';

export type RateLimitDecision =
  { allowed: true } | { allowed: false; retryAfterSeconds: number; bucket: string };

export type RateLimitBlock = Extract<RateLimitDecision, { allowed: false }>;

/**
 * Decisão de recusa. Guarda de tipo explícita: funciona com ou sem `strictNullChecks` (o builder
 * da Vercel já compilou a função com `strict: false`, em que `if (decision.allowed)` não restringe
 * a união; ver `scripts/typecheck-vercel.mjs`).
 */
export function isRateLimited(decision: RateLimitDecision): decision is RateLimitBlock {
  return decision.allowed === false;
}

/**
 * Orçamento de tempo de uma requisição: todas as operações do limitador nessa requisição
 * compartilham o mesmo prazo. Depois de uma falha, as operações seguintes da requisição são puladas.
 */
export interface RequestBudget {
  deadline: number;
  failed: boolean;
  /** Tempo gasto pelo limitador nesta requisição (soma das etapas; operações paralelas contam uma vez). */
  limiterMs: number;
}

/** Tipo de requisição, para as métricas de latência (`RATE_LIMIT_METRICS=full`). */
export type RateLimitRequestKind = 'login' | 'register';

/** Faixas de latência do limitador por requisição (limites provisórios; ver E2 no guia). */
export function latencyBand(limiterMs: number, timeoutMs: number): string {
  if (limiterMs <= 50) return 'le50';
  if (limiterMs <= 200) return 'le200';
  if (limiterMs < timeoutMs) return `lt${timeoutMs}`;
  return 'budget_exhausted';
}

/** Data UTC (AAAA-MM-DD) da chave diária de métricas. */
export function metricsDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export interface RateLimitMetrics {
  /** Verificações feitas com o limitador ativo (`log` ou `enforce`). */
  checks: number;
  /** Requisições recusadas com 429 (`enforce`). */
  blocked: number;
  /** Requisições que seriam recusadas, mas seguiram (`log`). */
  simulatedBlocks: number;
  /** Falhas ou atrasos do armazenamento; a requisição seguiu (fail-open). */
  storeFailures: number;
  /** Operações puladas por orçamento esgotado, falha anterior na requisição ou disjuntor aberto. */
  skippedOperations: number;
  /** Aberturas do disjuntor (transição de fechado para aberto). */
  circuitOpenings: number;
  /** Falhas ou atrasos ao gravar métricas (telemetria). Não afetam a proteção nem o disjuntor. */
  telemetryFailures: number;
  /** Gravações de métricas puladas (disjuntor aberto, falha essencial ou orçamento esgotado). */
  skippedTelemetry: number;
}

/** Prazo padrão de uma gravação de métricas (ver `RateLimitConfig.telemetryTimeoutMs`). */
export const TELEMETRY_TIMEOUT_MS = DEFAULT_TELEMETRY_TIMEOUT_MS;

/** Intervalo mínimo entre registros de falha de telemetria, por instância. */
export const TELEMETRY_LOG_INTERVAL_MS = 60_000;

type Logger = Pick<Console, 'warn' | 'error'>;

type BlockEvent = 'block' | 'simulated_block';

const ALLOW: RateLimitDecision = { allowed: true };

/**
 * Limitador de tentativas de login e cadastro (Issue #41).
 *
 * - Login: limite de tentativas por IP, de falhas por IP e de falhas por conta. Ao atingir o limite
 *   de falhas da conta, a conta entra em espera curta (uma tentativa a cada
 *   `accountCooldownSeconds`, de qualquer origem) em vez de bloqueio permanente. O sucesso zera os
 *   contadores da conta. Risco residual: durante um ataque contínuo, o atacante pode ocupar esses
 *   intervalos e o jogador legítimo pode receber 429 repetidamente até o ataque parar.
 * - Cadastro: limites por IP (curto e diário) e por e-mail.
 * - Chaves com HMAC e prefixo por ambiente; nenhum e-mail ou IP é gravado ou registrado em texto.
 * - Tempo: um único orçamento por requisição (`timeoutMs`) para todas as operações; operações
 *   independentes rodam em paralelo. Falha ou atraso do armazenamento: a requisição segue
 *   (fail-open), a falha é registrada sem dados sensíveis e um disjuntor faz a instância pular o
 *   armazenamento por `circuitOpenSeconds`, sem acumular esperas.
 */
export class RateLimiter {
  readonly metrics: RateLimitMetrics = {
    checks: 0,
    blocked: 0,
    simulatedBlocks: 0,
    storeFailures: 0,
    skippedOperations: 0,
    circuitOpenings: 0,
    telemetryFailures: 0,
    skippedTelemetry: 0,
  };

  private telemetryLoggedAt = Number.NEGATIVE_INFINITY;

  /** Até quando (tempo real) o disjuntor fica aberto após uma falha do armazenamento. */
  private circuitOpenUntil = 0;

  /** Hashes diários de métricas cuja expiração esta instância já definiu. */
  private readonly expiringMetricKeys = new Set<string>();

  /**
   * @param now relógio das janelas de contagem (simulável nos testes)
   * @param realNow relógio monotônico real, usado no orçamento de tempo e no disjuntor
   */
  constructor(
    readonly config: RateLimitConfig,
    private readonly store: RateLimitStore,
    private readonly now: Clock = Date.now,
    private readonly logger: Logger = console,
    private readonly realNow: Clock = () => performance.now(),
  ) {}

  /** Novo orçamento de tempo para uma requisição. */
  startBudget(): RequestBudget {
    return { deadline: this.realNow() + this.config.timeoutMs, failed: false, limiterMs: 0 };
  }

  get enabled(): boolean {
    return this.config.mode !== 'off';
  }

  /** Chave opaca: prefixo do ambiente + nome do contador + HMAC-SHA256 do identificador. */
  key(bucket: string, identifier: string): string {
    const digest = createHmac('sha256', this.config.keySecret ?? '')
      .update(`${bucket}:${identifier}`)
      .digest('hex');
    return `${this.config.keyPrefix}${bucket}:${digest}`;
  }

  async checkLoginRequest(ip: string, budget = this.startBudget()): Promise<RateLimitDecision> {
    if (!this.enabled) return ALLOW;
    return this.timed(budget, async () => {
      const { ip: ipRule, ipFailures } = this.config.login;
      const [attempts, failures] = await Promise.all([
        this.safe(
          () => this.store.increment(this.key('login-ip', ip), ipRule.windowSeconds * 1000),
          budget,
        ),
        this.safe(() => this.store.get(this.key('login-ip-fail', ip)), budget),
      ]);
      return this.decide(budget, [
        this.overLimit('login-ip', attempts, ipRule.max, false),
        this.overLimit('login-ip-fail', failures, ipFailures.max, true),
      ]);
    });
  }

  async checkLoginAccount(email: string, budget = this.startBudget()): Promise<RateLimitDecision> {
    if (!this.enabled) return ALLOW;
    return this.timed(budget, async () => {
      const account = normalizeEmail(email);
      const { accountFailures, accountCooldownSeconds } = this.config.login;
      const failures = await this.safe(
        () => this.store.get(this.key('login-account-fail', account)),
        budget,
      );
      if (!failures || failures.count < accountFailures.max) return ALLOW;
      // Limite de falhas atingido: uma tentativa por intervalo, vinda de qualquer origem (sem bloqueio
      // permanente). Risco residual: sob ataque contínuo, o atacante pode ocupar esses intervalos.
      const cooldown = await this.safe(
        () =>
          this.store.increment(
            this.key('login-account-cooldown', account),
            accountCooldownSeconds * 1000,
          ),
        budget,
      );
      return this.decide(budget, [this.overLimit('login-account-cooldown', cooldown, 1, false)]);
    });
  }

  async recordLoginFailure(ip: string, email: string, budget = this.startBudget()): Promise<void> {
    if (!this.enabled) return;
    await this.timed(budget, async () => {
      const { ipFailures, accountFailures } = this.config.login;
      await Promise.all([
        this.safe(
          () =>
            this.store.increment(this.key('login-ip-fail', ip), ipFailures.windowSeconds * 1000),
          budget,
        ),
        this.safe(
          () =>
            this.store.increment(
              this.key('login-account-fail', normalizeEmail(email)),
              accountFailures.windowSeconds * 1000,
            ),
          budget,
        ),
      ]);
    });
  }

  async recordLoginSuccess(email: string, budget = this.startBudget()): Promise<void> {
    if (!this.enabled) return;
    await this.timed(budget, async () => {
      const account = normalizeEmail(email);
      await Promise.all([
        this.safe(() => this.store.reset(this.key('login-account-fail', account)), budget),
        this.safe(() => this.store.reset(this.key('login-account-cooldown', account)), budget),
      ]);
    });
  }

  async checkRegisterRequest(ip: string, budget = this.startBudget()): Promise<RateLimitDecision> {
    if (!this.enabled) return ALLOW;
    return this.timed(budget, async () => {
      const { ip: shortRule, ipDaily } = this.config.register;
      const [short, daily] = await Promise.all([
        this.safe(
          () => this.store.increment(this.key('register-ip', ip), shortRule.windowSeconds * 1000),
          budget,
        ),
        this.safe(
          () =>
            this.store.increment(this.key('register-ip-daily', ip), ipDaily.windowSeconds * 1000),
          budget,
        ),
      ]);
      return this.decide(budget, [
        this.overLimit('register-ip', short, shortRule.max, false),
        this.overLimit('register-ip-daily', daily, ipDaily.max, false),
      ]);
    });
  }

  async checkRegisterEmail(email: string, budget = this.startBudget()): Promise<RateLimitDecision> {
    if (!this.enabled) return ALLOW;
    return this.timed(budget, async () => {
      const { email: emailRule } = this.config.register;
      const attempts = await this.safe(
        () =>
          this.store.increment(
            this.key('register-email', normalizeEmail(email)),
            emailRule.windowSeconds * 1000,
          ),
        budget,
      );
      return this.decide(budget, [
        this.overLimit('register-email', attempts, emailRule.max, false),
      ]);
    });
  }

  /**
   * Contador acima do limite? Para tentativas (contadas antes), o limite é excedido quando o total
   * passa de `max`; para falhas (contadas depois), quando já chegou a `max`.
   */
  private overLimit(
    bucket: string,
    state: CounterState | null | undefined,
    max: number,
    failureCounter: boolean,
  ): RateLimitDecision {
    if (!state) return ALLOW;
    const exceeded = failureCounter ? state.count >= max : state.count > max;
    if (!exceeded) return ALLOW;
    const retryAfterSeconds = Math.max(1, Math.ceil((state.resetAt - this.now()) / 1000));
    return { allowed: false, retryAfterSeconds, bucket };
  }

  private async decide(
    budget: RequestBudget,
    decisions: RateLimitDecision[],
  ): Promise<RateLimitDecision> {
    this.metrics.checks += 1;
    const blocks = decisions.filter(
      (decision): decision is Extract<RateLimitDecision, { allowed: false }> => !decision.allowed,
    );
    if (blocks.length === 0) return ALLOW;
    const strongest = blocks.reduce((a, b) => (b.retryAfterSeconds > a.retryAfterSeconds ? b : a));
    if (this.config.mode === 'log') {
      this.metrics.simulatedBlocks += 1;
      await this.recordBlock('simulated_block', strongest, budget);
      return ALLOW;
    }
    this.metrics.blocked += 1;
    await this.recordBlock('block', strongest, budget);
    return strongest;
  }

  /**
   * Evento de bloqueio (real ou simulado): uma linha de log estruturada e, com métricas ativas, +1
   * no contador diário. Sem e-mail, IP, chave ou HMAC: só o nome do contador.
   */
  private async recordBlock(
    event: BlockEvent,
    decision: Extract<RateLimitDecision, { allowed: false }>,
    budget: RequestBudget,
  ): Promise<void> {
    this.logger.warn(
      event === 'block'
        ? '[ratelimit] tentativa recusada:'
        : '[ratelimit] bloqueio simulado (modo log):',
      JSON.stringify({
        event,
        mode: this.config.mode,
        bucket: decision.bucket,
        retryAfterSeconds: decision.retryAfterSeconds,
      }),
    );
    if (this.config.metrics !== 'off')
      await this.writeMetric(`${event}:${decision.bucket}`, budget);
  }

  /**
   * Faixa de latência do limitador na requisição concluída (`RATE_LIMIT_METRICS=full`). Chamado
   * no fim do login (após registrar o resultado) e do cadastro (após a última verificação).
   */
  async finishRequest(kind: RateLimitRequestKind, budget: RequestBudget): Promise<void> {
    if (!this.enabled || this.config.metrics !== 'full') return;
    const band = latencyBand(budget.limiterMs, this.config.timeoutMs);
    await this.writeMetric(`requests:${kind}:${band}`, budget);
  }

  /**
   * +1 no hash diário de métricas (telemetria). Separada das operações essenciais:
   * - uma falha aqui **não** abre o disjuntor nem marca a requisição como falha; a proteção segue;
   * - respeita o orçamento da requisição, limitada a `telemetryTimeoutMs` (150 ms);
   * - é pulada quando o armazenamento essencial já falhou (disjuntor aberto ou falha na requisição);
   * - falhas do próprio armazenamento não podem ser contadas nele: ficam no log e na instância.
   */
  private async writeMetric(field: string, budget: RequestBudget): Promise<void> {
    const remaining = budget.deadline - this.realNow();
    if (this.realNow() < this.circuitOpenUntil || budget.failed || remaining <= 0) {
      this.metrics.skippedTelemetry += 1;
      return;
    }
    const key = `${this.config.keyPrefix}metrics:${metricsDay(this.now())}`;
    const ttl = this.expiringMetricKeys.has(key)
      ? undefined
      : RATE_LIMIT_METRICS_RETENTION_DAYS * 24 * 60 * 60;
    try {
      await this.withTimeout(
        () => this.store.incrementMetric(key, field, ttl),
        Math.min(remaining, this.config.telemetryTimeoutMs),
      );
      // Só depois do sucesso: se falhar, a próxima escrita pede a expiração de novo.
      if (ttl !== undefined) this.expiringMetricKeys.add(key);
    } catch (error) {
      this.metrics.telemetryFailures += 1;
      const current = this.realNow();
      if (current - this.telemetryLoggedAt >= TELEMETRY_LOG_INTERVAL_MS) {
        this.telemetryLoggedAt = current;
        const { name, code } = describeDatabaseError(error);
        this.logger.warn(
          '[ratelimit] falha ao gravar métricas; proteção não afetada:',
          JSON.stringify({
            event: 'telemetry_failure',
            mode: this.config.mode,
            name,
            code,
            telemetryFailures: this.metrics.telemetryFailures,
          }),
        );
      }
    }
  }

  /** Executa `operation` com prazo; rejeita com `RateLimitTimeout` quando o prazo acaba. */
  private async withTimeout<T>(operation: () => Promise<T>, ms: number): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        operation(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(Object.assign(new Error('timeout'), { name: 'RateLimitTimeout' })),
            ms,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Mede o tempo de uma etapa do limitador (as operações internas podem ser paralelas). */
  private async timed<T>(budget: RequestBudget, step: () => Promise<T>): Promise<T> {
    const started = this.realNow();
    try {
      return await step();
    } finally {
      budget.limiterMs += this.realNow() - started;
    }
  }

  /**
   * Executa uma operação no armazenamento dentro do orçamento da requisição. Devolve `undefined`
   * (a requisição segue) quando o disjuntor está aberto, quando a requisição já teve uma falha,
   * quando o orçamento acabou ou quando a operação falha ou excede o tempo restante.
   */
  private async safe<T>(
    operation: () => Promise<T>,
    budget: RequestBudget,
  ): Promise<T | undefined> {
    const remaining = budget.deadline - this.realNow();
    if (this.realNow() < this.circuitOpenUntil || budget.failed || remaining <= 0) {
      this.metrics.skippedOperations += 1;
      return undefined;
    }
    try {
      return await this.withTimeout(operation, remaining);
    } catch (error) {
      this.metrics.storeFailures += 1;
      const alreadyFailed = budget.failed;
      const circuitWasClosed = this.realNow() >= this.circuitOpenUntil;
      budget.failed = true;
      this.circuitOpenUntil = this.realNow() + this.config.circuitOpenSeconds * 1000;
      if (!alreadyFailed) {
        const { name, code } = describeDatabaseError(error);
        this.logger.error(
          '[ratelimit] armazenamento indisponível; requisição liberada (fail-open):',
          JSON.stringify({
            event: 'store_failure',
            mode: this.config.mode,
            name,
            code,
            circuitOpenSeconds: this.config.circuitOpenSeconds,
          }),
        );
      }
      if (circuitWasClosed) {
        this.metrics.circuitOpenings += 1;
        this.logger.error(
          '[ratelimit] disjuntor aberto; limitador pulado nesta instância:',
          JSON.stringify({
            event: 'circuit_open',
            mode: this.config.mode,
            circuitOpenSeconds: this.config.circuitOpenSeconds,
            storeFailures: this.metrics.storeFailures,
          }),
        );
      }
      return undefined;
    }
  }
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export type { RateLimitRule };
