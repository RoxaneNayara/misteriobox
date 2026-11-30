/**
 * Espera indicada pela API quando há muitas tentativas (HTTP 429, Issue #41).
 *
 * `Retry-After` pode vir em segundos ("30") ou como data HTTP. Valores ausentes ou inválidos usam
 * uma espera padrão; valores muito altos são limitados para não travar a tela por tempo excessivo.
 * Nesse caso (`capped`), a tela não anuncia que já é possível tentar: a API pode continuar recusando.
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
  return planWait(seconds).seconds;
}

export interface WaitPlan {
  /** Tempo, em segundos, durante o qual a tela suspende o envio (entre 1 s e 15 min). */
  seconds: number;
  /**
   * A espera indicada pela API passa de 15 min (ex.: limite diário de cadastro, até 24 h). A tela
   * não sabe quando o envio voltará a ser aceito, então não pode anunciar a liberação.
   */
  capped: boolean;
}

export function planWait(seconds: number | undefined): WaitPlan {
  if (seconds === undefined || !Number.isFinite(seconds)) {
    return { seconds: DEFAULT_RETRY_AFTER_SECONDS, capped: false };
  }
  const wanted = Math.max(1, Math.ceil(seconds));
  return {
    seconds: Math.min(MAX_RETRY_AFTER_SECONDS, wanted),
    capped: wanted > MAX_RETRY_AFTER_SECONDS,
  };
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
