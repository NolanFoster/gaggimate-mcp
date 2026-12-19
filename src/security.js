import net from 'node:net';

function isPrivateIPv4(host) {
  const parts = host.split('.').map(Number);
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  const [a, b] = parts;
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254)
  );
}

function isPrivateIPv6(host) {
  const normalized = host.toLowerCase();
  if (normalized === '::1') return true;
  // RFC 4193 unique-local (fc00::/7) and RFC 4291 link-local (fe80::/10).
  return normalized.startsWith('fc') || normalized.startsWith('fd') || /^fe[89ab]/.test(normalized);
}

export function validateDeviceUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('GAGGIMATE_URL must be a valid absolute URL, e.g. http://192.168.1.50');
  }

  if (url.protocol !== 'http:') {
    throw new Error('GAGGIMATE_URL must use plain HTTP; GaggiMate local API endpoints use HTTP/WS');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('GAGGIMATE_URL must not contain credentials, a query string, or a fragment');
  }
  if (url.pathname !== '/' && url.pathname !== '') {
    throw new Error('GAGGIMATE_URL must be an origin only (no path prefix)');
  }

  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const family = net.isIP(host);
  const allowed =
    host === 'localhost' ||
    (family === 4 && isPrivateIPv4(host)) ||
    (family === 6 && isPrivateIPv6(host));
  if (!allowed) {
    throw new Error('GAGGIMATE_URL host must be a private or link-local IP address (or localhost)');
  }

  return new URL(`${url.origin}/`);
}

export function parseTimeout(value) {
  if (value === undefined || value === '') return 5000;
  const timeout = Number(value);
  if (!Number.isInteger(timeout) || timeout < 1000 || timeout > 30000) {
    throw new Error('GAGGIMATE_TIMEOUT_MS must be an integer between 1000 and 30000');
  }
  return timeout;
}
