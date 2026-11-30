/**
 * Espera indicada pela API quando há muitas tentativas (HTTP 429, Issue #41).
 *
 * `Retry-After` pode vir em segundos ("30") ou como data HTTP. Valores ausentes ou inválidos usam
 * uma espera padrão; valores muito altos são limitados para não travar a tela por tempo excessivo
 * (a API continua recusando se a espera real for maior).
 */
export const DEFAULT_RETRY_AFTER_SECONDS = 60;
export const MAX_RETRY_AFTER_SECONDS = 15 * 60;

/** Ex.: "Mon, 30 Nov 2026 12:00:45 GMT" (RFC 9110, IMF-fixdate). */
const HTTP_DATE = /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

export function parseRetryAfter(
  header: string | null | undefined,
  nowMs: number,
): number | undefined {
  const value = header?.trim();
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Number(value);
  // Somente o formato de data HTTP (IMF-fixdate); Date.parse aceitaria valores como "-5" ou "1.5".
  if (!HTTP_DATE.test(value)) return undefined;
  const date = Date.parse(value);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, Math.ceil((date - nowMs) / 1000));
}

/** Espera efetiva em segundos: padrão quando ausente; entre 1 s e 15 min. */
export function normalizeWaitSeconds(seconds: number | undefined): number {
  if (seconds === undefined || !Number.isFinite(seconds)) return DEFAULT_RETRY_AFTER_SECONDS;
  return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(1, Math.ceil(seconds)));
}

/** Texto em português, legível por leitores de tela (ex.: "1 minuto e 5 segundos"). */
export function formatWait(totalSeconds: number): string {
  const seconds = Math.max(0, Math.ceil(totalSeconds));
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  const minuteText = minutes === 1 ? '1 minuto' : `${minutes} minutos`;
  const secondText = rest === 1 ? '1 segundo' : `${rest} segundos`;
  if (minutes === 0) return secondText;
  if (rest === 0) return minuteText;
  return `${minuteText} e ${secondText}`;
}
