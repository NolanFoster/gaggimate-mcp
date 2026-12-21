import dgram from 'node:dgram';
import dns from 'node:dns/promises';
import net from 'node:net';
import { validateDeviceUrl } from './security.js';

const MDNS_ADDR = '224.0.0.251';
const MDNS_PORT = 5353;
const DNS_HEADER_BYTES = 12;
const DNS_TYPE_A = 1;
const DNS_CLASS_IN_QU = 0x8001;

const SINGLE_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const LOCAL_HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.local$/;

export function parseConfiguredTarget(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('GAGGIMATE_URL must be a valid absolute URL, e.g. http://gaggimate.local or http://192.168.1.50');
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

  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (net.isIP(hostname) !== 0 || hostname === 'localhost') {
    const validatedUrl = validateDeviceUrl(value);
    return { kind: 'static', url: validatedUrl, display: validatedUrl.origin };
  }

  if (!LOCAL_HOST_RE.test(hostname) && !SINGLE_LABEL_RE.test(hostname)) {
    throw new Error(
      'GAGGIMATE_URL host must be a private/link-local IP, localhost, a .local mDNS name, or a single-label LAN hostname',
    );
  }

  return { kind: 'hostname', hostname, port: url.port, display: url.origin };
}

function encodeDnsQuery(hostname) {
  const labels = hostname.replace(/\.$/, '').split('.').filter(Boolean);
  const labelBytes = labels.reduce((sum, label) => sum + 1 + Buffer.byteLength(label, 'utf8'), 0);
  const buf = Buffer.alloc(DNS_HEADER_BYTES + labelBytes + 1 + 4);

  // Header: ID=0, Flags=0, QDCOUNT=1, ANCOUNT=0, NSCOUNT=0, ARCOUNT=0
  buf.writeUInt16BE(1, 4);

  let offset = DNS_HEADER_BYTES;
  for (const label of labels) {
    const encoded = Buffer.from(label, 'utf8');
    if (encoded.length === 0 || encoded.length > 63) {
      throw new Error(`Invalid DNS label in hostname: ${hostname}`);
    }
    buf.writeUInt8(encoded.length, offset);
    offset += 1;
    encoded.copy(buf, offset);
    offset += encoded.length;
  }
  buf.writeUInt8(0, offset);
  offset += 1;
  buf.writeUInt16BE(DNS_TYPE_A, offset);
  buf.writeUInt16BE(DNS_CLASS_IN_QU, offset + 2);
  return buf;
}

function readDnsName(buf, startOffset) {
  const labels = [];
  let offset = startOffset;
  let nextOffset = null;
  let jumps = 0;

  while (offset < buf.length) {
    const len = buf.readUInt8(offset);
    if (len === 0) {
      if (nextOffset === null) nextOffset = offset + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (offset + 1 >= buf.length) return null;
      jumps += 1;
      if (jumps > 16) return null;
      const pointer = ((len & 0x3f) << 8) | buf.readUInt8(offset + 1);
      if (pointer >= buf.length) return null;
      if (nextOffset === null) nextOffset = offset + 2;
      offset = pointer;
      continue;
    }
    if ((len & 0xc0) !== 0) return null;
    const end = offset + 1 + len;
    if (end > buf.length) return null;
    labels.push(buf.subarray(offset + 1, end).toString('utf8'));
    offset = end;
  }

  if (nextOffset === null) return null;
  return { name: labels.join('.').toLowerCase(), nextOffset };
}

function parseMdnsAResponse(buf, expectedHostname) {
  if (buf.length < DNS_HEADER_BYTES) return null;
  const flags = buf.readUInt16BE(2);
  if ((flags & 0x8000) === 0) return null; // Not a response

  const qdCount = buf.readUInt16BE(4);
  const anCount = buf.readUInt16BE(6);
  const nsCount = buf.readUInt16BE(8);
  const arCount = buf.readUInt16BE(10);

  let offset = DNS_HEADER_BYTES;
  for (let i = 0; i < qdCount; i += 1) {
    const decoded = readDnsName(buf, offset);
    if (!decoded || decoded.nextOffset + 4 > buf.length) return null;
    offset = decoded.nextOffset + 4;
  }

  const target = expectedHostname.replace(/\.$/, '').toLowerCase();
  const totalRecords = anCount + nsCount + arCount;
  for (let i = 0; i < totalRecords; i += 1) {
    const decoded = readDnsName(buf, offset);
    if (!decoded || decoded.nextOffset + 10 > buf.length) return null;
    const type = buf.readUInt16BE(decoded.nextOffset);
    const rdLength = buf.readUInt16BE(decoded.nextOffset + 8);
    const rdOffset = decoded.nextOffset + 10;
    if (rdOffset + rdLength > buf.length) return null;
    if (type === DNS_TYPE_A && rdLength === 4 && decoded.name === target) {
      return `${buf[rdOffset]}.${buf[rdOffset + 1]}.${buf[rdOffset + 2]}.${buf[rdOffset + 3]}`;
    }
    offset = rdOffset + rdLength;
  }
  return null;
}

export function queryMdnsA(hostname, timeoutMs = 1500) {
  return new Promise(resolve => {
    let query;
    try {
      query = encodeDnsQuery(hostname);
    } catch {
      resolve(null);
      return;
    }

    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    let settled = false;
    const done = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch {}
      resolve(result);
    };

    const timer = setTimeout(() => done(null), timeoutMs);
    timer.unref?.();

    socket.on('error', () => done(null));
    socket.on('message', msg => {
      const ip = parseMdnsAResponse(msg, hostname);
      if (ip) done(ip);
    });
    socket.bind(0, () => {
      if (settled) return;
      socket.send(query, MDNS_PORT, MDNS_ADDR, err => {
        if (err) done(null);
      });
    });
  });
}

async function defaultLookup(hostname) {
  try {
    const { address } = await dns.lookup(hostname, { family: 4 });
    return address || null;
  } catch {
    return null;
  }
}

export function createTargetResolver(
  rawUrl,
  { ttlMs = 60_000, lookupFn = defaultLookup, mdnsFn = queryMdnsA } = {},
) {
  const target = parseConfiguredTarget(rawUrl);
  let cache = null;

  async function resolveIp() {
    const direct = await lookupFn(target.hostname);
    if (direct) return direct;

    if (target.hostname.endsWith('.local')) {
      const bare = target.hostname.slice(0, -6);
      const [dnsBare, mdnsIp] = await Promise.all([
        lookupFn(bare).catch(() => null),
        mdnsFn(target.hostname).catch(() => null),
      ]);
      return dnsBare || mdnsIp || null;
    }

    return null;
  }

  return {
    target,
    invalidate() {
      cache = null;
    },
    async resolve() {
      if (target.kind === 'static') {
        return target.url;
      }

      if (cache && Date.now() < cache.expiresAt) {
        return cache.url;
      }

      const ip = await resolveIp();
      if (!ip) {
        throw new Error(`Could not resolve ${target.hostname} on the local network (device may be powered off)`);
      }

      const portSuffix = target.port ? `:${target.port}` : '';
      const validated = validateDeviceUrl(`http://${ip}${portSuffix}/`);
      cache = { url: validated, expiresAt: Date.now() + ttlMs };
      return validated;
    },
  };
}
