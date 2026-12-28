import { z } from "@hono/zod-openapi";

const IPV6_HEADER = "cf-connecting-ipv6";
const ipv6Address = z.ipv6();

/**
 * The address of the client, as Cloudflare saw it, or null without one. With
 * "Pseudo IPv4" on, `cf-connecting-ip` holds an address from 240.0.0.0/4 that
 * Cloudflare made up for an IPv6 client, and `cf-connecting-ipv6` the real one.
 * Next to any other address that second header says nothing.
 */
export function clientAddress(headers: Headers): string | null {
  const address = headers.get("cf-connecting-ip")?.trim() || null;
  const ipv6 = headers.get(IPV6_HEADER)?.trim();
  const pseudo = /^2(4\d|5[0-5])(\.\d{1,3}){3}$/.test(address ?? "");
  return pseudo && ipv6 && ipv6Address.safeParse(ipv6).success ? ipv6 : address;
}

/**
 * The request without a `cf-connecting-ipv6` that `clientAddress` does not
 * use, for code that reads the header by itself (better-auth).
 */
export function withClientAddress(request: Request): Request {
  const ipv6 = request.headers.get(IPV6_HEADER);
  if (ipv6 === null || ipv6.trim() === clientAddress(request.headers)) {
    return request;
  }
  const headers = new Headers(request.headers);
  headers.delete(IPV6_HEADER);
  return new Request(request, { headers });
}

/**
 * What an address counts as: an IPv6 one by its first 64 bits, because one
 * line has all the rest. Better-auth's own form of that network gives the same
 * bucket, and anything that is not an address stays as it is.
 */
export function addressBucket(ip: string): string {
  // An IPv4 address written as IPv6 (::ffff:192.0.2.1) is one address.
  const mapped = /^::ffff:(\d+(?:\.\d+){3})$/i.exec(ip);
  if (mapped) return mapped[1];
  if (!ipv6Address.safeParse(ip).success) return ip;
  const [head, tail] = ip.split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const after = tail ? tail.split(":") : [];
    while (groups.length + after.length < 8) groups.push("0");
    groups.push(...after);
  }
  const network = groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16));
  return `${network.join(":")}::/64`;
}
