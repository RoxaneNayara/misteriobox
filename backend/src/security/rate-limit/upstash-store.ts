import { Redis } from '@upstash/redis';
import type { Clock, CounterState, RateLimitStore } from './store';

/**
 * Armazenamento compartilhado dos contadores no Upstash Redis (Issue #41, etapa 2).
 *
 * Cada operação de contagem é **um único script Lua**: o Redis executa o script inteiro de forma
 * atômica, então requisições simultâneas de instâncias serverless diferentes nunca perdem
 * incrementos nem criam janelas duplicadas.
 *
 * Comandos por operação, segundo o **modelo de contagem** adotado (baseado na documentação de custos
 * do Upstash, que contabiliza o `EVAL` e os comandos internos do script). É uma estimativa: o
 * faturamento real só pode ser confirmado no serviço gerenciado.
 * - `increment`: EVAL + INCR + PEXPIRE (1º da janela) ou EVAL + INCR + PTTL (demais) = 3;
 * - `get`: EVAL + GET (contador inexistente) = 2, ou EVAL + GET + PTTL = 3;
 * - `reset`: DEL = 1;
 * - `incrementMetric` (risco R2): HINCRBY = 1; na primeira escrita do dia por instância, um script
 *   atômico EVAL + HINCRBY + EXPIRE = 3 (incremento e expiração juntos, sem falha parcial).
 */
export const INCREMENT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  return {count, tonumber(ARGV[1])}
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {count, ttl}
`.trim();

/**
 * Métricas (R2): incremento e expiração no mesmo script. O Redis executa o script inteiro de uma
 * vez, então não existe hash incrementado sem expiração por falha entre os dois comandos.
 */
export const METRIC_WITH_TTL_SCRIPT = `
redis.call('HINCRBY', KEYS[1], ARGV[1], 1)
redis.call('EXPIRE', KEYS[1], ARGV[2])
return 1
`.trim();

export const GET_SCRIPT = `
local count = redis.call('GET', KEYS[1])
if not count then
  return nil
end
return {tonumber(count), redis.call('PTTL', KEYS[1])}
`.trim();

/** Subconjunto do cliente Upstash usado pelo adaptador (permite testar sem rede). */
export interface RedisScriptClient {
  eval<TArgs extends unknown[], TData = unknown>(
    script: string,
    keys: string[],
    args: TArgs,
  ): Promise<TData>;
  del(...keys: string[]): Promise<number>;
  hincrby(key: string, field: string, increment: number): Promise<number>;
}

export interface UpstashConnection {
  url: string;
  token: string;
}

function toCounter(result: unknown, now: number): CounterState | null {
  if (result === null || result === undefined) return null;
  if (!Array.isArray(result) || result.length !== 2) {
    throw Object.assign(new Error('Resposta inesperada do armazenamento.'), {
      name: 'RateLimitStoreError',
    });
  }
  const count = Number(result[0]);
  const ttl = Number(result[1]);
  if (!Number.isInteger(count) || !Number.isFinite(ttl)) {
    throw Object.assign(new Error('Resposta inesperada do armazenamento.'), {
      name: 'RateLimitStoreError',
    });
  }
  // PTTL negativo (chave sem expiração ou removida entre comandos): trata como janela encerrada.
  return { count, resetAt: now + Math.max(0, ttl) };
}

export class UpstashRateLimitStore implements RateLimitStore {
  constructor(
    private readonly client: RedisScriptClient,
    private readonly now: Clock = Date.now,
  ) {}

  /**
   * Cliente Upstash para o limitador: sem novas tentativas automáticas (o orçamento de tempo e o
   * disjuntor do limitador decidem) e sem telemetria. URL e token nunca são registrados.
   */
  static fromConnection({ url, token }: UpstashConnection): UpstashRateLimitStore {
    const client = new Redis({
      url,
      token,
      retry: false,
      enableTelemetry: false,
      automaticDeserialization: false,
    });
    return new UpstashRateLimitStore(client as unknown as RedisScriptClient);
  }

  async increment(key: string, windowMs: number): Promise<CounterState> {
    const result = await this.client.eval(INCREMENT_SCRIPT, [key], [String(windowMs)]);
    const state = toCounter(result, this.now());
    if (!state) {
      throw Object.assign(new Error('Resposta inesperada do armazenamento.'), {
        name: 'RateLimitStoreError',
      });
    }
    return state;
  }

  async get(key: string): Promise<CounterState | null> {
    return toCounter(await this.client.eval(GET_SCRIPT, [key], []), this.now());
  }

  async reset(key: string): Promise<void> {
    await this.client.del(key);
  }

  async incrementMetric(key: string, field: string, ttlSeconds?: number): Promise<void> {
    if (ttlSeconds === undefined) {
      await this.client.hincrby(key, field, 1);
      return;
    }
    await this.client.eval(METRIC_WITH_TTL_SCRIPT, [key], [field, String(ttlSeconds)]);
  }
}
