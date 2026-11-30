import { formatWait } from '../utils/retry-after';
import { ClockIcon } from './Icons';

interface RateLimitNoticeProps {
  id: string;
  waiting: boolean;
  finished: boolean;
  initialSeconds: number;
  remaining: number;
  testId: string;
}

/**
 * Aviso de espera após muitas tentativas (HTTP 429, Issue #41).
 *
 * Acessibilidade:
 * - a mensagem é anunciada **uma vez** (`role="alert"`), com o tempo inicial em palavras;
 * - a contagem regressiva fica visível e legível, mas não é reanunciada a cada segundo
 *   (`aria-live="off"`), para não sobrecarregar leitores de tela;
 * - ao terminar, o fim da espera é anunciado de forma educada (`role="status"`);
 * - o estado não depende de cor: há título em texto, ícone e tempo por extenso.
 *
 * A mensagem é genérica: não indica se a conta existe nem qual limite foi atingido.
 */
export function RateLimitNotice({
  id,
  waiting,
  finished,
  initialSeconds,
  remaining,
  testId,
}: RateLimitNoticeProps) {
  if (waiting) {
    return (
      <div className="alert alert--warning" id={id} data-testid={testId}>
        <span className="alert__icon" aria-hidden="true">
          <ClockIcon />
        </span>
        <div className="alert__body">
          <p className="alert__title" role="alert" data-testid={`${testId}-message`}>
            <strong>Aguarde um pouco.</strong> Houve muitas tentativas em pouco tempo. Por
            segurança, tente novamente em {formatWait(initialSeconds)}.
          </p>
          <p className="alert__detail" aria-live="off" data-testid={`${testId}-countdown`}>
            Tempo restante: {formatWait(remaining)}.
          </p>
        </div>
      </div>
    );
  }
  if (finished) {
    return (
      <p className="alert alert--info" role="status" data-testid={`${testId}-ready`}>
        Você já pode tentar novamente.
      </p>
    );
  }
  return null;
}
