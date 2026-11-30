import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, apiRequest, isRateLimitedError } from './client';

/**
 * Issue #41 — cliente HTTP com respostas 429 (fetch simulado; sem rede).
 * Os demais erros mantêm o comportamento atual.
 */
function respond(status: number, body: unknown, headers: Record<string, string> = {}) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(body), { status, headers })),
  );
}

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Executa a requisição e devolve o erro lançado (falha se não houver erro). */
async function failure(request: Promise<unknown>): Promise<ApiError> {
  try {
    await request;
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    return error as ApiError;
  }
  throw new Error('a requisição deveria falhar');
}

const rateLimited = { error: { code: 'RATE_LIMITED', message: 'Muitas tentativas.' } };

describe('apiRequest — HTTP 429', () => {
  it('expõe o tempo de espera de Retry-After', async () => {
    respond(429, rateLimited, { 'Retry-After': '30' });
    const error = await failure(apiRequest('/auth/login', { method: 'POST', body: {} }));
    expect(error).toBeInstanceOf(ApiError);
    expect(isRateLimitedError(error)).toBe(true);
    expect(error).toMatchObject({ status: 429, code: 'RATE_LIMITED', retryAfterSeconds: 30 });
  });

  it('sem Retry-After, o tempo fica indefinido (a tela usa a espera padrão)', async () => {
    respond(429, rateLimited);
    const error = await failure(apiRequest('/auth/register', { method: 'POST', body: {} }));
    expect(isRateLimitedError(error)).toBe(true);
    expect(error.retryAfterSeconds).toBeUndefined();
  });
});

describe('apiRequest — demais erros inalterados', () => {
  it('401 de credenciais incorretas não é tratado como 429', async () => {
    respond(401, {
      error: { code: 'INVALID_CREDENTIALS', message: 'E-mail ou senha incorretos.' },
    });
    const error = await failure(
      apiRequest('/auth/login', {
        method: 'POST',
        body: {},
        handleUnauthorized: false,
      }),
    );
    expect(isRateLimitedError(error)).toBe(false);
    expect(error).toMatchObject({ status: 401, code: 'INVALID_CREDENTIALS' });
    expect(error.retryAfterSeconds).toBeUndefined();
  });

  it('erro de validação mantém detalhes e mensagem', async () => {
    respond(400, {
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Dados da requisição inválidos.',
        details: [{ field: 'email', message: 'Informe um e-mail válido.' }],
      },
    });
    const error = await failure(apiRequest('/auth/register', { method: 'POST', body: {} }));
    expect(error).toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
    expect(error.details).toHaveLength(1);
  });

  it('falha de rede continua com status 0', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new TypeError('failed'))),
    );
    const error = await failure(apiRequest('/health'));
    expect(error).toMatchObject({ status: 0, code: 'NETWORK_ERROR' });
    expect(isRateLimitedError(error)).toBe(false);
  });
});
