import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  USER_WORKSPACE_QUOTA_BYTES,
  detectAbusiveContent,
  isValidUid,
  validateRemoteUrlSyntax,
} from './security.js';

export const APP_ROOT = process.cwd();
export const WORKSPACE_ROOT = path.resolve(APP_ROOT, 'workspace');
export const UADE_STATE_DIR = path.resolve(APP_ROOT, '.uade-state');
export const UADE_TMP_ROOT = path.resolve(UADE_STATE_DIR, 'tmp');
export const UADE_CACHE_DIR = path.resolve(UADE_STATE_DIR, 'cache');
export const UADE_PLUGINS_FILE = path.resolve(UADE_STATE_DIR, 'plugins.json');

export const MAX_OUTPUT_BYTES = 256 * 1024; // 256 KB stdout/stderr cap per run
export const MAX_FILE_READ_BYTES = 2 * 1024 * 1024; // 2 MB editor file cap
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024; // 5 MB upload cap

export function ensureDirectories(): void {
  for (const dir of [WORKSPACE_ROOT, UADE_STATE_DIR, UADE_TMP_ROOT, UADE_CACHE_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function sanitizeId(input: string): string {
  const cleaned = input.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '-').replace(/^\.+|\.+$/g, '');
  if (!cleaned || cleaned.includes('..') || cleaned.length > 80) {
    throw new Error('Invalid identifier');
  }
  return cleaned;
}

export function assertInsideBase(baseDir: string, candidate: string): string {
  const normalizedBase = path.resolve(baseDir);
  const resolved = path.resolve(normalizedBase, candidate);
  if (resolved !== normalizedBase && !resolved.startsWith(normalizedBase + path.sep)) {
    throw new Error('Path traversal blocked: path escapes workspace boundary');
  }
  // If path or parent exists, verify canonical realpath to block symlink escapes
  let checkTarget = resolved;
  while (!fs.existsSync(checkTarget)) {
    const parent = path.dirname(checkTarget);
    if (parent === checkTarget) break;
    checkTarget = parent;
  }
  if (fs.existsSync(checkTarget) && fs.existsSync(normalizedBase)) {
    const realBase = fs.realpathSync(normalizedBase);
    const realTarget = fs.realpathSync(checkTarget);
    if (realTarget !== realBase && !realTarget.startsWith(realBase + path.sep)) {
      throw new Error('Symlink escape blocked: target resolves outside workspace');
    }
  }
  return resolved;
}

const workspaceContext = new AsyncLocalStorage<{ uid: string; workspaceRoot: string }>();

export function getUserWorkspaceRoot(uid: string): string {
  if (!isValidUid(uid)) {
    throw new Error('Invalid user workspace identifier.');
  }
  const usersDir = path.resolve(WORKSPACE_ROOT, 'users');
  const root = assertInsideBase(usersDir, uid);
  fs.mkdirSync(root, { recursive: true });
  return root;
}

export function getActiveWorkspaceRoot(): string {
  return workspaceContext.getStore()?.workspaceRoot ?? WORKSPACE_ROOT;
}

export function getActiveUserId(): string | null {
  return workspaceContext.getStore()?.uid ?? null;
}

export function runWithUserWorkspace<T>(uid: string, fn: () => T): T {
  const workspaceRoot = getUserWorkspaceRoot(uid);
  return workspaceContext.run({ uid, workspaceRoot }, fn);
}

export function checkUserDiskQuota(uid: string, additionalBytes = 0): void {
  const root = getUserWorkspaceRoot(uid);
  const current = getDirectorySizeBytes(root);
  if (current + additionalBytes > USER_WORKSPACE_QUOTA_BYTES) {
    throw new Error(
      `Storage quota exceeded (${Math.round(USER_WORKSPACE_QUOTA_BYTES / (1024 * 1024))} MB limit per free account). Delete unused projects or artifacts to free space.`
    );
  }
}

export function resolveProjectDir(projectId: string, uid?: string): string {
  const safeId = sanitizeId(projectId);
  const base = uid ? getUserWorkspaceRoot(uid) : getActiveWorkspaceRoot();
  return assertInsideBase(base, safeId);
}

export function resolveProjectFile(projectId: string, relPath: string, uid?: string): string {
  if (!relPath || relPath.includes('\0')) {
    throw new Error('Invalid file path');
  }
  const projectDir = resolveProjectDir(projectId, uid);
  const normalizedRel = relPath.replace(/^[/\\]+/, '');
  return assertInsideBase(projectDir, normalizedRel);
}

/**
 * Scrub server secrets (GEMINI_API_KEY, tokens, etc.) so user-authored code
 * and terminal shells never receive host credentials.
 */
export function buildSandboxedEnv(
  tmpDir: string,
  extraEnv: Record<string, string> = {}
): NodeJS.ProcessEnv {
  const safeKeys = ['PATH', 'LANG', 'LC_ALL', 'TERM', 'COLORTERM'];
  const env: NodeJS.ProcessEnv = {
    HOME: tmpDir,
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    TERM: 'xterm-256color',
    FORCE_COLOR: '1',
    NO_UPDATE_NOTIFIER: '1',
    PYTHONDONTWRITEBYTECODE: '1',
  };
  for (const key of safeKeys) {
    if (process.env[key]) env[key] = process.env[key];
  }
  // Prepend local node_modules/.bin and ensure standard system bin directories are always present
  const localBin = path.resolve(APP_ROOT, 'node_modules', '.bin');
  const fallbackBins = ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'];
  const currentParts = (env.PATH || '').split(':').filter(Boolean);
  const merged = [localBin, ...currentParts];
  for (const dir of fallbackBins) {
    if (!merged.includes(dir)) merged.push(dir);
  }
  env.PATH = merged.join(':');

  for (const [k, v] of Object.entries(extraEnv)) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !/(KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL)/i.test(k)) {
      env[k] = String(v).slice(0, 1024);
    }
  }
  return env;
}

export function createIsolatedTempDir(prefix = 'run-'): string {
  ensureDirectories();
  const dir = fs.mkdtempSync(path.join(UADE_TMP_ROOT, prefix));
  return dir;
}

export function cleanupTempDir(dir: string): void {
  try {
    if (dir.startsWith(UADE_TMP_ROOT + path.sep) && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // Best-effort cleanup
  }
}

export function sha256Buffer(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function sha256File(filePath: string): string {
  const buf = fs.readFileSync(filePath);
  return sha256Buffer(buf);
}

export interface RunCommandOptions {
  cwd: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  stdin?: string;
  execId?: string;
}

export interface RunCommandResult {
  execId: string;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  cancelled: boolean;
}

const activeProcesses = new Map<string, { proc: ChildProcess; cancelled: boolean }>();

export function cancelExecution(execId: string): boolean {
  const entry = activeProcesses.get(execId);
  if (!entry) return false;
  entry.cancelled = true;
  try {
    if (entry.proc.pid) {
      try {
        process.kill(-entry.proc.pid, 'SIGTERM');
      } catch {
        entry.proc.kill('SIGTERM');
      }
      setTimeout(() => {
        try {
          if (entry.proc.pid) process.kill(-entry.proc.pid, 'SIGKILL');
        } catch {
          entry.proc.kill('SIGKILL');
        }
      }, 400);
    }
  } catch {
    // Ignore already exited
  }
  return true;
}

export function wrapWithResourceLimits(
  command: string,
  args: string[],
  timeoutMs: number
): { cmd: string; cmdArgs: string[] } {
  const prlimitBin = resolveFirstBinary(['/usr/bin/prlimit', 'prlimit']);
  if (!prlimitBin) return { cmd: command, cmdArgs: args };
  const cpuSeconds = Math.max(5, Math.min(60, Math.ceil(timeoutMs / 1000) + 5));
  const maxFileSizeBytes = 50 * 1024 * 1024; // 50 MB max single file output
  const maxOpenFiles = 256;
  return {
    cmd: prlimitBin,
    cmdArgs: [
      `--cpu=${cpuSeconds}`,
      `--fsize=${maxFileSizeBytes}`,
      `--nofile=${maxOpenFiles}`,
      '--',
      command,
      ...args,
    ],
  };
}

export function runProcess(
  command: string,
  args: string[],
  options: RunCommandOptions
): Promise<RunCommandResult> {
  const execId = options.execId || crypto.randomUUID();
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 12000, 1000), 60000);
  const abuseReason = detectAbusiveContent(`${command} ${args.join(' ')}`);
  if (abuseReason) {
    return Promise.resolve({
      execId,
      exitCode: 126,
      signal: null,
      stdout: '',
      stderr: abuseReason,
      durationMs: 0,
      timedOut: false,
      cancelled: false,
    });
  }
  const tmpDir = createIsolatedTempDir('exec-');
  const env = buildSandboxedEnv(tmpDir, options.env);
  const start = Date.now();
  const { cmd, cmdArgs } = wrapWithResourceLimits(command, args, timeoutMs);

  return new Promise((resolve) => {
    let stdoutBuf = '';
    let stderrBuf = '';
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let settled = false;

    const proc = spawn(cmd, cmdArgs, {
      cwd: options.cwd,
      env,
      shell: false,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    activeProcesses.set(execId, { proc, cancelled: false });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (proc.pid) process.kill(-proc.pid, 'SIGTERM');
      } catch {
        proc.kill('SIGTERM');
      }
      setTimeout(() => {
        try {
          if (proc.pid) process.kill(-proc.pid, 'SIGKILL');
        } catch {
          proc.kill('SIGKILL');
        }
      }, 400);
    }, timeoutMs);

    const finalize = (code: number | null, signal: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const entry = activeProcesses.get(execId);
      const cancelled = entry?.cancelled ?? false;
      activeProcesses.delete(execId);
      cleanupTempDir(tmpDir);
      resolve({
        execId,
        exitCode: code,
        signal,
        stdout: stdoutBuf + (stdoutTruncated ? '\n[output truncated at 256 KB limit]' : ''),
        stderr: stderrBuf + (stderrTruncated ? '\n[stderr truncated at 256 KB limit]' : ''),
        durationMs: Date.now() - start,
        timedOut,
        cancelled,
      });
    };

    proc.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBuf.length < MAX_OUTPUT_BYTES) {
        stdoutBuf += chunk.toString('utf8');
        if (stdoutBuf.length >= MAX_OUTPUT_BYTES) {
          stdoutBuf = stdoutBuf.slice(0, MAX_OUTPUT_BYTES);
          stdoutTruncated = true;
        }
      }
    });

    proc.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBuf.length < MAX_OUTPUT_BYTES) {
        stderrBuf += chunk.toString('utf8');
        if (stderrBuf.length >= MAX_OUTPUT_BYTES) {
          stderrBuf = stderrBuf.slice(0, MAX_OUTPUT_BYTES);
          stderrTruncated = true;
        }
      }
    });

    if (options.stdin !== undefined && proc.stdin) {
      proc.stdin.write(options.stdin);
    }
    proc.stdin?.end();

    proc.on('error', (err) => {
      stderrBuf += err.message;
      finalize(127, null);
    });

    proc.on('close', (code, signal) => {
      finalize(code, signal);
    });
  });
}

export function resolveFirstBinary(candidates: string[]): string | null {
  const dirs = new Set<string>([
    path.resolve(APP_ROOT, 'node_modules', '.bin'),
    ...(process.env.PATH || '').split(':').filter(Boolean),
    '/usr/local/sbin',
    '/usr/local/bin',
    '/usr/sbin',
    '/usr/bin',
    '/sbin',
    '/bin',
  ]);
  for (const bin of candidates) {
    if (path.isAbsolute(bin)) {
      try {
        fs.accessSync(bin, fs.constants.X_OK);
        return bin;
      } catch {
        continue;
      }
    }
    for (const dir of dirs) {
      const full = path.join(dir, bin);
      try {
        fs.accessSync(full, fs.constants.X_OK);
        return full;
      } catch {
        // continue searching
      }
    }
  }
  return null;
}

export function probeBinary(binary: string): Promise<string | null> {
  const fast = resolveFirstBinary([binary]);
  if (fast) return Promise.resolve(fast);
  return new Promise((resolve) => {
    execFile('which', [binary], { timeout: 2500 }, (err, stdout) => {
      if (err) return resolve(null);
      const resolved = stdout.trim().split('\n')[0];
      resolve(resolved || null);
    });
  });
}

export function probeVersion(binary: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(binary, args, { timeout: 3000 }, (err, stdout, stderr) => {
      const text = `${stdout || ''}\n${stderr || ''}`.trim();
      if (err && !text) return resolve(null);
      const firstLine = text.split('\n').map((l) => l.trim()).find(Boolean) || null;
      resolve(firstLine ? firstLine.slice(0, 120) : null);
    });
  });
}

export function getDirectorySizeBytes(dirPath: string): number {
  let total = 0;
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const full = path.join(dirPath, entry.name);
      try {
        if (entry.isDirectory()) {
          total += getDirectorySizeBytes(full);
        } else if (entry.isFile()) {
          total += fs.statSync(full).size;
        }
      } catch {
        // Ignore transient entries
      }
    }
  } catch {
    return 0;
  }
  return total;
}

export function validateRemoteBuildUrl(rawUrl: string): { valid: boolean; reason?: string; parsed?: URL } {
  return validateRemoteUrlSyntax(rawUrl, { allowHttp: false });
}

export function getFreeMemInfo(): { totalMemMb: number; freeMemMb: number; usedMemMb: number } {
  const totalMemMb = Math.round(os.totalmem() / (1024 * 1024));
  const freeMemMb = Math.round(os.freemem() / (1024 * 1024));
  return { totalMemMb, freeMemMb, usedMemMb: Math.max(0, totalMemMb - freeMemMb) };
}
