import { isIP } from 'node:net';
import type { Request } from 'express';

/**
 * IP do cliente para o limitador (Issue #41), sem ativar `trust proxy` de forma global.
 *
 * - Na Vercel (`trustVercelHeader`), usa `x-vercel-forwarded-for`: a Vercel sobrescreve o
 *   cabeçalho de IP encaminhado e não repassa IPs informados pelo cliente, o que impede a
 *   falsificação. O valor precisa ser um IP válido.
 * - Fora da Vercel, qualquer cabeçalho é ignorado e vale o endereço da conexão.
 */
export function clientIp(request: Request, trustVercelHeader: boolean): string {
  if (trustVercelHeader) {
    const header = request.headers['x-vercel-forwarded-for'];
    const first = (Array.isArray(header) ? header[0] : header)?.split(',')[0]?.trim();
    if (first && isIP(stripMappedIpv4(first))) return normalizeIp(first);
  }
  return normalizeIp(request.socket.remoteAddress ?? 'desconhecido');
}

function stripMappedIpv4(ip: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  return mapped ? mapped[1] : ip;
}

/**
 * Normaliza o IP: IPv4 mapeado em IPv6 vira IPv4; IPv6 é agrupado pelo prefixo /64, para que a
 * troca de endereços dentro da mesma rede não escape do limite.
 */
export function normalizeIp(rawIp: string): string {
  const ip = stripMappedIpv4(rawIp.trim());
  if (isIP(ip) !== 6) return ip;
  const withoutZone = ip.split('%')[0];
  const [head, tail = ''] = withoutZone.split('::');
  const headParts = head ? head.split(':') : [];
  const tailParts = tail ? tail.split(':') : [];
  const missing = withoutZone.includes('::') ? 8 - headParts.length - tailParts.length : 0;
  const groups = [...headParts, ...Array<string>(missing).fill('0'), ...tailParts];
  const prefix = groups
    .slice(0, 4)
    .map((group) => group.toLowerCase().replace(/^0+(?=.)/, ''))
    .join(':');
  return `${prefix}::/64`;
}
