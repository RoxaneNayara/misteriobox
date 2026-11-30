import { useCallback, useEffect, useState } from 'react';
import { planWait } from '../utils/retry-after';

/**
 * Contagem regressiva da espera depois de um HTTP 429 (Issue #41). A tela continua utilizável:
 * só o envio do formulário fica suspenso até o fim da espera.
 */
export function useRetryCountdown() {
  const [until, setUntil] = useState<number | null>(null);
  const [initialSeconds, setInitialSeconds] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [finished, setFinished] = useState(false);
  const [capped, setCapped] = useState(false);

  const remaining = until === null ? 0 : Math.max(0, Math.ceil((until - now) / 1000));
  const waiting = until !== null && remaining > 0;

  useEffect(() => {
    if (until === null) return undefined;
    const timer = window.setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= until) {
        setUntil(null);
        setFinished(true);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [until]);

  const start = useCallback((retryAfterSeconds: number | undefined) => {
    const { seconds, capped: longWait } = planWait(retryAfterSeconds);
    const current = Date.now();
    setNow(current);
    setInitialSeconds(seconds);
    setCapped(longWait);
    setFinished(false);
    setUntil(current + seconds * 1000);
  }, []);

  /** Limpa o aviso de espera concluída (ex.: ao enviar de novo). */
  const clear = useCallback(() => setFinished(false), []);

  return { waiting, remaining, initialSeconds, capped, finished, start, clear };
}
