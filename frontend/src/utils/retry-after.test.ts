import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RETRY_AFTER_SECONDS,
  MAX_RETRY_AFTER_SECONDS,
  formatWait,
  normalizeWaitSeconds,
  parseRetryAfter,
  planWait,
} from './retry-after';

/** Issue #41 — espera indicada pela API em respostas 429. */
describe('parseRetryAfter', () => {
  const now = Date.parse('2026-11-30T12:00:00Z');

  it('lê segundos', () => {
    expect(parseRetryAfter('30', now)).toBe(30);
    expect(parseRetryAfter(' 600 ', now)).toBe(600);
    expect(parseRetryAfter('0', now)).toBe(0);
  });

  it('lê data HTTP, arredondando para cima, e nunca devolve valor negativo', () => {
    expect(parseRetryAfter('Mon, 30 Nov 2026 12:00:45 GMT', now)).toBe(45);
    expect(parseRetryAfter('Mon, 30 Nov 2026 11:59:00 GMT', now)).toBe(0);
  });

  it('ignora ausência e valores inválidos', () => {
    for (const value of [null, undefined, '', '   ', '-5', '1.5', 'depois', 'NaN']) {
      expect(parseRetryAfter(value, now)).toBeUndefined();
    }
  });
});

describe('normalizeWaitSeconds', () => {
  it('usa a espera padrão quando a API não informa', () => {
    expect(normalizeWaitSeconds(undefined)).toBe(DEFAULT_RETRY_AFTER_SECONDS);
    expect(normalizeWaitSeconds(Number.NaN)).toBe(DEFAULT_RETRY_AFTER_SECONDS);
  });

  it('mantém entre 1 s e 15 min', () => {
    expect(normalizeWaitSeconds(0)).toBe(1);
    expect(normalizeWaitSeconds(29.2)).toBe(30);
    expect(normalizeWaitSeconds(86_400)).toBe(MAX_RETRY_AFTER_SECONDS);
  });
});

describe('planWait — esperas acima de 15 min não são anunciadas como liberadas', () => {
  it('marca como limitada só a espera acima de 15 min', () => {
    expect(planWait(30)).toEqual({ seconds: 30, capped: false });
    expect(planWait(MAX_RETRY_AFTER_SECONDS)).toEqual({
      seconds: MAX_RETRY_AFTER_SECONDS,
      capped: false,
    });
    expect(planWait(MAX_RETRY_AFTER_SECONDS + 0.5)).toEqual({
      seconds: MAX_RETRY_AFTER_SECONDS,
      capped: true,
    });
    // Limite diário de cadastro por IP: até 24 h.
    expect(planWait(86_400)).toEqual({ seconds: MAX_RETRY_AFTER_SECONDS, capped: true });
  });

  it('sem Retry-After ou com valor inválido usa a espera padrão, sem marcar como limitada', () => {
    expect(planWait(undefined)).toEqual({ seconds: DEFAULT_RETRY_AFTER_SECONDS, capped: false });
    expect(planWait(Number.POSITIVE_INFINITY)).toEqual({
      seconds: DEFAULT_RETRY_AFTER_SECONDS,
      capped: false,
    });
  });
});

describe('formatWait', () => {
  it.each([
    [1, '1 segundo'],
    [30, '30 segundos'],
    [60, '1 minuto'],
    [65, '1 minuto e 5 segundos'],
    [61, '1 minuto e 1 segundo'],
    [600, '10 minutos'],
    [0, '0 segundos'],
  ])('%i s → %s', (seconds, text) => {
    expect(formatWait(seconds)).toBe(text);
  });
});
