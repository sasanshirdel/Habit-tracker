import { isIPv4, isIPv6 } from 'node:net';

// Client-address minimisation shared by the admin audit log (P10-05, ADR-0087) and the security
// signal store (P10-13, ADR-0099): only the network prefix of an address is ever stored.

/**
 * The network of a client address: IPv4 → `a.b.c.0/24`, IPv6 → its first 48 bits `x:y:z::/48`
 * (IPv4-mapped IPv6 is treated as IPv4). Anything else → `null`.
 */
export function ipNetworkPrefix(ip: string | null | undefined): string | null {
  if (typeof ip !== 'string') return null;
  let address = ip.trim();
  if (address.toLowerCase().startsWith('::ffff:') && isIPv4(address.slice(7))) {
    address = address.slice(7);
  }
  const zone = address.indexOf('%');
  if (zone >= 0) address = address.slice(0, zone);
  if (isIPv4(address)) {
    const [a, b, c] = address.split('.');
    return `${a}.${b}.${c}.0/24`;
  }
  if (isIPv6(address)) {
    const groups = expandIPv6(address);
    if (!groups) return null;
    const head = groups.slice(0, 3).map((g) => parseInt(g, 16).toString(16));
    return `${head.join(':')}::/48`;
  }
  return null;
}

function expandIPv6(address: string): string[] | null {
  let text = address.toLowerCase();
  // An embedded IPv4 tail (e.g. ::1.2.3.4) becomes two hex groups.
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (v4) {
    const [a, b, c, d] = v4[1]!.split('.').map(Number) as [number, number, number, number];
    text =
      text.slice(0, -v4[1]!.length) +
      `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = '', tail] = text.split('::');
  const left = head === '' ? [] : head.split(':');
  const right = tail === undefined || tail === '' ? [] : tail.split(':');
  const missing = 8 - left.length - right.length;
  if (tail === undefined ? missing !== 0 : missing < 0) return null;
  return [...left, ...Array<string>(tail === undefined ? 0 : missing).fill('0'), ...right];
}

