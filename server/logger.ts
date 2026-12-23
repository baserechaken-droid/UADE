import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

export type LogLevel = 'info' | 'warn' | 'error';

export interface StructuredLogEntry {
  ts: string;
  level: LogLevel;
  event: string;
  reqId?: string;
  uid?: string;
  message?: string;
  meta?: Record<string, unknown>;
}

const MAX_RECENT_LOGS = 200;
const recentErrors: StructuredLogEntry[] = [];

const REDACT_KEYS = /(token|secret|password|authorization|cookie|credential|apikey|api_key|email)/i;

function sanitizeMeta(meta?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (REDACT_KEYS.test(k)) {
      out[k] = '[redacted]';
    } else if (v instanceof Error) {
      out[k] = v.message.slice(0, 300);
    } else if (typeof v === 'string') {
      out[k] = v.slice(0, 500);
    } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
      out[k] = v;
    } else {
      out[k] = String(v).slice(0, 200);
    }
  }
  return out;
}

export function logEvent(
  level: LogLevel,
  event: string,
  details?: { reqId?: string; uid?: string; message?: string; meta?: Record<string, unknown> }
): void {
  const entry: StructuredLogEntry = {
    ts: new Date().toISOString(),
    level,
    event,
    ...(details?.reqId ? { reqId: details.reqId } : {}),
    ...(details?.uid ? { uid: details.uid.slice(0, 12) + '…' } : {}),
    ...(details?.message ? { message: details.message.slice(0, 500) } : {}),
    ...(details?.meta ? { meta: sanitizeMeta(details.meta) } : {}),
  };
  if (level === 'error' || level === 'warn') {
    recentErrors.push(entry);
    if (recentErrors.length > MAX_RECENT_LOGS) recentErrors.shift();
  }
  const line = JSON.stringify(entry);
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else if (process.env.NODE_ENV !== 'test') {
    console.log(line);
  }
}

export function getRecentIssueLogs(limit = 40): StructuredLogEntry[] {
  return recentErrors.slice(-Math.max(1, Math.min(limit, MAX_RECENT_LOGS))).reverse();
}

export function requestLoggerMiddleware(req: Request, res: Response, next: NextFunction): void {
  const reqId = (req.headers['x-request-id'] as string | undefined)?.slice(0, 64) || crypto.randomBytes(6).toString('hex');
  res.setHeader('X-Request-Id', reqId);
  const start = Date.now();
  res.on('finish', () => {
    if (req.path === '/healthz' || req.path === '/readyz' || req.path === '/api/health') return;
    if (!req.path.startsWith('/api/')) return;
    const durationMs = Date.now() - start;
    const level: LogLevel = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';
    logEvent(level, 'http_request', {
      reqId,
      meta: {
        method: req.method,
        path: req.path,
        status: res.statusCode,
        durationMs,
      },
    });
  });
  next();
}
