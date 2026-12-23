import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { Request, Response, NextFunction } from 'express';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';

export interface AuthenticatedUser {
  uid: string;
  email: string;
  emailVerified: boolean;
  name?: string;
  picture?: string;
  signInProvider?: string;
  isAdmin: boolean;
}

declare global {
  namespace Express {
    interface Request {
      authUser?: AuthenticatedUser;
      streamTicket?: StreamTicket;
    }
  }
}

export const ADMIN_EMAILS = new Set<string>(
  ['baserechaken@gmail.com', ...(process.env.UADE_ADMIN_EMAILS || '').split(',')]
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
);

export const FIREBASE_JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

export const USER_WORKSPACE_QUOTA_BYTES = 50 * 1024 * 1024; // 50 MB per user
export const MAX_CONCURRENT_RUNS_PER_USER = 3;
export const MAX_TERMINALS_PER_USER = 2;
export const MAX_DEBUG_SESSIONS_PER_USER = 1;
export const TERMINAL_IDLE_TIMEOUT_MS = 15 * 60 * 1000; // 15 min
export const TERMINAL_MAX_LIFETIME_MS = 60 * 60 * 1000; // 60 min

const UID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

let cachedProjectId: string | null = null;
let cachedJwks: JWTVerifyGetKey | null = null;

export function getFirebaseProjectId(): string {
  if (cachedProjectId) return cachedProjectId;
  const fromEnv = process.env.FIREBASE_PROJECT_ID || process.env.GCLOUD_PROJECT || '';
  if (fromEnv.trim()) {
    cachedProjectId = fromEnv.trim();
    return cachedProjectId;
  }
  const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
  if (fs.existsSync(cfgPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (typeof cfg.projectId === 'string' && cfg.projectId.trim() && cfg.projectId !== 'remixed-project-id') {
        const pid = cfg.projectId.trim();
        cachedProjectId = pid;
        return pid;
      }
    } catch {
      // fall through
    }
  }
  throw new Error('Firebase projectId is not configured.');
}

function getFirebaseJwks(): JWTVerifyGetKey {
  if (!cachedJwks) {
    cachedJwks = createRemoteJWKSet(new URL(FIREBASE_JWKS_URL), {
      cacheMaxAge: 60 * 60 * 1000,
      cooldownDuration: 30 * 1000,
    });
  }
  return cachedJwks;
}

export function isValidUid(uid: unknown): uid is string {
  return typeof uid === 'string' && UID_REGEX.test(uid);
}

export async function verifyFirebaseTokenWithKeySet(
  token: string,
  projectId: string,
  keySet: JWTVerifyGetKey
): Promise<AuthenticatedUser> {
  if (!token || token.length > 8192) {
    throw new Error('Missing or oversized authentication token.');
  }
  const issuer = `https://securetoken.google.com/${projectId}`;
  const { payload } = await jwtVerify(token, keySet, {
    issuer,
    audience: projectId,
    algorithms: ['RS256'],
    clockTolerance: 5,
  });

  const uid = payload.sub;
  if (!isValidUid(uid)) {
    throw new Error('Invalid user subject claim.');
  }
  const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : '';
  const emailVerified = payload.email_verified === true;
  const firebaseClaim =
    typeof payload.firebase === 'object' && payload.firebase !== null
      ? (payload.firebase as Record<string, unknown>)
      : {};
  const signInProvider =
    typeof firebaseClaim.sign_in_provider === 'string' ? firebaseClaim.sign_in_provider : undefined;

  return {
    uid,
    email,
    emailVerified,
    name: typeof payload.name === 'string' ? payload.name.slice(0, 80) : undefined,
    picture:
      typeof payload.picture === 'string' && payload.picture.startsWith('https://')
        ? payload.picture.slice(0, 512)
        : undefined,
    signInProvider,
    isAdmin: emailVerified && ADMIN_EMAILS.has(email),
  };
}

export async function verifyFirebaseIdToken(token: string): Promise<AuthenticatedUser> {
  const projectId = getFirebaseProjectId();
  return verifyFirebaseTokenWithKeySet(token, projectId, getFirebaseJwks());
}

export function extractBearerToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (!authHeader || typeof authHeader !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  return match ? match[1] : null;
}

// --- Short-lived opaque tickets for EventSource SSE & sandboxed Preview iframes ---
export type TicketScope = 'run-stream' | 'terminal-stream' | 'debug-stream' | 'preview';

export interface StreamTicket {
  id: string;
  uid: string;
  scope: TicketScope;
  resourceId: string;
  expiresAt: number;
  singleUse: boolean;
  used: boolean;
}

const streamTickets = new Map<string, StreamTicket>();
const MAX_TICKETS_PER_USER = 30;
const MAX_TOTAL_TICKETS = 5000;

export function pruneExpiredTickets(now = Date.now()): void {
  for (const [id, ticket] of streamTickets.entries()) {
    if (ticket.expiresAt <= now || (ticket.singleUse && ticket.used)) {
      streamTickets.delete(id);
    }
  }
}

export function issueStreamTicket(params: {
  uid: string;
  scope: TicketScope;
  resourceId: string;
  ttlMs?: number;
  singleUse?: boolean;
}): StreamTicket {
  pruneExpiredTickets();
  if (!isValidUid(params.uid)) throw new Error('Invalid user id.');
  if (!params.resourceId || params.resourceId.length > 160) throw new Error('Invalid resource id.');

  let userCount = 0;
  for (const t of streamTickets.values()) {
    if (t.uid === params.uid) userCount++;
  }
  if (userCount >= MAX_TICKETS_PER_USER) {
    // Evict oldest ticket for this user
    for (const [id, t] of streamTickets.entries()) {
      if (t.uid === params.uid) {
        streamTickets.delete(id);
        break;
      }
    }
  }
  if (streamTickets.size >= MAX_TOTAL_TICKETS) {
    const oldest = streamTickets.keys().next().value;
    if (oldest) streamTickets.delete(oldest);
  }

  const defaultTtl = params.scope === 'preview' ? 15 * 60 * 1000 : 60 * 1000;
  const ttlMs = Math.min(Math.max(params.ttlMs ?? defaultTtl, 5000), 15 * 60 * 1000);
  const id = crypto.randomBytes(32).toString('hex');
  const ticket: StreamTicket = {
    id,
    uid: params.uid,
    scope: params.scope,
    resourceId: params.resourceId,
    expiresAt: Date.now() + ttlMs,
    singleUse: params.singleUse ?? params.scope !== 'preview',
    used: false,
  };
  streamTickets.set(id, ticket);
  return ticket;
}

export function validateStreamTicket(
  ticketId: string | undefined,
  scope: TicketScope,
  resourceId: string
): StreamTicket | null {
  if (!ticketId || typeof ticketId !== 'string' || !/^[a-f0-9]{64}$/.test(ticketId)) {
    return null;
  }
  const ticket = streamTickets.get(ticketId);
  if (!ticket) return null;
  if (ticket.expiresAt <= Date.now()) {
    streamTickets.delete(ticketId);
    return null;
  }
  if (ticket.scope !== scope || ticket.resourceId !== resourceId) {
    return null;
  }
  if (ticket.singleUse) {
    if (ticket.used) return null;
    ticket.used = true;
    streamTickets.delete(ticketId);
  }
  return ticket;
}

export function parseCookieHeader(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

// --- Express Auth & Admin Middleware ---
export interface AuthMiddlewareOptions {
  verifyToken?: (token: string) => Promise<AuthenticatedUser>;
}

export function createRequireAuth(options: AuthMiddlewareOptions = {}) {
  const verifier = options.verifyToken || verifyFirebaseIdToken;
  return async (req: Request, res: Response, next: NextFunction) => {
    const token = extractBearerToken(req);
    if (!token) {
      return res.status(401).json({
        error: 'Sign in required. Your session has no valid access token.',
        action: 'Sign in again to continue.',
      });
    }
    try {
      const user = await verifier(token);
      req.authUser = user;
      return next();
    } catch {
      return res.status(401).json({
        error: 'Your session token is invalid or expired.',
        action: 'Refresh or sign in again to continue.',
      });
    }
  };
}

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!req.authUser) {
    return res.status(401).json({ error: 'Authentication required.' });
  }
  if (!req.authUser.isAdmin) {
    return res.status(403).json({
      error: 'Admin access required for this action.',
      action: 'Sign in with a verified administrator account.',
    });
  }
  return next();
}

export function requireVerifiedEmail(req: Request, res: Response, next: NextFunction) {
  if (!req.authUser) {
    return res.status(401).json({ error: 'Authentication required.' });
  }
  if (!req.authUser.emailVerified) {
    return res.status(403).json({
      error: 'Email verification required before modifying or running code.',
      action: 'Verify your email address and sign in again.',
    });
  }
  return next();
}

// --- CSRF / Origin / Host validation middleware ---
export function getExpectedHosts(req: Request): Set<string> {
  const hosts = new Set<string>();
  const addHost = (raw?: string) => {
    if (!raw) return;
    const first = raw.split(',')[0].trim().toLowerCase();
    if (first) hosts.add(first);
  };
  addHost(req.headers['x-forwarded-host'] as string | undefined);
  addHost(req.headers.host);
  if (process.env.APP_URL) {
    try {
      hosts.add(new URL(process.env.APP_URL).host.toLowerCase());
    } catch {
      // ignore invalid APP_URL
    }
  }
  for (const raw of (process.env.ALLOWED_ORIGINS || '').split(',')) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      hosts.add(new URL(trimmed).host.toLowerCase());
    } catch {
      hosts.add(trimmed.toLowerCase());
    }
  }
  return hosts;
}

export function createOriginCheckMiddleware() {
  const mutating = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
  return (req: Request, res: Response, next: NextFunction) => {
    if (!mutating.has(req.method.toUpperCase())) return next();
    const origin = req.headers.origin;
    if (!origin) return next(); // Non-browser clients / same-origin fetch without Origin header
    if (origin === 'null') {
      return res.status(403).json({
        error: 'Cross-origin request from sandboxed origin blocked.',
      });
    }
    let originHost = '';
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      return res.status(403).json({ error: 'Invalid Origin header.' });
    }
    const allowedHosts = getExpectedHosts(req);
    if (!allowedHosts.has(originHost)) {
      return res.status(403).json({
        error: 'Cross-origin request blocked by server origin policy.',
      });
    }
    return next();
  };
}

export function buildAllowedHosts(): string[] {
  const hosts = new Set<string>(['localhost', '127.0.0.1', '.run.app']);
  if (process.env.APP_URL) {
    try {
      hosts.add(new URL(process.env.APP_URL).hostname.toLowerCase());
    } catch {
      // ignore
    }
  }
  for (const entry of (process.env.ALLOWED_HOSTS || '').split(',')) {
    const h = entry.trim().toLowerCase();
    if (h) hosts.add(h);
  }
  return [...hosts];
}

// --- Comprehensive SSRF Guard (IPv4, IPv6, IPv4-mapped IPv6, NAT64, DNS, redirects) ---
function parseIpv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let val = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    val = (val << 8) | n;
  }
  return val >>> 0;
}

function isBlockedIpv4(ip: string): boolean {
  const n = parseIpv4ToInt(ip);
  if (n === null) return true;
  const inCidr = (base: string, bits: number): boolean => {
    const baseInt = parseIpv4ToInt(base);
    if (baseInt === null) return false;
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (n & mask) === (baseInt & mask);
  };
  return (
    inCidr('0.0.0.0', 8) || // "This" network
    inCidr('10.0.0.0', 8) || // RFC1918
    inCidr('100.64.0.0', 10) || // CGNAT
    inCidr('127.0.0.0', 8) || // Loopback
    inCidr('169.254.0.0', 16) || // Link-local & cloud metadata
    inCidr('172.16.0.0', 12) || // RFC1918
    inCidr('192.0.0.0', 24) || // IETF protocol
    inCidr('192.0.2.0', 24) || // TEST-NET-1
    inCidr('192.168.0.0', 16) || // RFC1918
    inCidr('198.18.0.0', 15) || // Benchmarking
    inCidr('198.51.100.0', 24) || // TEST-NET-2
    inCidr('203.0.113.0', 24) || // TEST-NET-3
    inCidr('224.0.0.0', 4) || // Multicast
    inCidr('240.0.0.0', 4) // Reserved / broadcast
  );
}

function expandIpv6(ip: string): number[] | null {
  const cleaned = ip.split('%')[0].toLowerCase();
  // Convert trailing dotted-quad IPv4 to two hex hextets
  let working = cleaned;
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4ToInt(working.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = working.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;
  const all = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right];
  if (all.length !== 8) return null;
  const hextets: number[] = [];
  for (const h of all) {
    if (!/^[0-9a-f]{1,4}$/.test(h)) return null;
    hextets.push(parseInt(h, 16));
  }
  return hextets;
}

export function isBlockedIp(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  const ver = net.isIP(ip);
  if (ver === 4) return isBlockedIpv4(ip);
  if (ver !== 6) return true;

  const h = expandIpv6(ip);
  if (!h) return true;

  const allZeroPrefix6 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;
  // Unspecified :: or loopback ::1
  if (allZeroPrefix6 && h[5] === 0 && h[6] === 0 && (h[7] === 0 || h[7] === 1)) return true;
  // IPv4-mapped ::ffff:0:0/96
  if (allZeroPrefix6 && h[5] === 0xffff) {
    const v4 = `${h[6] >>> 8}.${h[6] & 0xff}.${h[7] >>> 8}.${h[7] & 0xff}`;
    return isBlockedIpv4(v4);
  }
  // NAT64 64:ff9b::/96
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    const v4 = `${h[6] >>> 8}.${h[6] & 0xff}.${h[7] >>> 8}.${h[7] & 0xff}`;
    return isBlockedIpv4(v4);
  }
  // IPv4-compatible ::/96
  if (allZeroPrefix6 && h[5] === 0) return true;
  // Unique Local fc00::/7
  if ((h[0] & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10
  if ((h[0] & 0xffc0) === 0xfe80) return true;
  // Multicast ff00::/8
  if ((h[0] & 0xff00) === 0xff00) return true;
  // Discard 100::/64
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;
  // Documentation 2001:db8::/32
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true;

  return false;
}

export interface RemoteUrlCheckResult {
  valid: boolean;
  reason?: string;
  parsed?: URL;
  resolvedAddresses?: string[];
}

export interface ValidateRemoteUrlOptions {
  allowHttp?: boolean;
  skipDns?: boolean;
  dnsLookup?: (hostname: string) => Promise<{ address: string; family: number }[]>;
}

const BLOCKED_HOSTS = new Set([
  'localhost',
  '0.0.0.0',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
]);

export function validateRemoteUrlSyntax(
  rawUrl: string,
  options: { allowHttp?: boolean } = {}
): RemoteUrlCheckResult {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { valid: false, reason: 'Enter a valid HTTPS URL.' };
  }
  if (parsed.protocol !== 'https:' && !(options.allowHttp && parsed.protocol === 'http:')) {
    return { valid: false, reason: 'Only HTTPS endpoints are allowed.' };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, reason: 'URLs with embedded credentials are blocked.' };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) {
    return { valid: false, reason: 'URL is missing a hostname.' };
  }
  if (
    BLOCKED_HOSTS.has(host) ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localdomain')
  ) {
    return { valid: false, reason: 'Loopback and internal hostnames are blocked for security.' };
  }
  if (net.isIP(host)) {
    if (isBlockedIp(host)) {
      return { valid: false, reason: 'Private, loopback, and link-local IP addresses are blocked.' };
    }
  }
  return { valid: true, parsed };
}

export async function validateRemoteUrlAsync(
  rawUrl: string,
  options: ValidateRemoteUrlOptions = {}
): Promise<RemoteUrlCheckResult> {
  const syntax = validateRemoteUrlSyntax(rawUrl, { allowHttp: options.allowHttp });
  if (!syntax.valid || !syntax.parsed) return syntax;

  const host = syntax.parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    return { valid: true, parsed: syntax.parsed, resolvedAddresses: [host] };
  }
  if (options.skipDns) {
    return syntax;
  }

  const lookup =
    options.dnsLookup ||
    ((h: string) => dns.promises.lookup(h, { all: true, verbatim: true }));

  try {
    const records = await lookup(host);
    if (!records || records.length === 0) {
      return { valid: false, reason: 'Hostname could not be resolved.' };
    }
    const addrs: string[] = [];
    for (const rec of records) {
      if (isBlockedIp(rec.address)) {
        return {
          valid: false,
          reason: 'Hostname resolves to a blocked private, loopback, or metadata IP address.',
        };
      }
      addrs.push(rec.address);
    }
    return { valid: true, parsed: syntax.parsed, resolvedAddresses: addrs };
  } catch {
    return { valid: false, reason: 'Hostname DNS lookup failed.' };
  }
}

export async function safeFetchWithRedirects(
  rawUrl: string,
  init: RequestInit = {},
  options: ValidateRemoteUrlOptions & { maxRedirects?: number; fetchImpl?: typeof fetch } = {}
): Promise<globalThis.Response> {
  const maxRedirects = options.maxRedirects ?? 3;
  const fetchFn = options.fetchImpl || fetch;
  let currentUrl = rawUrl;
  let currentOrigin = '';
  let headers = new Headers(init.headers || {});

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const check = await validateRemoteUrlAsync(currentUrl, options);
    if (!check.valid || !check.parsed) {
      throw new Error(check.reason || 'Outbound URL blocked by security policy.');
    }
    if (hop === 0) {
      currentOrigin = check.parsed.origin;
    } else if (check.parsed.origin !== currentOrigin) {
      headers.delete('authorization');
      headers.delete('cookie');
      currentOrigin = check.parsed.origin;
    }

    const res = await fetchFn(check.parsed.toString(), {
      ...init,
      headers,
      redirect: 'manual',
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) {
        return res;
      }
      if (hop === maxRedirects) {
        throw new Error('Too many redirects from remote server.');
      }
      currentUrl = new URL(location, check.parsed).toString();
      continue;
    }
    return res;
  }
  throw new Error('Too many redirects from remote server.');
}

// --- Abuse / Crypto-Mining / Fork-Bomb Detection ---
const ABUSIVE_PATTERNS: { label: string; regex: RegExp }[] = [
  { label: 'crypto-mining tool', regex: /\b(xmrig|minerd|cpuminer|ethminer|cgminer|bfgminer|claymore|nbminer|t-rex|gminer|lolminer|nicehash)\b/i },
  { label: 'mining pool protocol', regex: /stratum\+(tcp|ssl|tls):\/\//i },
  { label: 'mining algorithm reference', regex: /\b(cryptonight|randomx|ethash|kawpow|equihash)\b/i },
  { label: 'shell fork bomb', regex: /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/ },
  { label: 'pipe-to-shell remote execution', regex: /\b(curl|wget)\b[^\n|]{0,200}\|\s*(sudo\s+)?(sh|bash|zsh|python3?|perl)\b/i },
  { label: 'reverse shell invocation', regex: /\b(nc|ncat|netcat)\b[^\n]{0,120}\s(-e|-c)\s*(\/bin\/|sh\b|bash\b)/i },
  { label: 'cloud metadata probe', regex: /169\.254\.169\.254|metadata\.google\.internal/i },
];

export function detectAbusiveContent(text: string): string | null {
  if (!text) return null;
  const sample = text.slice(0, 64 * 1024);
  for (const rule of ABUSIVE_PATTERNS) {
    if (rule.regex.test(sample)) {
      return `Blocked potentially abusive pattern: ${rule.label}.`;
    }
  }
  return null;
}

// --- Per-User Concurrency Slots ---
const userActiveCounts = new Map<string, number>();

export function tryAcquireUserSlot(uid: string, category: string, max: number): boolean {
  const key = `${uid}:${category}`;
  const current = userActiveCounts.get(key) || 0;
  if (current >= max) return false;
  userActiveCounts.set(key, current + 1);
  return true;
}

export function releaseUserSlot(uid: string, category: string): void {
  const key = `${uid}:${category}`;
  const current = userActiveCounts.get(key) || 0;
  if (current <= 1) userActiveCounts.delete(key);
  else userActiveCounts.set(key, current - 1);
}

export function getUserActiveCount(uid: string, category: string): number {
  return userActiveCounts.get(`${uid}:${category}`) || 0;
}

// --- Preview CSP & Security Headers ---
export function applyPreviewSecurityHeaders(res: Response): void {
  res.setHeader(
    'Content-Security-Policy',
    "sandbox allow-scripts allow-forms allow-modals; default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self';"
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
  res.setHeader('Cache-Control', 'no-store');
}

// --- Structured safe error response helper ---
export function sanitizeClientError(err: unknown, fallback = 'Request failed.'): string {
  const msg = err instanceof Error ? err.message : String(err || fallback);
  // Strip absolute host workspace paths from client-facing errors
  return msg
    .replace(/\/app\/applet(\/workspace\/users\/[a-zA-Z0-9_-]+)?/g, '')
    .replace(new RegExp(process.cwd().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), '')
    .slice(0, 400);
}
