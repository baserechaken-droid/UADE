import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express, { type Request, type Response } from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { createServer as createViteServer } from 'vite';
import type {
  ArtifactInfo,
  BuildConfig,
  BuildProfile,
  DebugEvent,
  DiagnosticItem,
  ExecutionResult,
  FileNode,
  GitCommit,
  GitFileChange,
  GitStatus,
  PackagesOverview,
  ProjectSummary,
  RunEvent,
  SearchMatch,
  SystemMetrics,
  TerminalSessionInfo,
} from './shared/types.js';
import {
  APP_ROOT,
  MAX_FILE_READ_BYTES,
  MAX_OUTPUT_BYTES,
  MAX_UPLOAD_BYTES,
  UADE_CACHE_DIR,
  UADE_TMP_ROOT,
  WORKSPACE_ROOT,
  assertInsideBase,
  buildSandboxedEnv,
  cancelExecution,
  checkUserDiskQuota,
  cleanupTempDir,
  createIsolatedTempDir,
  ensureDirectories,
  getActiveWorkspaceRoot,
  getDirectorySizeBytes,
  getFreeMemInfo,
  getUserWorkspaceRoot,
  probeBinary,
  probeVersion,
  resolveFirstBinary,
  resolveProjectDir,
  resolveProjectFile,
  runProcess,
  runWithUserWorkspace,
  sanitizeId,
  sha256Buffer,
  sha256File,
  validateRemoteBuildUrl,
} from './server/sandbox.js';
import { requestLoggerMiddleware, logEvent } from './server/logger.js';
import { createLaunchApiRouter, createPublicHealthRouter } from './server/routes/launch.js';
import {
  MAX_CONCURRENT_RUNS_PER_USER,
  MAX_DEBUG_SESSIONS_PER_USER,
  MAX_TERMINALS_PER_USER,
  TERMINAL_IDLE_TIMEOUT_MS,
  TERMINAL_MAX_LIFETIME_MS,
  applyPreviewSecurityHeaders,
  buildAllowedHosts,
  createOriginCheckMiddleware,
  createRequireAuth,
  detectAbusiveContent,
  extractBearerToken,
  issueStreamTicket,
  parseCookieHeader,
  releaseUserSlot,
  requireAdmin,
  sanitizeClientError,
  tryAcquireUserSlot,
  validateRemoteUrlAsync,
  validateStreamTicket,
  verifyFirebaseIdToken,
  type TicketScope,
} from './server/security.js';
import {
  deleteUserPlugin,
  loadPlugins,
  parseDiagnostics,
  probeAllToolchains,
  runCompatibilitySelfTests,
  saveUserPlugin,
} from './server/toolchains.js';
import { PROJECT_TEMPLATES, seedInitialWorkspace, writeProjectFiles } from './server/seed.js';
import {
  cancelCloudBuildJob,
  createAppSourceZipBuffer,
  createProjectZipBuffer,
  detectAndWriteProjectMeta,
  dispatchCloudBuild,
  extractProjectZipSafe,
  gitCloneRemote,
  gitListRemotes,
  gitPullPush,
  listCloudBuildJobs,
} from './server/archive_and_cloud.js';
import {
  compileClangWasm,
  isClangWasmAvailable,
  isNodeSqliteAvailable,
  isPyodideAvailable,
  prewarmEmbeddedRuntimesIfNeeded,
  runClangWasm,
  runNodeSqlite,
  runPyodideWasm,
  spawnPyodideInteractiveProcess,
  spawnWasiArtifactProcess,
} from './server/wasm_runners.js';

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';

// Safe flag splitter (never invokes a shell)
function splitFlags(flagStr: string): string[] {
  if (!flagStr || !flagStr.trim()) return [];
  const matches = flagStr.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
  return matches
    .map((m) => m.replace(/^["']|["']$/g, ''))
    .filter((f) => f.length > 0 && !/[;&|`$<>]/.test(f));
}

function ensureExecutable(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    try {
      fs.chmodSync(filePath, 0o755);
      fs.accessSync(filePath, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
}

function findProjectHtmlEntry(projectDir: string): string | null {
  for (const cand of ['index.html', 'public/index.html', 'dist/index.html']) {
    if (fs.existsSync(path.join(projectDir, cand))) return cand;
  }
  return null;
}

function isBrowserAppSource(ext: string, content: string, hasHtml: boolean): boolean {
  if (ext === '.tsx' || ext === '.jsx') {
    return /\b(react-dom|createRoot|document\.|window\.)\b/.test(content) || (hasHtml && !/\bconsole\.log\s*\(/.test(content));
  }
  if (ext === '.ts' || ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    return /\b(document|window)\s*\./.test(content) && hasHtml;
  }
  return false;
}

function getProjectMeta(projectId: string): {
  name: string;
  language: string;
  template: string;
  description: string;
  entryFile: string;
  isScaffoldOnly: boolean;
} {
  const dir = resolveProjectDir(projectId);
  const metaPath = path.join(dir, '.uade', 'project.json');
  if (fs.existsSync(metaPath)) {
    try {
      const m = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      return {
        name: String(m.name || projectId),
        language: String(m.language || 'Unknown'),
        template: String(m.template || 'blank'),
        description: String(m.description || ''),
        entryFile: String(m.entryFile || ''),
        isScaffoldOnly: Boolean(m.isScaffoldOnly),
      };
    } catch {
      // Fallback below
    }
  }
  return {
    name: projectId,
    language: 'General',
    template: 'custom',
    description: 'Local workspace project',
    entryFile: '',
    isScaffoldOnly: false,
  };
}

function readBuildConfig(projectId: string): BuildConfig {
  const dir = resolveProjectDir(projectId);
  const cfgPath = path.join(dir, '.uade', 'build.json');
  if (fs.existsSync(cfgPath)) {
    try {
      return JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as BuildConfig;
    } catch {
      // Fall through to default
    }
  }
  const meta = getProjectMeta(projectId);
  return {
    activeProfile: 'Default',
    profiles: [
      {
        name: 'Default',
        mode: 'debug',
        compilerFlags: '',
        linkerFlags: '',
        entryFile: meta.entryFile || 'main.c',
        buildSystem: 'auto',
        env: {},
        timeoutMs: 12000,
      },
    ],
  };
}

function detectBuildSystem(entryFile: string, projectDir: string): BuildProfile['buildSystem'] {
  const ext = path.extname(entryFile).toLowerCase();
  if (ext === '.py') return 'python';
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return 'node';
  if (ext === '.ts' || ext === '.tsx') return 'tsc';
  if (ext === '.sh' || ext === '.bash') return 'bash';
  if (ext === '.pl') return 'perl';
  if (ext === '.sql') return 'sqlite';
  if (ext === '.cpp' || ext === '.cc' || ext === '.cxx') return 'g++';
  if (ext === '.c' || ext === '.s' || ext === '.S') {
    return fs.existsSync(path.join(projectDir, 'Makefile')) ? 'make' : 'gcc';
  }
  return 'auto';
}

function listArtifacts(projectId: string): ArtifactInfo[] {
  const projectDir = resolveProjectDir(projectId);
  const artDir = path.join(projectDir, '.uade', 'artifacts');
  if (!fs.existsSync(artDir)) return [];
  const entries = fs.readdirSync(artDir, { withFileTypes: true });
  const results: ArtifactInfo[] = [];
  for (const e of entries) {
    if (!e.isFile()) continue;
    if (e.name === 'build.meta.json' || e.name === 'tsc.tsbuildinfo') continue;
    const full = path.join(artDir, e.name);
    const st = fs.statSync(full);
    const ext = path.extname(e.name).toLowerCase();
    const kind: ArtifactInfo['kind'] =
      ext === '.js' || ext === '.mjs'
        ? 'bundle'
        : ext === '.db' || ext === '.sqlite'
          ? 'database'
          : ext === '' || ext === '.out' || ext === '.elf' || ext === '.wasm'
            ? 'binary'
            : 'other';
    results.push({
      name: e.name,
      path: `.uade/artifacts/${e.name}`,
      sizeBytes: st.size,
      modifiedAt: st.mtime.toISOString(),
      kind,
      sha256: st.size <= 5 * 1024 * 1024 ? sha256File(full) : '',
    });
  }
  return results;
}

interface BuildCacheMeta {
  hash: string;
  toolchain: string;
  commandDisplay: string;
  artifactName: string;
  diagnostics: DiagnosticItem[];
  builtAt: string;
}

function readBuildMeta(artDir: string): BuildCacheMeta | null {
  const metaPath = path.join(artDir, 'build.meta.json');
  if (!fs.existsSync(metaPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(metaPath, 'utf8')) as BuildCacheMeta;
  } catch {
    return null;
  }
}

function writeBuildMeta(artDir: string, meta: BuildCacheMeta): void {
  try {
    fs.mkdirSync(artDir, { recursive: true });
    fs.writeFileSync(path.join(artDir, 'build.meta.json'), JSON.stringify(meta, null, 2), 'utf8');
  } catch {
    // Non-fatal cache write error
  }
}

function computeProjectBuildHash(projectDir: string, cacheKey: string, extensions: Set<string>): string {
  const hasher = crypto.createHash('sha256');
  hasher.update(cacheKey);
  const collected: string[] = [];
  const ignoreDirs = new Set(['.uade', '.git', 'node_modules', 'dist', 'build', '__pycache__']);

  const walk = (dir: string, relBase = '') => {
    if (collected.length >= 200) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ignoreDirs.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(full, rel);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (extensions.has(ext) || ent.name === 'Makefile' || ent.name === 'tsconfig.json' || ent.name === 'package.json') {
          collected.push(rel);
        }
      }
    }
  };
  walk(projectDir);
  collected.sort();
  for (const rel of collected) {
    try {
      const full = path.join(projectDir, rel);
      const st = fs.statSync(full);
      if (st.size > 1024 * 1024) continue;
      hasher.update(`\n--FILE:${rel}--\n`);
      hasher.update(fs.readFileSync(full));
    } catch {
      // skip unreadable
    }
  }
  return hasher.digest('hex');
}

function resolveEntryFile(
  projectId: string,
  projectDir: string,
  profile: BuildProfile,
  meta: ReturnType<typeof getProjectMeta>,
  requestedEntryFile?: string
): string {
  let entryRel = (requestedEntryFile || profile.entryFile || meta.entryFile || '').replace(/^\/+/, '');
  if (!entryRel) {
    throw new Error('No entry file specified.');
  }

  const initialExt = path.extname(entryRel).toLowerCase();
  const isHeaderFile = ['.h', '.hpp', '.hh', '.hxx'].includes(initialExt);
  const isCSourceFile = ['.c', '.cpp', '.cc', '.cxx'].includes(initialExt);
  let routeToPrimary = isHeaderFile;
  if (!routeToPrimary && isCSourceFile) {
    try {
      const curAbs = resolveProjectFile(projectId, entryRel);
      if (fs.existsSync(curAbs)) {
        const curTxt = fs.readFileSync(curAbs, 'utf8');
        if (!/\b(int|void)\s+main\s*\(/.test(curTxt)) {
          routeToPrimary = true;
        }
      }
    } catch {
      // keep current entryRel
    }
  }
  if (routeToPrimary) {
    const fallback = (profile.entryFile || meta.entryFile || '').replace(/^\/+/, '');
    if (
      fallback &&
      !['.h', '.hpp', '.hh', '.hxx'].includes(path.extname(fallback).toLowerCase()) &&
      fs.existsSync(path.join(projectDir, fallback))
    ) {
      entryRel = fallback;
    } else {
      const candidates = ['main.cpp', 'main.cc', 'main.c', 'src/main.cpp', 'src/main.c'];
      const found = candidates.find((c) => fs.existsSync(path.join(projectDir, c)));
      if (found) entryRel = found;
    }
  }
  return entryRel;
}

function gatherSiblingCCppSources(projectDir: string, entryRel: string, isCpp: boolean, isAsm: boolean): {
  sources: string[];
  autoLink: string[];
} {
  const sources: string[] = [entryRel];
  if (!isAsm) {
    const siblingExts = isCpp ? ['.cpp', '.cc', '.cxx'] : ['.c'];
    const ignoreDirs = new Set(['.uade', '.git', 'node_modules', 'dist', 'build']);
    const scanDir = (dir: string, relBase = '') => {
      if (sources.length >= 40) return;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ignoreDirs.has(ent.name)) continue;
        const full = path.join(dir, ent.name);
        const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
          scanDir(full, rel);
        } else if (ent.isFile() && rel !== entryRel && siblingExts.includes(path.extname(ent.name).toLowerCase())) {
          try {
            const txt = fs.readFileSync(full, 'utf8');
            if (!/\b(int|void)\s+main\s*\(/.test(txt)) {
              sources.push(rel);
            }
          } catch {
            // ignore unreadable
          }
        }
      }
    };
    scanDir(projectDir);
  }
  const combinedSrc = sources
    .map((s) => {
      try {
        return fs.readFileSync(path.join(projectDir, s), 'utf8');
      } catch {
        return '';
      }
    })
    .join('\n');
  const autoLink: string[] = [];
  if (/#include\s*<(math\.h|cmath)>/.test(combinedSrc)) autoLink.push('-lm');
  if (/#include\s*<(pthread\.h|thread)>/.test(combinedSrc)) autoLink.push('-pthread');
  return { sources, autoLink };
}

function buildFileTree(rootDir: string, currentRel = ''): FileNode[] {
  const dirPath = currentRel ? path.join(rootDir, currentRel) : rootDir;
  if (!fs.existsSync(dirPath)) return [];
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  const nodes: FileNode[] = [];
  for (const e of entries) {
    if (e.name === '.git' || e.name === 'node_modules' || e.name === '.uade' || e.name === '__pycache__') continue;
    const rel = currentRel ? `${currentRel}/${e.name}` : e.name;
    const full = path.join(rootDir, rel);
    try {
      const st = fs.statSync(full);
      if (e.isDirectory()) {
        nodes.push({
          name: e.name,
          path: rel,
          type: 'directory',
          children: buildFileTree(rootDir, rel),
        });
      } else if (e.isFile()) {
        nodes.push({
          name: e.name,
          path: rel,
          type: 'file',
          size: st.size,
          updatedAt: st.mtime.toISOString(),
        });
      }
    } catch {
      // Skip unreadable entries
    }
  }
  nodes.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return nodes;
}

function countFiles(nodes: FileNode[]): number {
  let c = 0;
  for (const n of nodes) {
    if (n.type === 'file') c += 1;
    else if (n.children) c += countFiles(n.children);
  }
  return c;
}

function searchInProject(projectDir: string, query: string): SearchMatch[] {
  const matches: SearchMatch[] = [];
  const needle = query.toLowerCase();
  const walk = (rel: string) => {
    if (matches.length >= 120) return;
    const fullDir = rel ? path.join(projectDir, rel) : projectDir;
    const entries = fs.readdirSync(fullDir, { withFileTypes: true });
    for (const e of entries) {
      if (matches.length >= 120) return;
      if (e.name === '.git' || e.name === 'node_modules' || e.name === '.uade') continue;
      const nextRel = rel ? `${rel}/${e.name}` : e.name;
      const full = path.join(projectDir, nextRel);
      if (e.isDirectory()) {
        walk(nextRel);
      } else if (e.isFile()) {
        const st = fs.statSync(full);
        if (st.size > 512 * 1024) continue;
        const ext = path.extname(e.name).toLowerCase();
        if (['.png', '.jpg', '.jpeg', '.gif', '.o', '.so', '.a', '.db', '.sqlite', '.wasm'].includes(ext)) continue;
        const content = fs.readFileSync(full, 'utf8');
        const lines = content.split('\n');
        for (let i = 0; i < lines.length; i++) {
          const idx = lines[i].toLowerCase().indexOf(needle);
          if (idx >= 0) {
            matches.push({
              path: nextRel,
              line: i + 1,
              column: idx + 1,
              preview: lines[i].trim().slice(0, 140),
            });
            if (matches.length >= 120) break;
          }
        }
      }
    }
  };
  walk('');
  return matches;
}

// Persistent terminal sessions (strictly owned per user)
interface LiveTerminal {
  id: string;
  ownerUid: string;
  title: string;
  cwd: string;
  createdAt: string;
  proc: ChildProcess | null;
  alive: boolean;
  exitCode: number | null;
  lastCommand?: string;
  ptyMode: boolean;
  buffer: string;
  events: { id: number; text: string }[];
  nextSeq: number;
  clients: Set<Response>;
  idleTimer: NodeJS.Timeout | null;
  lifeTimer: NodeJS.Timeout | null;
}

const terminals = new Map<string, LiveTerminal>();

function destroyTerminalSession(term: LiveTerminal): void {
  if (term.idleTimer) clearTimeout(term.idleTimer);
  if (term.lifeTimer) clearTimeout(term.lifeTimer);
  term.idleTimer = null;
  term.lifeTimer = null;
  if (term.alive) {
    term.alive = false;
    releaseUserSlot(term.ownerUid, 'terminal');
  }
  try {
    term.proc?.kill('SIGTERM');
  } catch {
    // ignore
  }
  terminals.delete(term.id);
}

function resetTerminalIdleTimer(term: LiveTerminal): void {
  if (term.idleTimer) clearTimeout(term.idleTimer);
  term.idleTimer = setTimeout(() => {
    broadcastTerminal(term, '\r\n\x1b[90m[session closed after 15m idle timeout]\x1b[0m\r\n');
    destroyTerminalSession(term);
  }, TERMINAL_IDLE_TIMEOUT_MS);
}

function broadcastTerminal(t: LiveTerminal, chunk: string): void {
  t.buffer = (t.buffer + chunk).slice(-64 * 1024);
  const seq = t.nextSeq++;
  t.events.push({ id: seq, text: chunk });
  if (t.events.length > 500) t.events.shift();
  const payload = `id: ${seq}\ndata: ${JSON.stringify({ type: 'data', text: chunk, seq })}\n\n`;
  for (const res of t.clients) {
    res.write(payload);
  }
}

function createTerminalSession(ownerUid: string, title?: string, projectId?: string): LiveTerminal {
  const id = crypto.randomUUID().slice(0, 8);
  const userRoot = getUserWorkspaceRoot(ownerUid);
  let cwd = userRoot;
  if (projectId) {
    try {
      const pdir = resolveProjectDir(projectId, ownerUid);
      if (fs.existsSync(pdir)) cwd = pdir;
    } catch {
      cwd = userRoot;
    }
  }
  const tmpDir = path.join(UADE_TMP_ROOT, `term-${id}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  const env = buildSandboxedEnv(tmpDir, {
    TERM: 'xterm-256color',
  });

  const ptyBridge = path.resolve(APP_ROOT, 'server', 'pty_bridge.py');
  const pyBin = resolveFirstBinary(['python3', 'python']);
  const shellBin = resolveFirstBinary(['bash', 'sh']);
  const usePty = Boolean(pyBin && fs.existsSync(ptyBridge));

  let proc: ChildProcess | null = null;
  if (usePty && pyBin) {
    proc = spawn(pyBin, ['-u', ptyBridge, cwd, '100', '28'], {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } else if (shellBin) {
    const shellArgs = path.basename(shellBin) === 'bash' ? ['--noprofile', '--norc', '-i'] : ['-i'];
    proc = spawn(shellBin, shellArgs, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }

  const term: LiveTerminal = {
    id,
    ownerUid,
    title: (title || `Shell ${[...terminals.values()].filter((t) => t.ownerUid === ownerUid).length + 1}`).slice(0, 40),
    cwd,
    createdAt: new Date().toISOString(),
    proc,
    alive: Boolean(proc),
    exitCode: proc ? null : 127,
    ptyMode: usePty,
    buffer: '',
    events: [],
    nextSeq: 1,
    clients: new Set(),
    idleTimer: null,
    lifeTimer: null,
  };

  if (!proc) {
    releaseUserSlot(ownerUid, 'terminal');
    broadcastTerminal(
      term,
      `\r\n\x1b[31mNo interactive shell binary (python3/bash/sh) was found on this host.\x1b[0m\r\n`
    );
    terminals.set(id, term);
    return term;
  }

  resetTerminalIdleTimer(term);
  term.lifeTimer = setTimeout(() => {
    broadcastTerminal(term, '\r\n\x1b[90m[session reached 60m max lifetime]\x1b[0m\r\n');
    destroyTerminalSession(term);
  }, TERMINAL_MAX_LIFETIME_MS);

  const banner = `\x1b[36mUADE ${usePty ? 'PTY' : 'User-Space'} Shell (${os.platform()} ${os.arch()})\x1b[0m\r\n\x1b[90mIsolated user workspace · Interactive REPL & resize enabled · Host secrets scrubbed\x1b[0m\r\n`;
  broadcastTerminal(term, banner);

  if (usePty) {
    let partial = '';
    proc.stdout?.on('data', (d: Buffer) => {
      partial += d.toString('utf8');
      const lines = partial.split('\n');
      partial = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.type === 'data' && msg.text) {
            broadcastTerminal(term, String(msg.text));
          } else if (msg.type === 'exit') {
            term.alive = false;
            term.exitCode = typeof msg.code === 'number' ? msg.code : 0;
          }
        } catch {
          broadcastTerminal(term, line + '\n');
        }
      }
    });
  } else {
    proc.stdout?.on('data', (d: Buffer) => broadcastTerminal(term, d.toString('utf8')));
  }
  proc.stderr?.on('data', (d: Buffer) => broadcastTerminal(term, d.toString('utf8')));
  proc.on('error', (err) => {
    if (term.alive) {
      term.alive = false;
      releaseUserSlot(term.ownerUid, 'terminal');
    }
    term.exitCode = 127;
    broadcastTerminal(term, `\r\n\x1b[31m[shell error: ${sanitizeClientError(err)}]\x1b[0m\r\n`);
    for (const res of term.clients) {
      res.write(`data: ${JSON.stringify({ type: 'exit', code: 127 })}\n\n`);
    }
  });
  proc.on('close', (code) => {
    if (term.alive) {
      term.alive = false;
      releaseUserSlot(term.ownerUid, 'terminal');
    }
    term.exitCode = term.exitCode ?? code;
    broadcastTerminal(term, `\r\n\x1b[90m[session exited with code ${term.exitCode ?? 'signal'}]\x1b[0m\r\n`);
    for (const res of term.clients) {
      res.write(`data: ${JSON.stringify({ type: 'exit', code: term.exitCode })}\n\n`);
    }
  });

  terminals.set(id, term);
  return term;
}

// Live Python debugger sessions (strictly owned per user)
interface LiveDebugSession {
  id: string;
  ownerUid: string;
  projectId: string;
  entryFile: string;
  proc: ChildProcess;
  clients: Set<Response>;
  events: DebugEvent[];
  alive: boolean;
}

const debugSessions = new Map<string, LiveDebugSession>();

function emitDebug(session: LiveDebugSession, ev: DebugEvent): void {
  session.events.push(ev);
  if (session.events.length > 200) session.events.shift();
  const payload = `data: ${JSON.stringify(ev)}\n\n`;
  for (const res of session.clients) {
    res.write(payload);
  }
}

function ensureUserSeedWorkspace(uid: string): string {
  const userRoot = getUserWorkspaceRoot(uid);
  const sentinel = path.join(userRoot, '.uade-seeded');
  if (fs.existsSync(sentinel)) return userRoot;

  try {
    const entries = fs.readdirSync(WORKSPACE_ROOT, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith('.') || ent.name === 'users') continue;
      const src = path.join(WORKSPACE_ROOT, ent.name);
      const dst = path.join(userRoot, ent.name);
      if (fs.existsSync(dst)) continue;
      fs.cpSync(src, dst, {
        recursive: true,
        filter: (p) => !p.includes(`${path.sep}node_modules`) && !p.includes(`${path.sep}.uade${path.sep}artifacts`),
      });
    }
    fs.writeFileSync(sentinel, new Date().toISOString(), 'utf8');
  } catch {
    // non-fatal best-effort seed
  }
  return userRoot;
}

async function createServer() {
  ensureDirectories();
  await seedInitialWorkspace();
  // Warm toolchain probe
  await probeAllToolchains(true);

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // Security headers (iframe-safe so preview shell works inside AI Studio & Android TWA)
  app.use(
    helmet({
      frameguard: false,
      crossOriginEmbedderPolicy: false,
      crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'", 'https://apis.google.com', 'https://www.gstatic.com'],
          styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
          fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com'],
          imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
          connectSrc: [
            "'self'",
            'https://*.googleapis.com',
            'https://*.firebaseio.com',
            'https://identitytoolkit.googleapis.com',
            'https://securetoken.googleapis.com',
            'wss://*.firebaseio.com',
            'ws:',
            'wss:',
          ],
          frameSrc: [
            "'self'",
            'blob:',
            'https://*.firebaseapp.com',
            'https://accounts.google.com',
          ],
          workerSrc: ["'self'", 'blob:'],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
        },
      },
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    })
  );

  // Structured request logger & Origin / CSRF guard on mutating routes
  app.use(requestLoggerMiddleware);
  app.use(createOriginCheckMiddleware());
  app.use(express.json({ limit: '6mb' }));
  app.use(createPublicHealthRouter());

  const keyByUserOrIp = (req: Request) => req.authUser?.uid || req.ip || 'anon';
  const apiLimiter = rateLimit({
    windowMs: 60_000,
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: keyByUserOrIp,
    validate: { xForwardedForHeader: false, default: false },
    message: { error: 'Too many requests. Please wait a moment and try again.' },
  });
  const authTicketLimiter = rateLimit({
    windowMs: 60_000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: keyByUserOrIp,
    validate: { xForwardedForHeader: false, default: false },
    message: { error: 'Too many stream ticket requests. Wait a moment and retry.' },
  });
  const execLimiter = rateLimit({
    windowMs: 60_000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: keyByUserOrIp,
    validate: { xForwardedForHeader: false, default: false },
    message: { error: 'Execution rate limit reached (30/min). Wait a moment before running again.' },
  });
  const heavyLimiter = rateLimit({
    windowMs: 60_000,
    max: 12,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: keyByUserOrIp,
    validate: { xForwardedForHeader: false, default: false },
    message: { error: 'Operation rate limit reached (12/min). Please wait before retrying.' },
  });

  // Minimal public health & template metadata routes
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/templates', (_req, res) => {
    res.json(
      PROJECT_TEMPLATES.map((t) => ({
        id: t.id,
        name: t.name,
        language: t.language,
        description: t.description,
        entryFile: t.entryFile,
        isScaffoldOnly: Boolean(t.isScaffoldOnly),
      }))
    );
  });

  const requireAuth = createRequireAuth();

  // Authenticate SSE / preview routes via short-lived opaque ticket (cookie or query) OR Bearer header
  const resolveStreamOrPreviewUid = async (
    req: Request,
    scope: TicketScope,
    resourceId: string
  ): Promise<string | null> => {
    const bearer = extractBearerToken(req);
    if (bearer) {
      try {
        const user = await verifyFirebaseIdToken(bearer);
        return user.uid;
      } catch {
        return null;
      }
    }
    const queryTicket = typeof req.query.ticket === 'string' ? req.query.ticket : undefined;
    const cookies = parseCookieHeader(req.headers.cookie);
    const cookieTicket = scope === 'preview' ? cookies['uade_preview_ticket'] : undefined;
    const candidate = queryTicket || cookieTicket;
    const ticket = validateStreamTicket(candidate, scope, resourceId);
    if (ticket) {
      req.streamTicket = ticket;
      return ticket.uid;
    }
    return null;
  };

  // Issue short-lived opaque ticket for EventSource SSE streams or sandboxed preview iframe
  app.post('/api/auth/stream-ticket', authTicketLimiter, requireAuth, (req, res) => {
    try {
      const { scope, resourceId } = req.body || {};
      const validScopes = new Set<TicketScope>(['run-stream', 'terminal-stream', 'debug-stream', 'preview']);
      if (!validScopes.has(scope) || typeof resourceId !== 'string' || !resourceId.trim()) {
        return res.status(400).json({ error: 'Valid scope and resourceId are required.' });
      }
      const cleanId = resourceId.trim();
      const uid = req.authUser!.uid;

      if (scope === 'run-stream') {
        const session = runSessions.get(cleanId);
        if (!session || session.ownerUid !== uid) {
          return res.status(403).json({ error: 'Not authorized for this run session.' });
        }
      } else if (scope === 'terminal-stream') {
        const term = terminals.get(cleanId);
        if (!term || term.ownerUid !== uid) {
          return res.status(403).json({ error: 'Not authorized for this terminal session.' });
        }
      } else if (scope === 'debug-stream') {
        const dbg = debugSessions.get(cleanId);
        if (!dbg || dbg.ownerUid !== uid) {
          return res.status(403).json({ error: 'Not authorized for this debug session.' });
        }
      } else if (scope === 'preview') {
        const dir = resolveProjectDir(cleanId, uid);
        if (!fs.existsSync(dir)) {
          return res.status(404).json({ error: 'Project not found.' });
        }
      }

      const ticket = issueStreamTicket({ uid, scope, resourceId: cleanId });
      if (scope === 'preview') {
        res.setHeader(
          'Set-Cookie',
          `uade_preview_ticket=${ticket.id}; Path=/api/preview/${encodeURIComponent(cleanId)}; Max-Age=900; HttpOnly; Secure; SameSite=None; Partitioned`
        );
      }
      return res.json({ ticket: ticket.id, expiresAt: ticket.expiresAt });
    } catch (err: any) {
      return res.status(400).json({ error: sanitizeClientError(err) });
    }
  });

  // Require auth + per-user workspace isolation on all other /api/* routes
  app.use('/api', (req, res, next) => {
    // Already handled above or handled by ticket middleware on SSE/preview routes
    if (
      req.path === '/health' ||
      req.path === '/templates' ||
      req.path === '/auth/stream-ticket' ||
      /^\/runs\/[^/]+\/stream$/.test(req.path) ||
      /^\/terminal\/sessions\/[^/]+\/stream$/.test(req.path) ||
      /^\/debug\/[^/]+\/stream$/.test(req.path) ||
      /^\/preview\/[^/]+/.test(req.path)
    ) {
      return next();
    }
    return apiLimiter(req, res, () => {
      requireAuth(req, res, () => {
        const uid = req.authUser!.uid;
        ensureUserSeedWorkspace(uid);
        return runWithUserWorkspace(uid, () => next());
      });
    });
  });

  // Current authenticated user summary
  app.get('/api/auth/me', (req, res) => {
    const u = req.authUser!;
    res.json({
      uid: u.uid,
      email: u.email,
      emailVerified: u.emailVerified,
      name: u.name,
      isAdmin: u.isAdmin,
    });
  });

  // System metrics (no internal hostnames or absolute host paths exposed)
  app.get('/api/system', async (_req, res) => {
    const mem = getFreeMemInfo();
    const userRoot = getActiveWorkspaceRoot();
    const projectDirs = fs
      .readdirSync(userRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.'));
    const metrics: SystemMetrics = {
      platform: os.platform(),
      arch: os.arch(),
      release: 'linux',
      hostname: 'sandbox',
      nodeVersion: process.version,
      cpuCount: os.cpus().length,
      totalMemMb: mem.totalMemMb,
      freeMemMb: mem.freeMemMb,
      usedMemMb: mem.usedMemMb,
      uptimeSec: Math.round(os.uptime()),
      workspaceRoot: 'workspace',
      workspaceBytes: getDirectorySizeBytes(userRoot),
      tempBytes: 0,
      projectCount: projectDirs.length,
      androidPrimaryTarget: 'arm64-v8a (Android 10 / API 29+)',
      environmentNotice:
        'Your projects are isolated inside your account workspace with per-process CPU, file-size, open-file, and rate limits. Native multi-tenant microVM isolation requires a dedicated worker pool.',
    };
    res.json(metrics);
  });

  // Full app source code ZIP export (admin-only; excludes secrets, user workspaces, and screenshots)
  app.get('/api/system/export-source', requireAdmin, async (_req, res) => {
    try {
      const { buffer, filename, sha256, fileCount } = await createAppSourceZipBuffer();
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('X-Archive-SHA256', sha256);
      res.setHeader('X-Archive-Files', String(fileCount));
      res.send(buffer);
    } catch (err: any) {
      res.status(500).json({ error: sanitizeClientError(err) });
    }
  });

  // Projects list (scoped strictly to authenticated user workspace)
  app.get('/api/projects', async (_req, res) => {
    const userRoot = getActiveWorkspaceRoot();
    const dirs = fs
      .readdirSync(userRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.'));

    const projects: ProjectSummary[] = [];
    for (const d of dirs) {
      const id = d.name;
      const full = path.join(userRoot, id);
      const st = fs.statSync(full);
      const meta = getProjectMeta(id);
      const tree = buildFileTree(full);
      const hasGit = fs.existsSync(path.join(full, '.git'));
      let gitBranch: string | undefined;
      if (hasGit) {
        const b = await runProcess('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: full, timeoutMs: 2500 });
        if (b.exitCode === 0) gitBranch = b.stdout.trim();
      }
      projects.push({
        id,
        name: meta.name,
        language: meta.language,
        template: meta.template,
        description: meta.description,
        entryFile: meta.entryFile,
        fileCount: countFiles(tree),
        sizeBytes: getDirectorySizeBytes(full),
        updatedAt: st.mtime.toISOString(),
        hasGit,
        gitBranch,
        isScaffoldOnly: meta.isScaffoldOnly,
      });
    }
    projects.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    res.json(projects);
  });

  // Create project
  app.post('/api/projects', (req, res) => {
    try {
      const { name, templateId, language, description } = req.body || {};
      if (!name || typeof name !== 'string' || !name.trim()) {
        return res.status(400).json({ error: 'Project name is required.' });
      }
      const id = sanitizeId(name);
      const dir = resolveProjectDir(id);
      if (fs.existsSync(dir)) {
        return res.status(409).json({ error: `A project named "${id}" already exists.` });
      }
      const tpl = PROJECT_TEMPLATES.find((t) => t.id === templateId);
      if (tpl) {
        writeProjectFiles(dir, {
          ...tpl,
          id,
          name: name.trim(),
          description: description ? String(description).trim() : tpl.description,
        });
      } else {
        fs.mkdirSync(path.join(dir, '.uade', 'artifacts'), { recursive: true });
        const lang = String(language || 'C');
        const entry =
          lang === 'Python'
            ? 'main.py'
            : lang === 'JavaScript'
              ? 'index.js'
              : lang === 'TypeScript'
                ? 'index.ts'
                : lang === 'C++'
                  ? 'main.cpp'
                  : lang === 'HTML/CSS'
                    ? 'index.html'
                    : lang === 'Shell'
                      ? 'script.sh'
                      : 'main.c';
        const starter =
          entry.endsWith('.py')
            ? 'print("Hello from UADE Python")\n'
            : entry.endsWith('.js') || entry.endsWith('.ts')
              ? 'console.log("Hello from UADE");\n'
              : entry.endsWith('.cpp')
                ? '#include <iostream>\nint main() {\n    std::cout << "Hello from UADE C++" << std::endl;\n    return 0;\n}\n'
                : entry.endsWith('.html')
                  ? '<!doctype html><html><body><h1>Hello UADE</h1></body></html>\n'
                  : entry.endsWith('.sh')
                    ? '#!/usr/bin/env bash\necho "Hello from UADE Shell"\n'
                    : '#include <stdio.h>\nint main(void) {\n    printf("Hello from UADE C\\n");\n    return 0;\n}\n';
        fs.writeFileSync(path.join(dir, entry), starter, 'utf8');
        fs.writeFileSync(
          path.join(dir, '.uade', 'project.json'),
          JSON.stringify(
            {
              name: name.trim(),
              language: lang,
              template: 'blank',
              description: String(description || `${lang} project`),
              entryFile: entry,
              isScaffoldOnly: false,
            },
            null,
            2
          ),
          'utf8'
        );
        fs.writeFileSync(
          path.join(dir, '.uade', 'build.json'),
          JSON.stringify(
            {
              activeProfile: 'Default',
              profiles: [
                {
                  name: 'Default',
                  mode: 'debug',
                  compilerFlags: '',
                  linkerFlags: '',
                  entryFile: entry,
                  buildSystem: 'auto',
                  env: {},
                  timeoutMs: 12000,
                },
              ],
            },
            null,
            2
          ),
          'utf8'
        );
      }
      res.status(201).json({ id });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // Delete project
  app.delete('/api/projects/:id', (req, res) => {
    try {
      const dir = resolveProjectDir(req.params.id);
      if (!fs.existsSync(dir)) return res.status(404).json({ error: 'Project not found.' });
      fs.rmSync(dir, { recursive: true, force: true });
      res.json({ ok: true });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // File tree
  app.get('/api/projects/:id/files', (req, res) => {
    try {
      const dir = resolveProjectDir(req.params.id);
      if (!fs.existsSync(dir)) return res.status(404).json({ error: 'Project not found.' });
      res.json({
        tree: buildFileTree(dir),
        meta: getProjectMeta(req.params.id),
        artifacts: listArtifacts(req.params.id),
      });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // Read file
  app.get('/api/projects/:id/file', (req, res) => {
    try {
      const rel = String(req.query.path || '');
      const full = resolveProjectFile(req.params.id, rel);
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
        return res.status(404).json({ error: 'File not found.' });
      }
      const st = fs.statSync(full);
      if (st.size > MAX_FILE_READ_BYTES) {
        return res.status(413).json({ error: 'File exceeds 2 MB editor limit.' });
      }
      const content = fs.readFileSync(full, 'utf8');
      res.json({ path: rel, content, size: st.size, updatedAt: st.mtime.toISOString() });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // Write/create file (with per-user storage quota + optimistic concurrency check)
  app.put('/api/projects/:id/file', (req, res) => {
    try {
      const { path: rel, content, baseMtime } = req.body || {};
      if (!rel || typeof rel !== 'string') return res.status(400).json({ error: 'File path required.' });
      const text = typeof content === 'string' ? content : '';
      const bytes = Buffer.byteLength(text, 'utf8');
      if (bytes > MAX_FILE_READ_BYTES) {
        return res.status(413).json({ error: 'File exceeds 2 MB editor limit.' });
      }
      checkUserDiskQuota(req.authUser!.uid, bytes);
      const full = resolveProjectFile(req.params.id, rel);
      if (baseMtime && typeof baseMtime === 'string' && fs.existsSync(full) && fs.statSync(full).isFile()) {
        const currentMtime = fs.statSync(full).mtime.toISOString();
        if (currentMtime !== baseMtime) {
          return res.status(409).json({
            error: 'File changed on disk since you opened it.',
            conflict: true,
            serverContent: fs.readFileSync(full, 'utf8'),
            serverMtime: currentMtime,
          });
        }
      }
      fs.mkdirSync(path.dirname(full), { recursive: true });
      const tmp = `${full}.uade-tmp-${process.pid}`;
      fs.writeFileSync(tmp, text, 'utf8');
      fs.renameSync(tmp, full);
      const updatedAt = fs.statSync(full).mtime.toISOString();
      res.json({ ok: true, path: rel, size: bytes, updatedAt });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeClientError(err) });
    }
  });

  // Create directory
  app.post('/api/projects/:id/mkdir', (req, res) => {
    try {
      const { path: rel } = req.body || {};
      const full = resolveProjectFile(req.params.id, String(rel || ''));
      fs.mkdirSync(full, { recursive: true });
      res.json({ ok: true });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeClientError(err) });
    }
  });

  // Rename/move file or folder
  app.post('/api/projects/:id/rename', (req, res) => {
    try {
      const { from, to } = req.body || {};
      const src = resolveProjectFile(req.params.id, String(from || ''));
      const dst = resolveProjectFile(req.params.id, String(to || ''));
      if (!fs.existsSync(src)) return res.status(404).json({ error: 'Source path not found.' });
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.renameSync(src, dst);
      res.json({ ok: true });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeClientError(err) });
    }
  });

  // Delete file or folder
  app.delete('/api/projects/:id/file', (req, res) => {
    try {
      const rel = String(req.query.path || '');
      if (!rel) return res.status(400).json({ error: 'Path required.' });
      const full = resolveProjectFile(req.params.id, rel);
      if (!fs.existsSync(full)) return res.status(404).json({ error: 'File not found.' });
      fs.rmSync(full, { recursive: true, force: true });
      res.json({ ok: true });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeClientError(err) });
    }
  });

  // Upload file (with per-user storage quota check)
  app.post('/api/projects/:id/upload', (req, res) => {
    try {
      const { path: rel, content } = req.body || {};
      if (!rel || typeof content !== 'string') return res.status(400).json({ error: 'path and content required.' });
      const bytes = Buffer.byteLength(content, 'utf8');
      if (bytes > MAX_UPLOAD_BYTES) {
        return res.status(413).json({ error: 'File exceeds 5 MB upload limit.' });
      }
      checkUserDiskQuota(req.authUser!.uid, bytes);
      const full = resolveProjectFile(req.params.id, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
      res.json({ ok: true, path: rel });
    } catch (err: any) {
      res.status(400).json({ error: sanitizeClientError(err) });
    }
  });

  // Search project content
  app.get('/api/projects/:id/search', (req, res) => {
    try {
      const q = String(req.query.q || '').trim();
      if (!q || q.length < 2) return res.json([]);
      const dir = resolveProjectDir(req.params.id);
      res.json(searchInProject(dir, q));
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // Build config
  app.get('/api/projects/:id/build-config', (req, res) => {
    try {
      res.json(readBuildConfig(req.params.id));
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.put('/api/projects/:id/build-config', (req, res) => {
    try {
      const dir = resolveProjectDir(req.params.id);
      fs.mkdirSync(path.join(dir, '.uade'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.uade', 'build.json'), JSON.stringify(req.body, null, 2), 'utf8');
      res.json({ ok: true });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // Cancel active execution
  app.post('/api/executions/:execId/cancel', (req, res) => {
    const cancelled = cancelExecution(req.params.execId);
    res.json({ ok: cancelled });
  });

  // Real Build / Run Engine
  async function executeProject(
    projectId: string,
    action: 'build' | 'run',
    options: { entryFile?: string; stdin?: string; timeoutMs?: number; execId?: string }
  ): Promise<ExecutionResult> {
    const execId = options.execId || crypto.randomUUID();
    const projectDir = resolveProjectDir(projectId);
    if (!fs.existsSync(projectDir)) {
      throw new Error('Project not found');
    }
    const cfg = readBuildConfig(projectId);
    const profile = cfg.profiles.find((p) => p.name === cfg.activeProfile) || cfg.profiles[0];
    const meta = getProjectMeta(projectId);
    const entryRel = resolveEntryFile(projectId, projectDir, profile, meta, options.entryFile);

    const entryAbs = resolveProjectFile(projectId, entryRel);
    if (!fs.existsSync(entryAbs)) {
      throw new Error(`Entry file not found: ${entryRel}`);
    }

    const ext = path.extname(entryRel).toLowerCase();
    const timeoutMs = Math.min(Math.max(options.timeoutMs ?? profile.timeoutMs ?? 12000, 1000), 60000);
    const artDir = path.join(projectDir, '.uade', 'artifacts');
    fs.mkdirSync(artDir, { recursive: true });

    // Check unsupported (not installed) compilers honestly!
    const unsupportedMap: Record<string, { bin: string; label: string }> = {
      '.rs': { bin: 'rustc', label: 'Rust (rustc)' },
      '.go': { bin: 'go', label: 'Go' },
      '.java': { bin: 'javac', label: 'Java (javac)' },
      '.kt': { bin: 'kotlinc', label: 'Kotlin (kotlinc)' },
      '.kts': { bin: 'kotlinc', label: 'Kotlin Script' },
      '.cs': { bin: 'dotnet', label: '.NET (C#)' },
      '.swift': { bin: 'swift', label: 'Swift' },
      '.dart': { bin: 'dart', label: 'Dart' },
      '.rb': { bin: 'ruby', label: 'Ruby' },
      '.php': { bin: 'php', label: 'PHP' },
      '.lua': { bin: 'lua', label: 'Lua' },
      '.zig': { bin: 'zig', label: 'Zig' },
      '.f90': { bin: 'gfortran', label: 'Fortran' },
      '.hs': { bin: 'ghc', label: 'Haskell' },
      '.ex': { bin: 'elixir', label: 'Elixir' },
      '.erl': { bin: 'erlc', label: 'Erlang' },
      '.scala': { bin: 'scalac', label: 'Scala' },
      '.r': { bin: 'Rscript', label: 'R' },
      '.jl': { bin: 'julia', label: 'Julia' },
      '.m': { bin: 'octave', label: 'Octave' },
    };

    if (unsupportedMap[ext]) {
      const info = unsupportedMap[ext];
      const probe = await probeBinary(info.bin);
      if (!probe) {
        return {
          execId,
          ok: false,
          action,
          toolchain: info.label,
          commandDisplay: `${info.bin} ${entryRel}`,
          exitCode: 127,
          signal: null,
          timedOut: false,
          cancelled: false,
          durationMs: 0,
          stdout: '',
          stderr: `${info.label} compiler/runtime ("${info.bin}") is not installed on this host.\nOpen Compiler Manager to inspect the Android ARM64 install recipe, plugin manifest, or configure an optional Cloud Build endpoint.\nUADE never simulates compilation.`,
          diagnostics: [
            {
              file: entryRel,
              line: 1,
              column: 1,
              severity: 'error',
              message: `${info.label} is not installed on this host.`,
              source: info.bin,
            },
          ],
          artifacts: listArtifacts(projectId),
          errorMessage: `${info.label} is not installed.`,
        };
      }
    }

    // Respect profile.buildSystem for the project's primary entry file, but detect
    // from the active file extension when running a different file in a mixed-language project.
    const detected = detectBuildSystem(entryRel, projectDir);
    const isPrimaryEntry = entryRel === (profile.entryFile || meta.entryFile || '').replace(/^\/+/, '');
    const mode = profile.buildSystem === 'auto' || (!isPrimaryEntry && detected !== 'auto') ? detected : profile.buildSystem;
    const cFlags = splitFlags(profile.compilerFlags);
    const lFlags = splitFlags(profile.linkerFlags);

    // HTML / CSS web project (or browser DOM script inside a project with index.html)
    const hasIndexHtml = fs.existsSync(path.join(projectDir, 'index.html'));
    const entryContent =
      ext === '.js' || ext === '.mjs' || ext === '.cjs' || ext === '.ts' || ext === '.tsx' || ext === '.jsx'
        ? (() => {
            try {
              return fs.readFileSync(entryAbs, 'utf8');
            } catch {
              return '';
            }
          })()
        : '';
    const usesBrowserDom =
      (ext === '.js' || ext === '.mjs' || ext === '.cjs') &&
      /\b(document|window)\s*\./.test(entryContent) &&
      hasIndexHtml;

    if (ext === '.html' || ext === '.htm' || ext === '.css' || usesBrowserDom) {
      const previewTarget = ext === '.html' || ext === '.htm' ? entryRel : hasIndexHtml ? 'index.html' : entryRel;
      return {
        execId,
        ok: true,
        action,
        toolchain: 'Web Preview Engine',
        commandDisplay: `serve /api/preview/${projectId}/${previewTarget}`,
        exitCode: 0,
        signal: null,
        timedOut: false,
        cancelled: false,
        durationMs: 1,
        stdout: `Static web project ready at /api/preview/${projectId}/${previewTarget}\nSwitch to the Preview tab below to interact with the live sandboxed viewport.`,
        stderr: '',
        diagnostics: [],
        artifacts: listArtifacts(projectId),
      };
    }

    // SQL via Python sqlite3
    if (ext === '.sql' || mode === 'sqlite') {
      const dbPath = path.join(artDir, 'workspace.sqlite');
      const pyScript = `
import json, sqlite3, sys
sql_file, db_path = sys.argv[1], sys.argv[2]
with open(sql_file, 'r', encoding='utf-8') as f:
    script = f.read()
conn = sqlite3.connect(db_path)
results = []
import re
def strip_sql_comments(sql):
    out = re.sub(r'/[*].*?[*]/', '', sql, flags=re.S)
    lines = [ln for ln in out.splitlines() if not ln.strip().startswith('--')]
    return '\\n'.join(lines).strip()

try:
    cur = conn.cursor()
    buf = ''
    stmt_count = 0
    def run_stmt(raw):
        global stmt_count
        cleaned = strip_sql_comments(raw)
        if not cleaned or cleaned == ';':
            return
        stmt_count += 1
        cur.execute(raw)
        if cur.description:
            cols = [d[0] for d in cur.description]
            rows = [list(r) for r in cur.fetchmany(200)]
            results.append({'columns': cols, 'rows': rows, 'statementCount': stmt_count})
    for line in script.splitlines(True):
        buf += line
        if sqlite3.complete_statement(buf):
            run_stmt(buf)
            buf = ''
    if buf.strip():
        run_stmt(buf + ';')
    conn.commit()
    print(json.dumps({'ok': True, 'results': results, 'statements': stmt_count}, default=str))
except Exception as e:
    print(json.dumps({'ok': False, 'error': str(e)}))
    sys.exit(1)
finally:
    conn.close()
`;
      const pySqlBin = resolveFirstBinary(['python3', 'python']);
      const useNodeSqlite = !pySqlBin && isNodeSqliteAvailable();
      if (!pySqlBin && !useNodeSqlite) {
        return {
          execId,
          ok: false,
          action,
          toolchain: 'SQLite 3',
          commandDisplay: `sqlite3 ${entryRel}`,
          exitCode: 127,
          signal: null,
          timedOut: false,
          cancelled: false,
          durationMs: 0,
          stdout: '',
          stderr:
            'SQLite 3 runner requires Python 3 or Node.js 22+ built-in sqlite module, neither of which is available on this host.',
          diagnostics: [{ file: entryRel, line: 1, column: 1, severity: 'error', message: 'SQLite runtime not available.', source: 'sqlite3' }],
          artifacts: listArtifacts(projectId),
          errorMessage: 'SQLite runtime not available on this host.',
        };
      }
      const sqlEngineLabel = useNodeSqlite ? 'SQLite 3 (Node.js built-in)' : 'SQLite 3 (Python sqlite3)';
      const r = useNodeSqlite
        ? await runNodeSqlite({
            projectDir,
            entryAbs,
            dbPath,
            env: profile.env,
            timeoutMs,
            execId,
          })
        : await runProcess(pySqlBin!, ['-c', pyScript, entryAbs, dbPath], {
            cwd: projectDir,
            env: profile.env,
            timeoutMs,
            execId,
          });
      if (r.exitCode !== 0) {
        let msg = r.stderr || r.stdout;
        try {
          const parsed = JSON.parse(r.stdout);
          if (parsed.error) msg = parsed.error;
        } catch {
          // keep raw
        }
        return {
          execId,
          ok: false,
          action,
          toolchain: sqlEngineLabel,
          commandDisplay: `sqlite3 ${entryRel}`,
          exitCode: r.exitCode,
          signal: r.signal,
          timedOut: r.timedOut,
          cancelled: r.cancelled,
          durationMs: r.durationMs,
          stdout: '',
          stderr: msg,
          diagnostics: [{ file: entryRel, line: 1, column: 1, severity: 'error', message: msg, source: 'sqlite3' }],
          artifacts: listArtifacts(projectId),
        };
      }
      const parsed = JSON.parse(r.stdout || '{}');
      const tables = parsed.results || [];
      const textOut = tables
        .map((t: any) => {
          const header = t.columns.join(' | ');
          const sep = t.columns.map((c: string) => '-'.repeat(Math.max(c.length, 4))).join('-+-');
          const rows = t.rows.map((row: unknown[]) => row.map((v) => String(v ?? 'NULL')).join(' | ')).join('\n');
          return `${header}\n${sep}\n${rows}`;
        })
        .join('\n\n');
      return {
        execId,
        ok: true,
        action,
        toolchain: sqlEngineLabel,
        commandDisplay: `sqlite3 .uade/artifacts/workspace.sqlite < ${entryRel}`,
        exitCode: 0,
        signal: null,
        timedOut: false,
        cancelled: false,
        durationMs: r.durationMs,
        stdout: `Executed ${parsed.statements || 0} SQL statement(s).\n\n${textOut || '(no result rows returned)'}`,
        stderr: '',
        diagnostics: [],
        artifacts: listArtifacts(projectId),
        sqlResult: tables,
      };
    }

    const missingHostBinary = (label: string, bins: string[], cmdPreview: string): ExecutionResult => ({
      execId,
      ok: false,
      action,
      toolchain: label,
      commandDisplay: cmdPreview,
      exitCode: 127,
      signal: null,
      timedOut: false,
      cancelled: false,
      durationMs: 0,
      stdout: '',
      stderr:
        `${label} (${bins.join(' / ')}) is not installed on this server image.\n` +
        `This published Cloud Run container only ships the runtimes installed in its base image (Node.js is available for JS/TS/HTML/CSS).\n` +
        `To compile ${label} remotely, open Settings → Cloud Build Worker and connect a build host with ${bins[0]} installed, or run inside the development workbench.\n` +
        `UADE never simulates compilation.`,
      diagnostics: [
        {
          file: entryRel,
          line: 1,
          column: 1,
          severity: 'error',
          message: `${label} (${bins.join(' / ')}) is not installed on this server host.`,
          source: bins[0],
        },
      ],
      artifacts: listArtifacts(projectId),
      errorMessage: `${label} is not installed on this host.`,
    });

    // Make / C / C++ / Assembly
    if (mode === 'make' && fs.existsSync(path.join(projectDir, 'Makefile'))) {
      const makeBin = resolveFirstBinary(['make']);
      const nativeCC = resolveFirstBinary(['gcc', 'g++', 'cc', 'clang', 'clang++']);
      if (makeBin && nativeCC) {
        const targetBin = path.join(artDir, 'app');
        const makeArgs = cFlags.length > 0 ? [`CFLAGS=${cFlags.join(' ')}`] : [];
        const cExts = new Set(['.c', '.cpp', '.cc', '.cxx', '.h', '.hpp', '.hh', '.hxx', '.s', '.S']);
        const srcHash = computeProjectBuildHash(projectDir, `make:${entryRel}:${makeArgs.join(' ')}`, cExts);
        const cachedMeta = action === 'run' ? readBuildMeta(artDir) : null;
        const canSkipBuild = Boolean(
          cachedMeta &&
            cachedMeta.hash === srcHash &&
            cachedMeta.artifactName === 'app' &&
            ensureExecutable(targetBin)
        );

        let buildDurationMs = 0;
        let buildStderr = '';
        let diags: DiagnosticItem[] = cachedMeta?.diagnostics || [];

        if (!canSkipBuild) {
          const buildRes = await runProcess(makeBin, makeArgs, {
            cwd: projectDir,
            env: profile.env,
            timeoutMs,
            execId,
          });
          buildDurationMs = buildRes.durationMs;
          buildStderr = buildRes.stderr;
          diags = parseDiagnostics(buildRes.stderr, entryRel, 'gcc');
          if (buildRes.exitCode !== 0 || action === 'build') {
            if (buildRes.exitCode === 0 && fs.existsSync(targetBin)) {
              writeBuildMeta(artDir, {
                hash: srcHash,
                toolchain: 'GNU Make + GCC',
                commandDisplay: `make ${makeArgs.join(' ')}`.trim(),
                artifactName: 'app',
                diagnostics: diags,
                builtAt: new Date().toISOString(),
              });
            }
            return {
              execId,
              ok: buildRes.exitCode === 0,
              action,
              toolchain: 'GNU Make + GCC',
              commandDisplay: `make ${makeArgs.join(' ')}`.trim(),
              exitCode: buildRes.exitCode,
              signal: buildRes.signal,
              timedOut: buildRes.timedOut,
              cancelled: buildRes.cancelled,
              durationMs: buildRes.durationMs,
              stdout: buildRes.stdout,
              stderr: buildRes.stderr,
              diagnostics: diags,
              artifacts: listArtifacts(projectId),
            };
          }
          if (!fs.existsSync(targetBin)) {
            return {
              execId,
              ok: true,
              action,
              toolchain: 'GNU Make + GCC',
              commandDisplay: 'make',
              exitCode: 0,
              signal: null,
              timedOut: false,
              cancelled: false,
              durationMs: buildRes.durationMs,
              stdout: `${buildRes.stdout}\n(Build finished; no .uade/artifacts/app binary found to execute.)`,
              stderr: buildRes.stderr,
              diagnostics: diags,
              artifacts: listArtifacts(projectId),
            };
          }
          writeBuildMeta(artDir, {
            hash: srcHash,
            toolchain: 'GNU Make + GCC',
            commandDisplay: `make ${makeArgs.join(' ')}`.trim(),
            artifactName: 'app',
            diagnostics: diags,
            builtAt: new Date().toISOString(),
          });
        }

        const runRes = await runProcess(targetBin, [], {
          cwd: projectDir,
          env: profile.env,
          stdin: options.stdin,
          timeoutMs,
          execId,
        });
        return {
          execId,
          ok: runRes.exitCode === 0 && !runRes.timedOut && !runRes.cancelled,
          action,
          toolchain: 'GNU Make + GCC',
          commandDisplay: canSkipBuild ? `./.uade/artifacts/app (cached build)` : `make && ./.uade/artifacts/app`,
          exitCode: runRes.exitCode,
          signal: runRes.signal,
          timedOut: runRes.timedOut,
          cancelled: runRes.cancelled,
          durationMs: buildDurationMs + runRes.durationMs,
          stdout: runRes.stdout,
          stderr: [buildStderr, runRes.stderr].filter(Boolean).join('\n'),
          diagnostics: diags,
          artifacts: listArtifacts(projectId),
        };
      }
      // Fall through seamlessly to direct C/C++ compiler or embedded Clang 22 WASM when host make/gcc is absent
    }

    if (ext === '.c' || ext === '.cpp' || ext === '.cc' || ext === '.cxx' || ext === '.s' || ext === '.S' || mode === 'gcc' || mode === 'g++' || mode === 'make') {
      const isAsm = ext === '.s' || ext === '.S';
      const isCpp = !isAsm && (ext === '.cpp' || ext === '.cc' || ext === '.cxx' || mode === 'g++');
      const candidates = isCpp ? ['g++', 'c++', 'clang++'] : ['gcc', 'cc', 'clang'];
      const compilerPath = resolveFirstBinary(candidates);
      const cExts = new Set(['.c', '.cpp', '.cc', '.cxx', '.h', '.hpp', '.hh', '.hxx', '.s', '.S']);

      if (!compilerPath) {
        if (!isAsm && isClangWasmAvailable()) {
          const wasmPath = path.join(artDir, 'app.wasm');
          const srcHash = computeProjectBuildHash(
            projectDir,
            `clang-wasm-v2:${isCpp ? 'cpp' : 'c'}:${entryRel}:${cFlags.join(' ')}`,
            cExts
          );
          const cachedMeta = action === 'run' ? readBuildMeta(artDir) : null;
          if (cachedMeta && cachedMeta.hash === srcHash && cachedMeta.artifactName === 'app.wasm' && fs.existsSync(wasmPath)) {
            const wProc = spawnWasiArtifactProcess({ wasmPath, projectDir, env: profile.env });
            const wOut: string[] = [];
            const wErr: string[] = [];
            const startRun = Date.now();
            const wRes = await new Promise<{ code: number | null; signal: string | null; timedOut: boolean }>((resolve) => {
              let done = false;
              const timer = setTimeout(() => {
                if (done) return;
                done = true;
                try {
                  if (wProc.pid) process.kill(-wProc.pid, 'SIGKILL');
                } catch {
                  wProc.kill('SIGKILL');
                }
                resolve({ code: null, signal: 'SIGKILL', timedOut: true });
              }, timeoutMs);
              wProc.stdout?.on('data', (c: Buffer) => wOut.push(c.toString('utf8')));
              wProc.stderr?.on('data', (c: Buffer) => wErr.push(c.toString('utf8')));
              if (options.stdin !== undefined) wProc.stdin?.write(options.stdin);
              wProc.stdin?.end();
              wProc.on('close', (code, signal) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                resolve({ code, signal, timedOut: false });
              });
            });
            return {
              execId,
              ok: wRes.code === 0 && !wRes.timedOut,
              action,
              toolchain: cachedMeta.toolchain,
              commandDisplay: `wasi .uade/artifacts/app.wasm (cached build)`,
              exitCode: wRes.code ?? 1,
              signal: wRes.signal,
              timedOut: wRes.timedOut,
              cancelled: false,
              durationMs: Date.now() - startRun,
              stdout: wOut.join('').slice(0, MAX_OUTPUT_BYTES),
              stderr: wErr.join('').slice(0, MAX_OUTPUT_BYTES),
              diagnostics: cachedMeta.diagnostics,
              artifacts: listArtifacts(projectId),
            };
          }

          const wasmRes = await runClangWasm({
            projectDir,
            artDir,
            entryRel,
            isCpp,
            action,
            compilerFlags: cFlags,
            stdin: options.stdin,
            timeoutMs,
          });
          if (wasmRes.ok && fs.existsSync(wasmPath)) {
            writeBuildMeta(artDir, {
              hash: srcHash,
              toolchain: wasmRes.toolchain,
              commandDisplay: wasmRes.commandDisplay,
              artifactName: 'app.wasm',
              diagnostics: wasmRes.diagnostics,
              builtAt: new Date().toISOString(),
            });
          }
          return {
            execId,
            ok: wasmRes.ok,
            action,
            toolchain: wasmRes.toolchain,
            commandDisplay: wasmRes.commandDisplay,
            exitCode: wasmRes.exitCode,
            signal: null,
            timedOut: wasmRes.timedOut,
            cancelled: false,
            durationMs: wasmRes.durationMs,
            stdout: wasmRes.stdout,
            stderr: wasmRes.stderr,
            diagnostics: wasmRes.diagnostics,
            artifacts: listArtifacts(projectId),
          };
        }
        return missingHostBinary(isCpp ? 'C++ Compiler' : 'C Compiler', candidates, `${candidates[0]} ${entryRel}`);
      }
      const compiler = path.basename(compilerPath);
      const outBin = path.join(artDir, 'app');
      const defaultFlags = isCpp ? ['-std=c++17', '-Wall', '-pipe'] : isAsm ? [] : ['-std=c11', '-Wall', '-pipe'];
      const { sources, autoLink: detectedLinks } = gatherSiblingCCppSources(projectDir, entryRel, isCpp, isAsm);
      const autoLink = [...lFlags];
      for (const fl of detectedLinks) {
        if (!autoLink.includes(fl)) autoLink.push(fl);
      }
      const args = [...(cFlags.length ? cFlags : defaultFlags), ...sources, '-o', outBin, ...autoLink];
      const srcHash = computeProjectBuildHash(projectDir, `${compiler}:${args.join(' ')}`, cExts);
      const cachedMeta = action === 'run' ? readBuildMeta(artDir) : null;
      const canSkipBuild = Boolean(
        cachedMeta &&
          cachedMeta.hash === srcHash &&
          cachedMeta.artifactName === 'app' &&
          ensureExecutable(outBin)
      );

      let buildDurationMs = 0;
      let buildStderr = '';
      let diags: DiagnosticItem[] = cachedMeta?.diagnostics || [];

      if (!canSkipBuild) {
        const buildRes = await runProcess(compilerPath, args, {
          cwd: projectDir,
          env: profile.env,
          timeoutMs,
          execId,
        });
        buildDurationMs = buildRes.durationMs;
        buildStderr = buildRes.stderr;
        diags = parseDiagnostics(buildRes.stderr, entryRel, compiler);
        if (buildRes.exitCode !== 0 || action === 'build') {
          if (buildRes.exitCode === 0 && fs.existsSync(outBin)) {
            writeBuildMeta(artDir, {
              hash: srcHash,
              toolchain: isCpp ? 'G++ (C++)' : 'GCC (C)',
              commandDisplay: `${compiler} ${args.join(' ')}`,
              artifactName: 'app',
              diagnostics: diags,
              builtAt: new Date().toISOString(),
            });
          }
          return {
            execId,
            ok: buildRes.exitCode === 0,
            action,
            toolchain: isCpp ? 'G++ (C++)' : 'GCC (C)',
            commandDisplay: `${compiler} ${args.join(' ')}`,
            exitCode: buildRes.exitCode,
            signal: buildRes.signal,
            timedOut: buildRes.timedOut,
            cancelled: buildRes.cancelled,
            durationMs: buildRes.durationMs,
            stdout: buildRes.stdout || (buildRes.exitCode === 0 ? `Built .uade/artifacts/app cleanly.` : ''),
            stderr: buildRes.stderr,
            diagnostics: diags,
            artifacts: listArtifacts(projectId),
          };
        }
        writeBuildMeta(artDir, {
          hash: srcHash,
          toolchain: isCpp ? 'G++ (C++)' : 'GCC (C)',
          commandDisplay: `${compiler} ${args.join(' ')}`,
          artifactName: 'app',
          diagnostics: diags,
          builtAt: new Date().toISOString(),
        });
      }

      const runRes = await runProcess(outBin, [], {
        cwd: projectDir,
        env: profile.env,
        stdin: options.stdin,
        timeoutMs,
        execId,
      });
      return {
        execId,
        ok: runRes.exitCode === 0 && !runRes.timedOut && !runRes.cancelled,
        action,
        toolchain: isCpp ? 'G++ (C++)' : 'GCC (C)',
        commandDisplay: canSkipBuild ? `./.uade/artifacts/app (cached build)` : `${compiler} ${entryRel} -o app && ./app`,
        exitCode: runRes.exitCode,
        signal: runRes.signal,
        timedOut: runRes.timedOut,
        cancelled: runRes.cancelled,
        durationMs: buildDurationMs + runRes.durationMs,
        stdout: runRes.stdout,
        stderr: [buildStderr, runRes.stderr].filter(Boolean).join('\n'),
        diagnostics: diags,
        artifacts: listArtifacts(projectId),
      };
    }

    // TypeScript & JSX/TSX (tsc check + esbuild bundle + node run)
    if (ext === '.ts' || ext === '.tsx' || ext === '.jsx' || mode === 'tsc') {
      const tscBin = resolveFirstBinary([path.resolve(APP_ROOT, 'node_modules', '.bin', 'tsc'), 'tsc']);
      const esbuildBin = resolveFirstBinary([path.resolve(APP_ROOT, 'node_modules', '.bin', 'esbuild'), 'esbuild']);
      const outBundle = path.join(artDir, 'bundle.js');
      const tsBuildInfoPath = path.join(artDir, 'tsc.tsbuildinfo');
      const hasTsconfig = fs.existsSync(path.join(projectDir, 'tsconfig.json'));
      const hostNodeModules = path.resolve(APP_ROOT, 'node_modules');
      const hostTypesDir = path.resolve(hostNodeModules, '@types');

      // Production slim-image fallback: if esbuild isn't installed, run plain .ts directly via Node 22 strip-types
      if (!esbuildBin) {
        if (ext === '.ts' && action === 'run') {
          const r = await runProcess('node', ['--experimental-strip-types', entryRel], {
            cwd: projectDir,
            env: { ...profile.env, NODE_PATH: hostNodeModules },
            stdin: options.stdin,
            timeoutMs,
            execId,
          });
          return {
            execId,
            ok: r.exitCode === 0 && !r.timedOut && !r.cancelled,
            action,
            toolchain: 'Node.js (TypeScript strip-types)',
            commandDisplay: `node --experimental-strip-types ${entryRel}`,
            exitCode: r.exitCode,
            signal: r.signal,
            timedOut: r.timedOut,
            cancelled: r.cancelled,
            durationMs: r.durationMs,
            stdout: r.stdout,
            stderr: r.stderr,
            diagnostics: parseDiagnostics(r.stderr, entryRel, 'node'),
            artifacts: listArtifacts(projectId),
          };
        }
        return missingHostBinary('TypeScript / JSX Bundler', ['esbuild', 'tsc'], `esbuild ${entryRel}`);
      }

      const tsExts = new Set(['.ts', '.tsx', '.jsx', '.js', '.mjs', '.cjs', '.json']);
      const srcHash = computeProjectBuildHash(projectDir, `ts:${entryRel}:${hasTsconfig}`, tsExts);
      const cachedMeta = action === 'run' ? readBuildMeta(artDir) : null;
      const canSkipBuild = Boolean(cachedMeta && cachedMeta.hash === srcHash && cachedMeta.artifactName === 'bundle.js' && fs.existsSync(outBundle));

      let buildDurationMs = 0;
      let diags: DiagnosticItem[] = cachedMeta?.diagnostics || [];

      if (!canSkipBuild) {
        let typeResDuration = 0;
        if (tscBin && (ext === '.ts' || ext === '.tsx')) {
          const tscArgs = hasTsconfig
            ? ['--noEmit', '--incremental', '--tsBuildInfoFile', tsBuildInfoPath, '--pretty', 'false']
            : [
                '--ignoreConfig',
                '--noEmit',
                '--incremental',
                '--tsBuildInfoFile',
                tsBuildInfoPath,
                '--pretty',
                'false',
                '--target',
                'ES2022',
                '--module',
                'ESNext',
                '--moduleResolution',
                'bundler',
                '--jsx',
                'react-jsx',
                '--skipLibCheck',
                '--typeRoots',
                hostTypesDir,
                '--types',
                'node,react,react-dom',
                entryRel,
              ];
          const typeRes = await runProcess(tscBin, tscArgs, {
            cwd: projectDir,
            env: { ...profile.env, NODE_PATH: hostNodeModules },
            timeoutMs,
            execId,
          });
          typeResDuration = typeRes.durationMs;
          diags = parseDiagnostics(`${typeRes.stdout}\n${typeRes.stderr}`, entryRel, 'tsc');
          if (typeRes.exitCode !== 0) {
            return {
              execId,
              ok: false,
              action,
              toolchain: ext === '.tsx' ? 'TypeScript React (tsc + esbuild)' : 'TypeScript (tsc + esbuild)',
              commandDisplay: `tsc --noEmit ${entryRel}`,
              exitCode: typeRes.exitCode,
              signal: typeRes.signal,
              timedOut: typeRes.timedOut,
              cancelled: typeRes.cancelled,
              durationMs: typeRes.durationMs,
              stdout: '',
              stderr: [typeRes.stdout, typeRes.stderr].filter(Boolean).join('\n'),
              diagnostics: diags,
              artifacts: listArtifacts(projectId),
            };
          }
        }

        const bundleRes = await runProcess(
          esbuildBin,
          [entryRel, '--bundle', '--platform=node', '--format=esm', '--jsx=automatic', `--outfile=${outBundle}`],
          { cwd: projectDir, env: { ...profile.env, NODE_PATH: hostNodeModules }, timeoutMs, execId }
        );
        buildDurationMs = typeResDuration + bundleRes.durationMs;
        if (bundleRes.exitCode !== 0 || action === 'build') {
          if (bundleRes.exitCode === 0 && fs.existsSync(outBundle)) {
            writeBuildMeta(artDir, {
              hash: srcHash,
              toolchain: ext === '.tsx' || ext === '.jsx' ? 'React/TSX (esbuild + Node.js)' : 'TypeScript (tsc + esbuild + Node.js)',
              commandDisplay: `tsc && esbuild ${entryRel} && node bundle.js`,
              artifactName: 'bundle.js',
              diagnostics: diags,
              builtAt: new Date().toISOString(),
            });
          }
          return {
            execId,
            ok: bundleRes.exitCode === 0,
            action,
            toolchain: ext === '.tsx' || ext === '.jsx' ? 'React/TSX (esbuild)' : 'TypeScript (tsc + esbuild)',
            commandDisplay: `tsc --noEmit && esbuild ${entryRel} --outfile=.uade/artifacts/bundle.js`,
            exitCode: bundleRes.exitCode,
            signal: bundleRes.signal,
            timedOut: bundleRes.timedOut,
            cancelled: bundleRes.cancelled,
            durationMs: buildDurationMs,
            stdout: bundleRes.exitCode === 0 ? `Type check passed and bundled .uade/artifacts/bundle.js` : bundleRes.stdout,
            stderr: bundleRes.stderr,
            diagnostics: diags,
            artifacts: listArtifacts(projectId),
          };
        }
        writeBuildMeta(artDir, {
          hash: srcHash,
          toolchain: ext === '.tsx' || ext === '.jsx' ? 'React/TSX (esbuild + Node.js)' : 'TypeScript (tsc + esbuild + Node.js)',
          commandDisplay: `tsc && esbuild ${entryRel} && node bundle.js`,
          artifactName: 'bundle.js',
          diagnostics: diags,
          builtAt: new Date().toISOString(),
        });
      }

      const runRes = await runProcess('node', [outBundle], {
        cwd: projectDir,
        env: { ...profile.env, NODE_PATH: hostNodeModules },
        stdin: options.stdin,
        timeoutMs,
        execId,
      });
      return {
        execId,
        ok: runRes.exitCode === 0 && !runRes.timedOut && !runRes.cancelled,
        action,
        toolchain: ext === '.tsx' || ext === '.jsx' ? 'React/TSX (esbuild + Node.js)' : 'TypeScript (tsc + esbuild + Node.js)',
        commandDisplay: canSkipBuild ? `node .uade/artifacts/bundle.js (cached build)` : `tsc && esbuild ${entryRel} && node bundle.js`,
        exitCode: runRes.exitCode,
        signal: runRes.signal,
        timedOut: runRes.timedOut,
        cancelled: runRes.cancelled,
        durationMs: buildDurationMs + runRes.durationMs,
        stdout: runRes.stdout,
        stderr: runRes.stderr,
        diagnostics: diags,
        artifacts: listArtifacts(projectId),
      };
    }

    // Python 3
    if (ext === '.py' || mode === 'python') {
      const pyBin = resolveFirstBinary(['python3', 'python']);
      if (!pyBin) {
        if (isPyodideAvailable()) {
          const pyWasmRes = await runPyodideWasm({
            projectDir,
            entryRel,
            action,
            stdin: options.stdin,
          });
          return {
            execId,
            ok: pyWasmRes.ok,
            action,
            toolchain: pyWasmRes.toolchain,
            commandDisplay: pyWasmRes.commandDisplay,
            exitCode: pyWasmRes.exitCode,
            signal: null,
            timedOut: false,
            cancelled: false,
            durationMs: pyWasmRes.durationMs,
            stdout: pyWasmRes.stdout,
            stderr: pyWasmRes.stderr,
            diagnostics: pyWasmRes.diagnostics,
            artifacts: listArtifacts(projectId),
          };
        }
        return missingHostBinary('Python 3', ['python3', 'python'], `python3 ${entryRel}`);
      }
      const args = action === 'build' ? ['-m', 'py_compile', entryRel] : [entryRel];
      const r = await runProcess(pyBin, args, {
        cwd: projectDir,
        env: profile.env,
        stdin: options.stdin,
        timeoutMs,
        execId,
      });
      return {
        execId,
        ok: r.exitCode === 0 && !r.timedOut && !r.cancelled,
        action,
        toolchain: 'Python 3',
        commandDisplay: `python3 ${args.join(' ')}`,
        exitCode: r.exitCode,
        signal: r.signal,
        timedOut: r.timedOut,
        cancelled: r.cancelled,
        durationMs: r.durationMs,
        stdout: r.stdout || (action === 'build' && r.exitCode === 0 ? `Syntax check passed for ${entryRel}` : ''),
        stderr: r.stderr,
        diagnostics: parseDiagnostics(r.stderr, entryRel, 'python3'),
        artifacts: listArtifacts(projectId),
      };
    }

    // Node.js
    if (ext === '.js' || ext === '.mjs' || ext === '.cjs' || mode === 'node') {
      const args = action === 'build' ? ['--check', entryRel] : [entryRel];
      const r = await runProcess('node', args, {
        cwd: projectDir,
        env: profile.env,
        stdin: options.stdin,
        timeoutMs,
        execId,
      });
      return {
        execId,
        ok: r.exitCode === 0 && !r.timedOut && !r.cancelled,
        action,
        toolchain: 'Node.js',
        commandDisplay: `node ${args.join(' ')}`,
        exitCode: r.exitCode,
        signal: r.signal,
        timedOut: r.timedOut,
        cancelled: r.cancelled,
        durationMs: r.durationMs,
        stdout: r.stdout || (action === 'build' && r.exitCode === 0 ? `Syntax check passed for ${entryRel}` : ''),
        stderr: r.stderr,
        diagnostics: parseDiagnostics(r.stderr, entryRel, 'node'),
        artifacts: listArtifacts(projectId),
      };
    }

    // Bash / Shell
    if (ext === '.sh' || ext === '.bash' || mode === 'bash') {
      const shBin = resolveFirstBinary(['bash', 'sh']);
      if (!shBin) {
        return missingHostBinary('Shell (Bash)', ['bash', 'sh'], `bash ${entryRel}`);
      }
      const args = action === 'build' ? ['-n', entryRel] : [entryRel];
      const r = await runProcess(shBin, args, {
        cwd: projectDir,
        env: profile.env,
        stdin: options.stdin,
        timeoutMs,
        execId,
      });
      return {
        execId,
        ok: r.exitCode === 0 && !r.timedOut && !r.cancelled,
        action,
        toolchain: 'GNU Bash',
        commandDisplay: `bash ${args.join(' ')}`,
        exitCode: r.exitCode,
        signal: r.signal,
        timedOut: r.timedOut,
        cancelled: r.cancelled,
        durationMs: r.durationMs,
        stdout: r.stdout || (action === 'build' && r.exitCode === 0 ? `Shell syntax check passed for ${entryRel}` : ''),
        stderr: r.stderr,
        diagnostics: parseDiagnostics(r.stderr, entryRel, 'bash'),
        artifacts: listArtifacts(projectId),
      };
    }

    // Perl 5
    if (ext === '.pl' || ext === '.pm' || mode === 'perl') {
      const perlBin = resolveFirstBinary(['perl']);
      if (!perlBin) {
        return missingHostBinary('Perl 5', ['perl'], `perl ${entryRel}`);
      }
      const args = action === 'build' ? ['-c', entryRel] : [entryRel];
      const r = await runProcess(perlBin, args, {
        cwd: projectDir,
        env: profile.env,
        stdin: options.stdin,
        timeoutMs,
        execId,
      });
      return {
        execId,
        ok: r.exitCode === 0 && !r.timedOut && !r.cancelled,
        action,
        toolchain: 'Perl 5',
        commandDisplay: `perl ${args.join(' ')}`,
        exitCode: r.exitCode,
        signal: r.signal,
        timedOut: r.timedOut,
        cancelled: r.cancelled,
        durationMs: r.durationMs,
        stdout: r.stdout,
        stderr: r.stderr,
        diagnostics: parseDiagnostics(r.stderr, entryRel, 'perl'),
        artifacts: listArtifacts(projectId),
      };
    }

    return {
      execId,
      ok: false,
      action,
      toolchain: 'Unassigned',
      commandDisplay: entryRel,
      exitCode: 1,
      signal: null,
      timedOut: false,
      cancelled: false,
      durationMs: 0,
      stdout: '',
      stderr: `No runnable compiler or runtime is registered for "${ext || entryRel}".`,
      diagnostics: [],
      artifacts: listArtifacts(projectId),
    };
  }

  app.post('/api/projects/:id/build', execLimiter, async (req, res) => {
    try {
      const { entryFile, timeoutMs, execId } = req.body || {};
      const result = await executeProject(req.params.id, 'build', { entryFile, timeoutMs, execId });
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ error: sanitizeClientError(err) });
    }
  });

  app.post('/api/projects/:id/run', execLimiter, async (req, res) => {
    try {
      const { entryFile, stdin, timeoutMs, execId } = req.body || {};
      const result = await executeProject(req.params.id, 'run', { entryFile, stdin, timeoutMs, execId });
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ error: sanitizeClientError(err) });
    }
  });

  app.get('/api/projects/:id/artifacts', (req, res) => {
    try {
      res.json(listArtifacts(req.params.id));
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get('/api/projects/:id/artifacts/:name', (req, res) => {
    try {
      const projectDir = resolveProjectDir(req.params.id);
      const artDir = path.join(projectDir, '.uade', 'artifacts');
      const safeName = path.basename(String(req.params.name || ''));
      if (!safeName || safeName === 'build.meta.json' || safeName === 'tsc.tsbuildinfo') {
        return res.status(404).json({ error: 'Artifact not found.' });
      }
      const target = assertInsideBase(artDir, safeName);
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        return res.status(404).json({ error: 'Artifact not found.' });
      }
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
      res.sendFile(target);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // Live Streaming Interactive Execution Sessions (/api/runs/*)
  interface LiveRunSession {
    id: string;
    ownerUid: string;
    projectId: string;
    proc: ChildProcess | null;
    tmpDir: string | null;
    clients: Set<Response>;
    events: { id: number; ev: RunEvent }[];
    nextSeq: number;
    alive: boolean;
    cancelled: boolean;
    timedOut: boolean;
    settled: boolean;
    startTime: number;
    idleTimeoutMs: number;
    idleTimer: NodeJS.Timeout | null;
    compileExecId: string;
    stdinBuffer: string[];
    stdinClosed: boolean;
    outputBytes: number;
    truncatedNoticeSent: boolean;
  }

  const runSessions = new Map<string, LiveRunSession>();

  function emitRunEvent(session: LiveRunSession, ev: RunEvent): void {
    const seq = session.nextSeq++;
    session.events.push({ id: seq, ev });
    if (session.events.length > 2000) {
      session.events.shift();
    }
    const payload = `id: ${seq}\ndata: ${JSON.stringify(ev)}\n\n`;
    for (const res of session.clients) {
      res.write(payload);
    }
  }

  function resetRunIdleTimer(session: LiveRunSession): void {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    if (!session.alive || session.settled) return;
    session.idleTimer = setTimeout(() => {
      if (!session.alive || session.settled) return;
      session.timedOut = true;
      emitRunEvent(session, { type: 'stderr', text: `\n[Execution timed out after ${Math.round(session.idleTimeoutMs / 1000)}s of inactivity]\n` });
      if (session.proc) {
        try {
          if (session.proc.pid) process.kill(-session.proc.pid, 'SIGTERM');
        } catch {
          session.proc.kill('SIGTERM');
        }
        setTimeout(() => {
          try {
            if (session.proc?.pid) process.kill(-session.proc.pid, 'SIGKILL');
          } catch {
            session.proc?.kill('SIGKILL');
          }
        }, 400);
      } else {
        cancelExecution(session.compileExecId);
        finishRunSession(session, null, 'SIGKILL');
      }
    }, session.idleTimeoutMs);
  }

  function finishRunSession(session: LiveRunSession, exitCode: number | null, signal: string | null): void {
    if (session.settled) return;
    session.settled = true;
    session.alive = false;
    releaseUserSlot(session.ownerUid, 'run');
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    if (session.tmpDir) {
      cleanupTempDir(session.tmpDir);
      session.tmpDir = null;
    }
    let artifacts: ArtifactInfo[] = [];
    try {
      artifacts = listArtifacts(session.projectId);
    } catch {
      artifacts = [];
    }
    emitRunEvent(session, {
      type: 'exited',
      exitCode,
      signal,
      timedOut: session.timedOut,
      cancelled: session.cancelled,
      durationMs: Date.now() - session.startTime,
      artifacts,
    });
    setTimeout(() => runSessions.delete(session.id), 60_000);
  }

  function attachChildProcessToSession(session: LiveRunSession, proc: ChildProcess, tmpDir: string | null): void {
    if (session.cancelled || session.settled) {
      try {
        if (proc.pid) process.kill(-proc.pid, 'SIGKILL');
      } catch {
        proc.kill('SIGKILL');
      }
      if (tmpDir) cleanupTempDir(tmpDir);
      finishRunSession(session, null, 'SIGTERM');
      return;
    }

    session.proc = proc;
    session.tmpDir = tmpDir;
    resetRunIdleTimer(session);

    const flushText = (kind: 'stdout' | 'stderr', chunk: Buffer) => {
      resetRunIdleTimer(session);
      const raw = chunk.toString('utf8');
      if (session.outputBytes >= MAX_OUTPUT_BYTES) {
        if (!session.truncatedNoticeSent) {
          session.truncatedNoticeSent = true;
          emitRunEvent(session, { type: 'stderr', text: '\n[output truncated at 256 KB limit]\n' });
        }
        return;
      }
      const remaining = MAX_OUTPUT_BYTES - session.outputBytes;
      const text = Buffer.byteLength(raw, 'utf8') > remaining ? raw.slice(0, remaining) : raw;
      session.outputBytes += Buffer.byteLength(text, 'utf8');
      emitRunEvent(session, { type: kind, text });
    };

    proc.stdout?.on('data', (c: Buffer) => flushText('stdout', c));
    proc.stderr?.on('data', (c: Buffer) => flushText('stderr', c));

    if (proc.stdin) {
      for (const buffered of session.stdinBuffer) {
        proc.stdin.write(buffered);
      }
      session.stdinBuffer = [];
      if (session.stdinClosed) {
        proc.stdin.end();
      }
    }

    proc.on('error', (err) => {
      emitRunEvent(session, { type: 'stderr', text: `${err.message}\n` });
      finishRunSession(session, 127, null);
    });

    proc.on('close', (code, signal) => {
      finishRunSession(session, code, signal);
    });
  }

  function spawnStreamingProcess(
    session: LiveRunSession,
    command: string,
    args: string[],
    opts: { cwd: string; env?: Record<string, string>; unbuffered?: boolean }
  ): void {
    const tmpDir = createIsolatedTempDir('live-');
    const env = buildSandboxedEnv(tmpDir, opts.env);
    let finalCmd = command;
    let finalArgs = args;
    if (opts.unbuffered) {
      const stdbufBin = resolveFirstBinary(['stdbuf']);
      if (stdbufBin) {
        finalCmd = stdbufBin;
        finalArgs = ['-o0', '-e0', command, ...args];
      }
    }
    const proc = spawn(finalCmd, finalArgs, {
      cwd: opts.cwd,
      env,
      shell: false,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    attachChildProcessToSession(session, proc, tmpDir);
  }

  async function runInteractiveSessionAsync(
    session: LiveRunSession,
    options: { projectId: string; entryFile?: string; timeoutMs?: number; artifactName?: string }
  ): Promise<void> {
    const projectDir = resolveProjectDir(options.projectId);
    const cfg = readBuildConfig(options.projectId);
    const profile = cfg.profiles.find((p) => p.name === cfg.activeProfile) || cfg.profiles[0];
    const meta = getProjectMeta(options.projectId);
    const compileTimeoutMs = Math.min(Math.max(options.timeoutMs ?? profile.timeoutMs ?? 12000, 1000), 60000);
    const artDir = path.join(projectDir, '.uade', 'artifacts');
    fs.mkdirSync(artDir, { recursive: true });
    const hostNodeModules = path.resolve(APP_ROOT, 'node_modules');

    // Direct artifact execution (from Artifacts tab)
    if (options.artifactName) {
      const safeArt = path.basename(options.artifactName);
      const artAbs = assertInsideBase(artDir, safeArt);
      if (!fs.existsSync(artAbs) || !fs.statSync(artAbs).isFile()) {
        emitRunEvent(session, { type: 'error', error: `Artifact not found: ${safeArt}` });
        finishRunSession(session, 1, null);
        return;
      }
      if (safeArt.endsWith('.wasm')) {
        emitRunEvent(session, {
          type: 'compiled',
          toolchain: 'Clang 22 WASM (WASI)',
          commandDisplay: `wasi .uade/artifacts/${safeArt}`,
          durationMs: 0,
          cached: true,
          diagnostics: [],
        });
        const proc = spawnWasiArtifactProcess({ wasmPath: artAbs, projectDir, env: profile.env });
        attachChildProcessToSession(session, proc, null);
        return;
      }
      if (safeArt.endsWith('.js') || safeArt.endsWith('.mjs')) {
        emitRunEvent(session, {
          type: 'compiled',
          toolchain: 'Node.js',
          commandDisplay: `node .uade/artifacts/${safeArt}`,
          durationMs: 0,
          cached: true,
          diagnostics: [],
        });
        spawnStreamingProcess(session, 'node', [artAbs], {
          cwd: projectDir,
          env: { ...profile.env, NODE_PATH: hostNodeModules },
        });
        return;
      }
      if (!ensureExecutable(artAbs)) {
        emitRunEvent(session, { type: 'error', error: `Artifact "${safeArt}" is not executable.` });
        finishRunSession(session, 126, null);
        return;
      }
      emitRunEvent(session, {
        type: 'compiled',
        toolchain: 'Native Binary',
        commandDisplay: `./.uade/artifacts/${safeArt}`,
        durationMs: 0,
        cached: true,
        diagnostics: [],
      });
      spawnStreamingProcess(session, artAbs, [], {
        cwd: projectDir,
        env: profile.env,
        unbuffered: true,
      });
      return;
    }

    const entryRel = resolveEntryFile(options.projectId, projectDir, profile, meta, options.entryFile);
    const entryAbs = resolveProjectFile(options.projectId, entryRel);
    if (!fs.existsSync(entryAbs)) {
      emitRunEvent(session, { type: 'error', error: `Entry file not found: ${entryRel}` });
      finishRunSession(session, 1, null);
      return;
    }

    const ext = path.extname(entryRel).toLowerCase();
    const detected = detectBuildSystem(entryRel, projectDir);
    const isPrimaryEntry = entryRel === (profile.entryFile || meta.entryFile || '').replace(/^\/+/, '');
    const mode = profile.buildSystem === 'auto' || (!isPrimaryEntry && detected !== 'auto') ? detected : profile.buildSystem;
    const cFlags = splitFlags(profile.compilerFlags);
    const lFlags = splitFlags(profile.linkerFlags);

    // Unsupported languages (honest error)
    const unsupportedMap: Record<string, { bin: string; label: string }> = {
      '.rs': { bin: 'rustc', label: 'Rust (rustc)' },
      '.go': { bin: 'go', label: 'Go' },
      '.java': { bin: 'javac', label: 'Java (javac)' },
      '.kt': { bin: 'kotlinc', label: 'Kotlin (kotlinc)' },
      '.kts': { bin: 'kotlinc', label: 'Kotlin Script' },
      '.cs': { bin: 'dotnet', label: '.NET (C#)' },
      '.swift': { bin: 'swift', label: 'Swift' },
      '.dart': { bin: 'dart', label: 'Dart' },
      '.rb': { bin: 'ruby', label: 'Ruby' },
      '.php': { bin: 'php', label: 'PHP' },
      '.lua': { bin: 'lua', label: 'Lua' },
      '.zig': { bin: 'zig', label: 'Zig' },
      '.f90': { bin: 'gfortran', label: 'Fortran' },
      '.hs': { bin: 'ghc', label: 'Haskell' },
      '.ex': { bin: 'elixir', label: 'Elixir' },
      '.erl': { bin: 'erlc', label: 'Erlang' },
      '.scala': { bin: 'scalac', label: 'Scala' },
      '.r': { bin: 'Rscript', label: 'R' },
      '.jl': { bin: 'julia', label: 'Julia' },
      '.m': { bin: 'octave', label: 'Octave' },
    };
    if (unsupportedMap[ext]) {
      const info = unsupportedMap[ext];
      const probe = await probeBinary(info.bin);
      if (!probe) {
        emitRunEvent(session, {
          type: 'compile_error',
          toolchain: info.label,
          commandDisplay: `${info.bin} ${entryRel}`,
          stderr: `${info.label} compiler/runtime ("${info.bin}") is not installed on this host.\nUADE never simulates compilation.`,
          diagnostics: [{ file: entryRel, line: 1, column: 1, severity: 'error', message: `${info.label} is not installed.`, source: info.bin }],
        });
        finishRunSession(session, 127, null);
        return;
      }
    }

    // Web preview (HTML/CSS/browser JS)
    const htmlEntry = findProjectHtmlEntry(projectDir);
    const hasIndexHtml = Boolean(htmlEntry);
    const entryContent =
      ext === '.js' || ext === '.mjs' || ext === '.cjs' || ext === '.ts' || ext === '.tsx' || ext === '.jsx'
        ? (() => {
            try {
              return fs.readFileSync(entryAbs, 'utf8');
            } catch {
              return '';
            }
          })()
        : '';
    const usesBrowserDom =
      (ext === '.js' || ext === '.mjs' || ext === '.cjs') &&
      isBrowserAppSource(ext, entryContent, hasIndexHtml);

    if (ext === '.html' || ext === '.htm' || ext === '.css' || usesBrowserDom) {
      const previewTarget = ext === '.html' || ext === '.htm' ? entryRel : htmlEntry || entryRel;
      emitRunEvent(session, {
        type: 'compiled',
        toolchain: 'Web Preview Engine',
        commandDisplay: `serve /api/preview/${options.projectId}/${previewTarget}`,
        durationMs: 1,
        diagnostics: [],
      });
      emitRunEvent(session, { type: 'preview_ready', previewFile: previewTarget });
      emitRunEvent(session, {
        type: 'stdout',
        text: `Static web project ready at /api/preview/${options.projectId}/${previewTarget}\n`,
      });
      finishRunSession(session, 0, null);
      return;
    }

    // SQLite (.sql)
    if (ext === '.sql' || mode === 'sqlite') {
      const res = await executeProject(options.projectId, 'run', {
        entryFile: entryRel,
        timeoutMs: compileTimeoutMs,
        execId: session.compileExecId,
      });
      emitRunEvent(session, {
        type: 'compiled',
        toolchain: res.toolchain,
        commandDisplay: res.commandDisplay,
        durationMs: res.durationMs,
        diagnostics: res.diagnostics,
      });
      if (res.sqlResult) {
        emitRunEvent(session, { type: 'sql_result', sqlResult: res.sqlResult });
      }
      if (res.stdout) emitRunEvent(session, { type: 'stdout', text: res.stdout });
      if (res.stderr) emitRunEvent(session, { type: 'stderr', text: res.stderr });
      finishRunSession(session, res.exitCode, res.signal);
      return;
    }

    // Make + Native C/C++
    const cExts = new Set(['.c', '.cpp', '.cc', '.cxx', '.h', '.hpp', '.hh', '.hxx', '.s', '.S']);
    if (mode === 'make' && fs.existsSync(path.join(projectDir, 'Makefile'))) {
      const makeBin = resolveFirstBinary(['make']);
      const nativeCC = resolveFirstBinary(['gcc', 'g++', 'cc', 'clang', 'clang++']);
      if (makeBin && nativeCC) {
        const targetBin = path.join(artDir, 'app');
        const makeArgs = cFlags.length > 0 ? [`CFLAGS=${cFlags.join(' ')}`] : [];
        const srcHash = computeProjectBuildHash(projectDir, `make:${entryRel}:${makeArgs.join(' ')}`, cExts);
        const cachedMeta = readBuildMeta(artDir);
        const canSkip = Boolean(
          cachedMeta &&
            cachedMeta.hash === srcHash &&
            cachedMeta.artifactName === 'app' &&
            ensureExecutable(targetBin)
        );

        if (canSkip) {
          emitRunEvent(session, {
            type: 'compiled',
            toolchain: 'GNU Make + GCC',
            commandDisplay: `./.uade/artifacts/app (cached build)`,
            durationMs: 1,
            cached: true,
            diagnostics: cachedMeta?.diagnostics || [],
          });
        } else {
          emitRunEvent(session, { type: 'status', message: `Building ${entryRel} with GNU Make...` });
          const buildRes = await runProcess(makeBin, makeArgs, {
            cwd: projectDir,
            env: profile.env,
            timeoutMs: compileTimeoutMs,
            execId: session.compileExecId,
          });
          const diags = parseDiagnostics(buildRes.stderr, entryRel, 'gcc');
          if (buildRes.exitCode !== 0 || buildRes.cancelled) {
            session.cancelled = session.cancelled || buildRes.cancelled;
            emitRunEvent(session, {
              type: 'compile_error',
              toolchain: 'GNU Make + GCC',
              commandDisplay: `make ${makeArgs.join(' ')}`.trim(),
              stderr: buildRes.stderr || buildRes.stdout,
              diagnostics: diags,
              durationMs: buildRes.durationMs,
            });
            finishRunSession(session, buildRes.exitCode, buildRes.signal);
            return;
          }
          if (!fs.existsSync(targetBin)) {
            emitRunEvent(session, {
              type: 'compiled',
              toolchain: 'GNU Make + GCC',
              commandDisplay: 'make',
              durationMs: buildRes.durationMs,
              diagnostics: diags,
            });
            emitRunEvent(session, { type: 'stdout', text: `${buildRes.stdout}\n(No .uade/artifacts/app binary found.)` });
            finishRunSession(session, 0, null);
            return;
          }
          writeBuildMeta(artDir, {
            hash: srcHash,
            toolchain: 'GNU Make + GCC',
            commandDisplay: `make && ./.uade/artifacts/app`,
            artifactName: 'app',
            diagnostics: diags,
            builtAt: new Date().toISOString(),
          });
          emitRunEvent(session, {
            type: 'compiled',
            toolchain: 'GNU Make + GCC',
            commandDisplay: `make && ./.uade/artifacts/app`,
            durationMs: buildRes.durationMs,
            cached: false,
            diagnostics: diags,
            stderr: buildRes.stderr || undefined,
          });
        }
        spawnStreamingProcess(session, targetBin, [], { cwd: projectDir, env: profile.env, unbuffered: true });
        return;
      }
    }

    // Direct C / C++ / Assembly (Native or Clang 22 WASM)
    if (ext === '.c' || ext === '.cpp' || ext === '.cc' || ext === '.cxx' || ext === '.s' || ext === '.S' || mode === 'gcc' || mode === 'g++' || mode === 'make') {
      const isAsm = ext === '.s' || ext === '.S';
      const isCpp = !isAsm && (ext === '.cpp' || ext === '.cc' || ext === '.cxx' || mode === 'g++');
      const candidates = isCpp ? ['g++', 'c++', 'clang++'] : ['gcc', 'cc', 'clang'];
      const compilerPath = resolveFirstBinary(candidates);

      if (!compilerPath) {
        if (!isAsm && isClangWasmAvailable()) {
          const wasmPath = path.join(artDir, 'app.wasm');
          const srcHash = computeProjectBuildHash(
            projectDir,
            `clang-wasm-v2:${isCpp ? 'cpp' : 'c'}:${entryRel}:${cFlags.join(' ')}`,
            cExts
          );
          const cachedMeta = readBuildMeta(artDir);
          const canSkip = Boolean(cachedMeta && cachedMeta.hash === srcHash && cachedMeta.artifactName === 'app.wasm' && fs.existsSync(wasmPath));

          if (canSkip) {
            emitRunEvent(session, {
              type: 'compiled',
              toolchain: cachedMeta?.toolchain || 'Clang 22 WASM',
              commandDisplay: `wasi .uade/artifacts/app.wasm (cached build)`,
              durationMs: 1,
              cached: true,
              diagnostics: cachedMeta?.diagnostics || [],
            });
          } else {
            emitRunEvent(session, { type: 'status', message: `Compiling ${entryRel} with Clang 22 WASM...` });
            const wasmBuild = await compileClangWasm({
              projectDir,
              artDir,
              entryRel,
              isCpp,
              compilerFlags: cFlags,
            });
            if (!wasmBuild.ok || !wasmBuild.wasmPath) {
              emitRunEvent(session, {
                type: 'compile_error',
                toolchain: wasmBuild.toolchain,
                commandDisplay: wasmBuild.commandDisplay,
                stderr: wasmBuild.stderr,
                diagnostics: wasmBuild.diagnostics,
                durationMs: wasmBuild.durationMs,
              });
              finishRunSession(session, wasmBuild.exitCode, null);
              return;
            }
            writeBuildMeta(artDir, {
              hash: srcHash,
              toolchain: wasmBuild.toolchain,
              commandDisplay: wasmBuild.commandDisplay,
              artifactName: 'app.wasm',
              diagnostics: wasmBuild.diagnostics,
              builtAt: new Date().toISOString(),
            });
            emitRunEvent(session, {
              type: 'compiled',
              toolchain: wasmBuild.toolchain,
              commandDisplay: `${wasmBuild.commandDisplay} && wasi app.wasm`,
              durationMs: wasmBuild.durationMs,
              cached: false,
              diagnostics: wasmBuild.diagnostics,
              stderr: wasmBuild.stderr || undefined,
            });
          }
          const proc = spawnWasiArtifactProcess({ wasmPath, projectDir, env: profile.env });
          attachChildProcessToSession(session, proc, null);
          return;
        }
        emitRunEvent(session, {
          type: 'compile_error',
          toolchain: isCpp ? 'C++ Compiler' : 'C Compiler',
          commandDisplay: `${candidates[0]} ${entryRel}`,
          stderr: `${isCpp ? 'C++' : 'C'} compiler is not installed on this host.`,
          diagnostics: [{ file: entryRel, line: 1, column: 1, severity: 'error', message: 'Compiler not found.', source: candidates[0] }],
        });
        finishRunSession(session, 127, null);
        return;
      }

      const compiler = path.basename(compilerPath);
      const outBin = path.join(artDir, 'app');
      const defaultFlags = isCpp ? ['-std=c++17', '-Wall', '-pipe'] : isAsm ? [] : ['-std=c11', '-Wall', '-pipe'];
      const { sources, autoLink: detectedLinks } = gatherSiblingCCppSources(projectDir, entryRel, isCpp, isAsm);
      const autoLink = [...lFlags];
      for (const fl of detectedLinks) {
        if (!autoLink.includes(fl)) autoLink.push(fl);
      }
      const args = [...(cFlags.length ? cFlags : defaultFlags), ...sources, '-o', outBin, ...autoLink];
      const srcHash = computeProjectBuildHash(projectDir, `${compiler}:${args.join(' ')}`, cExts);
      const cachedMeta = readBuildMeta(artDir);
      const canSkip = Boolean(
        cachedMeta &&
          cachedMeta.hash === srcHash &&
          cachedMeta.artifactName === 'app' &&
          ensureExecutable(outBin)
      );

      if (canSkip) {
        emitRunEvent(session, {
          type: 'compiled',
          toolchain: isCpp ? 'G++ (C++)' : 'GCC (C)',
          commandDisplay: `./.uade/artifacts/app (cached build)`,
          durationMs: 1,
          cached: true,
          diagnostics: cachedMeta?.diagnostics || [],
        });
      } else {
        emitRunEvent(session, { type: 'status', message: `Compiling ${entryRel} with ${compiler}...` });
        const buildRes = await runProcess(compilerPath, args, {
          cwd: projectDir,
          env: profile.env,
          timeoutMs: compileTimeoutMs,
          execId: session.compileExecId,
        });
        const diags = parseDiagnostics(buildRes.stderr, entryRel, compiler);
        if (buildRes.exitCode !== 0 || buildRes.cancelled) {
          session.cancelled = session.cancelled || buildRes.cancelled;
          emitRunEvent(session, {
            type: 'compile_error',
            toolchain: isCpp ? 'G++ (C++)' : 'GCC (C)',
            commandDisplay: `${compiler} ${args.join(' ')}`,
            stderr: buildRes.stderr || buildRes.stdout,
            diagnostics: diags,
            durationMs: buildRes.durationMs,
          });
          finishRunSession(session, buildRes.exitCode, buildRes.signal);
          return;
        }
        writeBuildMeta(artDir, {
          hash: srcHash,
          toolchain: isCpp ? 'G++ (C++)' : 'GCC (C)',
          commandDisplay: `${compiler} ${entryRel} -o app && ./app`,
          artifactName: 'app',
          diagnostics: diags,
          builtAt: new Date().toISOString(),
        });
        emitRunEvent(session, {
          type: 'compiled',
          toolchain: isCpp ? 'G++ (C++)' : 'GCC (C)',
          commandDisplay: `${compiler} ${entryRel} -o app && ./app`,
          durationMs: buildRes.durationMs,
          cached: false,
          diagnostics: diags,
          stderr: buildRes.stderr || undefined,
        });
      }
      spawnStreamingProcess(session, outBin, [], { cwd: projectDir, env: profile.env, unbuffered: true });
      return;
    }

    // TypeScript & JSX/TSX
    if (ext === '.ts' || ext === '.tsx' || ext === '.jsx' || mode === 'tsc') {
      const tscBin = resolveFirstBinary([path.resolve(APP_ROOT, 'node_modules', '.bin', 'tsc'), 'tsc']);
      const esbuildBin = resolveFirstBinary([path.resolve(APP_ROOT, 'node_modules', '.bin', 'esbuild'), 'esbuild']);
      const outBundle = path.join(artDir, 'bundle.js');
      const tsBuildInfoPath = path.join(artDir, 'tsc.tsbuildinfo');
      const hasTsconfig = fs.existsSync(path.join(projectDir, 'tsconfig.json'));
      const hostTypesDir = path.resolve(hostNodeModules, '@types');

      if (!esbuildBin) {
        if (ext === '.ts') {
          emitRunEvent(session, {
            type: 'compiled',
            toolchain: 'Node.js (TypeScript strip-types)',
            commandDisplay: `node --experimental-strip-types ${entryRel}`,
            durationMs: 0,
            diagnostics: [],
          });
          spawnStreamingProcess(session, 'node', ['--experimental-strip-types', entryRel], {
            cwd: projectDir,
            env: { ...profile.env, NODE_PATH: hostNodeModules },
          });
          return;
        }
        emitRunEvent(session, {
          type: 'compile_error',
          toolchain: 'TypeScript / JSX Bundler',
          commandDisplay: `esbuild ${entryRel}`,
          stderr: 'esbuild is not installed on this host.',
          diagnostics: [],
        });
        finishRunSession(session, 127, null);
        return;
      }

      // Browser React/TSX/DOM bundle -> live sandboxed Preview
      const isBrowserBundle = isBrowserAppSource(ext, entryContent, hasIndexHtml);
      if (isBrowserBundle) {
        const browserBundle = path.join(artDir, 'app.bundle.js');
        const previewHtmlPath = path.join(artDir, 'preview.html');
        emitRunEvent(session, { type: 'status', message: `Bundling browser app ${entryRel}...` });
        const bRes = await runProcess(
          esbuildBin,
          [entryRel, '--bundle', '--platform=browser', '--format=esm', '--jsx=automatic', `--outfile=${browserBundle}`],
          { cwd: projectDir, env: { ...profile.env, NODE_PATH: hostNodeModules }, timeoutMs: compileTimeoutMs, execId: session.compileExecId }
        );
        if (bRes.exitCode !== 0 || bRes.cancelled) {
          session.cancelled = session.cancelled || bRes.cancelled;
          emitRunEvent(session, {
            type: 'compile_error',
            toolchain: 'Browser Bundler (esbuild)',
            commandDisplay: `esbuild ${entryRel} --platform=browser`,
            stderr: bRes.stderr || bRes.stdout,
            diagnostics: parseDiagnostics(bRes.stderr, entryRel, 'esbuild'),
            durationMs: bRes.durationMs,
          });
          finishRunSession(session, bRes.exitCode, bRes.signal);
          return;
        }
        const safeTitle = path.basename(entryRel).replace(/[<>&"']/g, '');
        let htmlDoc = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeTitle}</title></head><body style="margin:0;font-family:system-ui,sans-serif"><div id="root"></div><script type="module" src="./app.bundle.js"></script></body></html>`;
        if (htmlEntry) {
          try {
            const rawHtml = fs.readFileSync(path.join(projectDir, htmlEntry), 'utf8');
            const cleaned = rawHtml.replace(/<script[^>]*type=["']module["'][^>]*src=["'][^"']*\.(tsx?|jsx?|mjs)["'][^>]*><\/script>/gi, '');
            const tag = `<script type="module" src="/api/preview/${encodeURIComponent(options.projectId)}/.uade/artifacts/app.bundle.js?v=${Date.now()}"></script>`;
            htmlDoc = cleaned.includes('</body>') ? cleaned.replace('</body>', `${tag}</body>`) : `${cleaned}${tag}`;
          } catch {
            // fallback wrapper above
          }
        }
        fs.writeFileSync(previewHtmlPath, htmlDoc, 'utf8');
        emitRunEvent(session, {
          type: 'compiled',
          toolchain: 'Browser Bundler (esbuild)',
          commandDisplay: `esbuild ${entryRel} --bundle --platform=browser`,
          durationMs: bRes.durationMs,
          diagnostics: [],
        });
        emitRunEvent(session, { type: 'preview_ready', previewFile: '.uade/artifacts/preview.html' });
        emitRunEvent(session, {
          type: 'stdout',
          text: `Browser app bundled cleanly in ${bRes.durationMs} ms. Live preview opened.\n`,
        });
        finishRunSession(session, 0, null);
        return;
      }

      const tsExts = new Set(['.ts', '.tsx', '.jsx', '.js', '.mjs', '.cjs', '.json']);
      const srcHash = computeProjectBuildHash(projectDir, `ts:${entryRel}:${hasTsconfig}`, tsExts);
      const cachedMeta = readBuildMeta(artDir);
      const canSkip = Boolean(cachedMeta && cachedMeta.hash === srcHash && cachedMeta.artifactName === 'bundle.js' && fs.existsSync(outBundle));

      if (canSkip) {
        emitRunEvent(session, {
          type: 'compiled',
          toolchain: cachedMeta?.toolchain || 'TypeScript (tsc + esbuild + Node.js)',
          commandDisplay: `node .uade/artifacts/bundle.js (cached build)`,
          durationMs: 1,
          cached: true,
          diagnostics: cachedMeta?.diagnostics || [],
        });
      } else {
        emitRunEvent(session, { type: 'status', message: `Type-checking and bundling ${entryRel}...` });
        let typeDuration = 0;
        let diags: DiagnosticItem[] = [];
        if (tscBin && (ext === '.ts' || ext === '.tsx')) {
          const tscArgs = hasTsconfig
            ? ['--noEmit', '--incremental', '--tsBuildInfoFile', tsBuildInfoPath, '--pretty', 'false']
            : [
                '--ignoreConfig',
                '--noEmit',
                '--incremental',
                '--tsBuildInfoFile',
                tsBuildInfoPath,
                '--pretty',
                'false',
                '--target',
                'ES2022',
                '--module',
                'ESNext',
                '--moduleResolution',
                'bundler',
                '--jsx',
                'react-jsx',
                '--skipLibCheck',
                '--typeRoots',
                hostTypesDir,
                '--types',
                'node,react,react-dom',
                entryRel,
              ];
          const typeRes = await runProcess(tscBin, tscArgs, {
            cwd: projectDir,
            env: { ...profile.env, NODE_PATH: hostNodeModules },
            timeoutMs: compileTimeoutMs,
            execId: session.compileExecId,
          });
          typeDuration = typeRes.durationMs;
          diags = parseDiagnostics(`${typeRes.stdout}\n${typeRes.stderr}`, entryRel, 'tsc');
          if (typeRes.exitCode !== 0 || typeRes.cancelled) {
            session.cancelled = session.cancelled || typeRes.cancelled;
            emitRunEvent(session, {
              type: 'compile_error',
              toolchain: ext === '.tsx' ? 'TypeScript React (tsc + esbuild)' : 'TypeScript (tsc + esbuild)',
              commandDisplay: `tsc --noEmit ${entryRel}`,
              stderr: [typeRes.stdout, typeRes.stderr].filter(Boolean).join('\n'),
              diagnostics: diags,
              durationMs: typeDuration,
            });
            finishRunSession(session, typeRes.exitCode, typeRes.signal);
            return;
          }
        }
        const bundleRes = await runProcess(
          esbuildBin,
          [entryRel, '--bundle', '--platform=node', '--format=esm', '--jsx=automatic', `--outfile=${outBundle}`],
          { cwd: projectDir, env: { ...profile.env, NODE_PATH: hostNodeModules }, timeoutMs: compileTimeoutMs, execId: session.compileExecId }
        );
        if (bundleRes.exitCode !== 0 || bundleRes.cancelled) {
          session.cancelled = session.cancelled || bundleRes.cancelled;
          emitRunEvent(session, {
            type: 'compile_error',
            toolchain: ext === '.tsx' ? 'React/TSX (esbuild)' : 'TypeScript (tsc + esbuild)',
            commandDisplay: `esbuild ${entryRel}`,
            stderr: bundleRes.stderr || bundleRes.stdout,
            diagnostics: diags,
            durationMs: typeDuration + bundleRes.durationMs,
          });
          finishRunSession(session, bundleRes.exitCode, bundleRes.signal);
          return;
        }
        const toolchainLabel = ext === '.tsx' || ext === '.jsx' ? 'React/TSX (esbuild + Node.js)' : 'TypeScript (tsc + esbuild + Node.js)';
        writeBuildMeta(artDir, {
          hash: srcHash,
          toolchain: toolchainLabel,
          commandDisplay: `tsc && esbuild ${entryRel} && node bundle.js`,
          artifactName: 'bundle.js',
          diagnostics: diags,
          builtAt: new Date().toISOString(),
        });
        emitRunEvent(session, {
          type: 'compiled',
          toolchain: toolchainLabel,
          commandDisplay: `tsc && esbuild ${entryRel} && node bundle.js`,
          durationMs: typeDuration + bundleRes.durationMs,
          cached: false,
          diagnostics: diags,
        });
      }

      spawnStreamingProcess(session, 'node', [outBundle], {
        cwd: projectDir,
        env: { ...profile.env, NODE_PATH: hostNodeModules },
      });
      return;
    }

    // Python 3 (native unbuffered OR interactive Pyodide)
    if (ext === '.py' || mode === 'python') {
      const pyBin = resolveFirstBinary(['python3', 'python']);
      if (!pyBin) {
        if (isPyodideAvailable()) {
          emitRunEvent(session, {
            type: 'compiled',
            toolchain: 'Python 3 (Pyodide WASM)',
            commandDisplay: `python3 -u ${entryRel}`,
            durationMs: 0,
            diagnostics: [],
          });
          const proc = spawnPyodideInteractiveProcess({ projectDir, entryRel, env: profile.env });
          attachChildProcessToSession(session, proc, null);
          return;
        }
        emitRunEvent(session, {
          type: 'compile_error',
          toolchain: 'Python 3',
          commandDisplay: `python3 ${entryRel}`,
          stderr: 'Python 3 is not installed on this host.',
          diagnostics: [],
        });
        finishRunSession(session, 127, null);
        return;
      }
      emitRunEvent(session, {
        type: 'compiled',
        toolchain: 'Python 3',
        commandDisplay: `python3 -u ${entryRel}`,
        durationMs: 0,
        diagnostics: [],
      });
      spawnStreamingProcess(session, pyBin, ['-u', entryRel], {
        cwd: projectDir,
        env: { ...profile.env, PYTHONUNBUFFERED: '1' },
      });
      return;
    }

    // Node.js
    if (ext === '.js' || ext === '.mjs' || ext === '.cjs' || mode === 'node') {
      emitRunEvent(session, {
        type: 'compiled',
        toolchain: 'Node.js',
        commandDisplay: `node ${entryRel}`,
        durationMs: 0,
        diagnostics: [],
      });
      spawnStreamingProcess(session, 'node', [entryRel], { cwd: projectDir, env: profile.env });
      return;
    }

    // Bash / Shell
    if (ext === '.sh' || ext === '.bash' || mode === 'bash') {
      const shBin = resolveFirstBinary(['bash', 'sh']);
      if (!shBin) {
        emitRunEvent(session, { type: 'compile_error', toolchain: 'Shell (Bash)', commandDisplay: `bash ${entryRel}`, stderr: 'bash/sh not installed.', diagnostics: [] });
        finishRunSession(session, 127, null);
        return;
      }
      emitRunEvent(session, {
        type: 'compiled',
        toolchain: 'GNU Bash',
        commandDisplay: `bash ${entryRel}`,
        durationMs: 0,
        diagnostics: [],
      });
      spawnStreamingProcess(session, shBin, [entryRel], { cwd: projectDir, env: profile.env });
      return;
    }

    // Perl 5
    if (ext === '.pl' || ext === '.pm' || mode === 'perl') {
      const perlBin = resolveFirstBinary(['perl']);
      if (!perlBin) {
        emitRunEvent(session, { type: 'compile_error', toolchain: 'Perl 5', commandDisplay: `perl ${entryRel}`, stderr: 'Perl 5 is not installed.', diagnostics: [] });
        finishRunSession(session, 127, null);
        return;
      }
      emitRunEvent(session, {
        type: 'compiled',
        toolchain: 'Perl 5',
        commandDisplay: `perl ${entryRel}`,
        durationMs: 0,
        diagnostics: [],
      });
      spawnStreamingProcess(session, perlBin, [entryRel], { cwd: projectDir, env: profile.env, unbuffered: true });
      return;
    }

    emitRunEvent(session, {
      type: 'error',
      error: `No runnable compiler or runtime is registered for "${ext || entryRel}".`,
    });
    finishRunSession(session, 1, null);
  }

  app.post('/api/runs/start', execLimiter, (req, res) => {
    const uid = req.authUser!.uid;
    let slotAcquired = false;
    try {
      const { projectId, entryFile, initialStdin, timeoutMs, artifactName } = req.body || {};
      if (!projectId || typeof projectId !== 'string') {
        return res.status(400).json({ error: 'projectId is required.' });
      }
      const projectDir = resolveProjectDir(projectId, uid);
      if (!fs.existsSync(projectDir)) {
        return res.status(404).json({ error: 'Project not found.' });
      }
      // Abuse / crypto-miner check on target entry file before spawning
      if (entryFile) {
        const entryAbs = resolveProjectFile(projectId, String(entryFile), uid);
        if (fs.existsSync(entryAbs) && fs.statSync(entryAbs).isFile()) {
          const sample = fs.readFileSync(entryAbs, 'utf8').slice(0, 64 * 1024);
          const abuse = detectAbusiveContent(sample);
          if (abuse) {
            return res.status(403).json({ error: abuse });
          }
        }
      }
      if (!tryAcquireUserSlot(uid, 'run', MAX_CONCURRENT_RUNS_PER_USER)) {
        return res.status(429).json({
          error: `Concurrency limit reached (max ${MAX_CONCURRENT_RUNS_PER_USER} simultaneous runs). Stop an active run and try again.`,
        });
      }
      slotAcquired = true;

      const id = crypto.randomUUID().slice(0, 12);
      const idleTimeoutMs = Math.min(Math.max(Number(timeoutMs) || 30_000, 3_000), 60_000);
      const session: LiveRunSession = {
        id,
        ownerUid: uid,
        projectId,
        proc: null,
        tmpDir: null,
        clients: new Set(),
        events: [],
        nextSeq: 1,
        alive: true,
        cancelled: false,
        timedOut: false,
        settled: false,
        startTime: Date.now(),
        idleTimeoutMs,
        idleTimer: null,
        compileExecId: `compile-${id}`,
        stdinBuffer: typeof initialStdin === 'string' && initialStdin.length > 0 ? [initialStdin] : [],
        stdinClosed: false,
        outputBytes: 0,
        truncatedNoticeSent: false,
      };
      runSessions.set(id, session);
      emitRunEvent(session, { type: 'status', message: 'Queued for sandbox execution…' });
      resetRunIdleTimer(session);

      runWithUserWorkspace(uid, () => {
        runInteractiveSessionAsync(session, {
          projectId,
          entryFile: entryFile ? String(entryFile) : undefined,
          timeoutMs: timeoutMs ? Number(timeoutMs) : undefined,
          artifactName: artifactName ? String(artifactName) : undefined,
        }).catch((err: any) => {
          emitRunEvent(session, { type: 'error', error: sanitizeClientError(err) });
          finishRunSession(session, 1, null);
        });
      });

      res.status(201).json({ id });
    } catch (err: any) {
      if (slotAcquired) releaseUserSlot(uid, 'run');
      res.status(400).json({ error: sanitizeClientError(err) });
    }
  });

  app.get('/api/runs/:runId/stream', async (req, res) => {
    const uid = await resolveStreamOrPreviewUid(req, 'run-stream', req.params.runId);
    if (!uid) return res.status(401).json({ error: 'Valid stream ticket required.' });
    const session = runSessions.get(req.params.runId);
    if (!session) return res.status(404).end();
    if (session.ownerUid !== uid) return res.status(403).end();
    const lastIdRaw = req.headers['last-event-id'] || req.query.lastEventId;
    const lastId = Number(lastIdRaw) || 0;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    for (const item of session.events) {
      if (item.id > lastId) {
        res.write(`id: ${item.id}\ndata: ${JSON.stringify(item.ev)}\n\n`);
      }
    }
    session.clients.add(res);
    req.on('close', () => session.clients.delete(res));
  });

  app.post('/api/runs/:runId/input', (req, res) => {
    const session = runSessions.get(req.params.runId);
    if (!session) return res.status(404).json({ error: 'Run session not found.' });
    if (session.ownerUid !== req.authUser!.uid) return res.status(403).json({ error: 'Forbidden.' });
    if (!session.alive || session.settled) {
      return res.status(409).json({ error: 'Process has already exited.' });
    }
    const { data, eof } = req.body || {};
    resetRunIdleTimer(session);
    if (typeof data === 'string' && data.length > 0) {
      const safeData = data.slice(0, 64 * 1024);
      emitRunEvent(session, { type: 'stdin_echo', text: safeData });
      if (session.proc?.stdin) {
        session.proc.stdin.write(safeData);
      } else {
        session.stdinBuffer.push(safeData);
      }
    }
    if (eof === true) {
      if (session.proc?.stdin) {
        session.proc.stdin.end();
      } else {
        session.stdinClosed = true;
      }
    }
    res.json({ ok: true });
  });

  app.post('/api/runs/:runId/kill', (req, res) => {
    const session = runSessions.get(req.params.runId);
    if (!session) return res.status(404).json({ error: 'Run session not found.' });
    if (session.ownerUid !== req.authUser!.uid) return res.status(403).json({ error: 'Forbidden.' });
    session.cancelled = true;
    cancelExecution(session.compileExecId);
    if (session.proc) {
      try {
        if (session.proc.pid) process.kill(-session.proc.pid, 'SIGTERM');
      } catch {
        session.proc.kill('SIGTERM');
      }
      setTimeout(() => {
        try {
          if (session.proc?.pid) process.kill(-session.proc.pid, 'SIGKILL');
        } catch {
          session.proc?.kill('SIGKILL');
        }
      }, 300);
    } else {
      finishRunSession(session, null, 'SIGTERM');
    }
    res.json({ ok: true });
  });

  // Live sandboxed static preview (requires scoped preview ticket/cookie or Bearer token; forced opaque origin via CSP sandbox)
  app.get('/api/preview/:id/*', async (req, res) => {
    try {
      const projectId = req.params.id;
      const uid = await resolveStreamOrPreviewUid(req, 'preview', projectId);
      if (!uid) {
        return res.status(401).type('text/plain').send('Sign in and reopen preview to view this app.');
      }
      const rawPath = (req.params as Record<string, string>)[0] || 'index.html';
      const normalized = rawPath.replace(/^[/\\]+/, '').replace(/\\/g, '/');
      // Only permit browser preview artifacts inside .uade/, block internal metadata & sqlite DBs
      if (
        normalized.startsWith('.uade/') &&
        normalized !== '.uade/artifacts/preview.html' &&
        normalized !== '.uade/artifacts/app.bundle.js' &&
        normalized !== '.uade/artifacts/app.bundle.css'
      ) {
        return res.status(403).type('text/plain').send('Access to internal project files is blocked.');
      }
      const full = resolveProjectFile(projectId, normalized, uid);
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
        return res.status(404).type('text/plain').send('Preview file not found.');
      }
      const ext = path.extname(full).toLowerCase();
      const mimeMap: Record<string, string> = {
        '.html': 'text/html; charset=utf-8',
        '.htm': 'text/html; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.js': 'application/javascript; charset=utf-8',
        '.mjs': 'application/javascript; charset=utf-8',
        '.json': 'application/json; charset=utf-8',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.webp': 'image/webp',
        '.ico': 'image/x-icon',
        '.woff2': 'font/woff2',
        '.txt': 'text/plain; charset=utf-8',
      };
      res.setHeader('Content-Type', mimeMap[ext] || 'application/octet-stream');
      applyPreviewSecurityHeaders(res);
      res.sendFile(full);
    } catch (err: any) {
      res.status(400).type('text/plain').send(sanitizeClientError(err));
    }
  });

  // Toolchains / Compiler Manager
  app.get('/api/toolchains', async (_req, res) => {
    const data = await probeAllToolchains(false);
    res.json({ ...data, plugins: loadPlugins() });
  });

  app.post('/api/toolchains/probe', async (_req, res) => {
    const data = await probeAllToolchains(true);
    res.json({ ...data, plugins: loadPlugins() });
  });

  app.post('/api/toolchains/test', async (_req, res) => {
    const results = await runCompatibilitySelfTests();
    const data = await probeAllToolchains(false);
    res.json({ results, ...data, plugins: loadPlugins() });
  });

  // Plugins
  app.get('/api/plugins', (_req, res) => {
    res.json(loadPlugins());
  });

  app.post('/api/plugins', (req, res) => {
    try {
      const saved = saveUserPlugin(req.body || {});
      res.status(201).json(saved);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.delete('/api/plugins/:id', (req, res) => {
    const ok = deleteUserPlugin(req.params.id);
    if (!ok) return res.status(404).json({ error: 'User plugin not found (built-in packs cannot be removed).' });
    res.json({ ok: true });
  });

  // Package Manager
  app.get('/api/packages', async (req, res) => {
    const projectId = req.query.projectId ? String(req.query.projectId) : null;
    const npmBin = await probeBinary('npm');
    const pipBin = await probeBinary('pip3');
    const npmVersion = npmBin ? await probeVersion(npmBin, ['--version']) : null;
    const pipVersion = pipBin ? await probeVersion(pipBin, ['--version']) : null;

    const npmDependencies: PackagesOverview['npmDependencies'] = [];
    if (projectId) {
      try {
        const pkgPath = resolveProjectFile(projectId, 'package.json');
        if (fs.existsSync(pkgPath)) {
          const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
          for (const [name, version] of Object.entries(parsed.dependencies || {})) {
            npmDependencies.push({ name, version: String(version), scope: 'dependencies', source: `${projectId}/package.json` });
          }
          for (const [name, version] of Object.entries(parsed.devDependencies || {})) {
            npmDependencies.push({ name, version: String(version), scope: 'devDependencies', source: `${projectId}/package.json` });
          }
        }
      } catch {
        // Ignore invalid package.json
      }
    }

    const pythonModules: PackagesOverview['pythonModules'] = [
      { name: 'bdb / pdb', version: 'stdlib', scope: 'stdlib', source: 'Python 3.11 interactive debugger' },
      { name: 'sqlite3', version: 'stdlib', scope: 'stdlib', source: 'Embedded SQLite 3 database engine' },
      { name: 'json', version: 'stdlib', scope: 'stdlib', source: 'JSON encoder/decoder' },
      { name: 'unittest', version: 'stdlib', scope: 'stdlib', source: 'Unit testing framework' },
      { name: 'hashlib', version: 'stdlib', scope: 'stdlib', source: 'SHA-256 / cryptographic digests' },
      { name: 'asyncio', version: 'stdlib', scope: 'stdlib', source: 'Asynchronous I/O event loop' },
    ];

    const cacheEntries = fs
      .readdirSync(UADE_CACHE_DIR, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.json'));
    const cachedArtifacts = cacheEntries
      .map((e) => {
        try {
          return JSON.parse(fs.readFileSync(path.join(UADE_CACHE_DIR, e.name), 'utf8'));
        } catch {
          return null;
        }
      })
      .filter(Boolean);

    const overview: PackagesOverview = {
      projectId,
      npmAvailable: Boolean(npmBin),
      npmVersion,
      pipAvailable: Boolean(pipBin),
      pipVersion,
      npmDependencies,
      pythonModules,
      cachedArtifacts,
      cacheDir: UADE_CACHE_DIR,
    };
    res.json(overview);
  });

  app.post('/api/packages/cache', (req, res) => {
    try {
      const { name, version, payload } = req.body || {};
      if (!name || typeof name !== 'string' || !version || typeof payload !== 'string') {
        return res.status(400).json({ error: 'name, version, and payload are required.' });
      }
      const safeName = sanitizeId(`${name}-${version}`);
      const sha256 = sha256Buffer(payload);
      const record = {
        name: name.trim(),
        version: String(version).trim(),
        sha256,
        sizeBytes: Buffer.byteLength(payload, 'utf8'),
        verifiedAt: new Date().toISOString(),
      };
      fs.writeFileSync(path.join(UADE_CACHE_DIR, `${safeName}.json`), JSON.stringify(record, null, 2), 'utf8');
      res.status(201).json(record);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.delete('/api/packages/cache/:key', (req, res) => {
    try {
      const safeKey = sanitizeId(req.params.key);
      const target = assertInsideBase(UADE_CACHE_DIR, `${safeKey}.json`);
      if (fs.existsSync(target)) fs.unlinkSync(target);
      res.json({ ok: true });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // Safe npm package install inside a workspace project
  app.post('/api/packages/npm-install', heavyLimiter, async (req, res) => {
    try {
      const { projectId, packageName } = req.body || {};
      if (!projectId || !packageName || !/^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(@[\w.^~-]+)?$/i.test(String(packageName))) {
        return res.status(400).json({ error: 'Valid projectId and npm package name required.' });
      }
      checkUserDiskQuota(req.authUser!.uid, 2 * 1024 * 1024);
      const dir = resolveProjectDir(projectId);
      const r = await runProcess('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', String(packageName)], {
        cwd: dir,
        timeoutMs: 30000,
      });
      res.json({
        ok: r.exitCode === 0,
        stdout: r.stdout,
        stderr: r.stderr,
        exitCode: r.exitCode,
        durationMs: r.durationMs,
      });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // Git integration
  app.get('/api/projects/:id/git/status', async (req, res) => {
    try {
      const dir = resolveProjectDir(req.params.id);
      if (!fs.existsSync(path.join(dir, '.git'))) {
        const empty: GitStatus = { initialized: false, branch: '', branches: [], changes: [], recentCommits: [] };
        return res.json(empty);
      }
      const [statusRes, branchRes, logRes] = await Promise.all([
        runProcess('git', ['status', '--porcelain'], { cwd: dir, timeoutMs: 4000 }),
        runProcess('git', ['branch', '--format=%(refname:short)|%(HEAD)'], { cwd: dir, timeoutMs: 4000 }),
        runProcess('git', ['log', '-n', '15', '--format=%H|%h|%an|%ai|%s'], { cwd: dir, timeoutMs: 4000 }),
      ]);
      const changes: GitFileChange[] = [];
      for (const line of statusRes.stdout.split('\n')) {
        if (line.length < 4) continue;
        const x = line[0];
        const y = line[1];
        const filePath = line.slice(3).trim();
        const staged = x !== ' ' && x !== '?';
        const statusCode = x === '?' ? 'untracked' : x !== ' ' ? x : y;
        changes.push({ path: filePath, status: statusCode, staged });
      }
      let branch = 'main';
      const branches: string[] = [];
      for (const line of branchRes.stdout.split('\n')) {
        const [b, head] = line.trim().split('|');
        if (!b) continue;
        branches.push(b);
        if (head === '*') branch = b;
      }
      const recentCommits: GitCommit[] = [];
      for (const line of logRes.stdout.split('\n')) {
        const parts = line.split('|');
        if (parts.length < 5) continue;
        recentCommits.push({
          hash: parts[0],
          shortHash: parts[1],
          author: parts[2],
          date: parts[3],
          message: parts.slice(4).join('|'),
        });
      }
      res.json({ initialized: true, branch, branches, changes, recentCommits } satisfies GitStatus);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/projects/:id/git/init', async (req, res) => {
    try {
      const dir = resolveProjectDir(req.params.id);
      const r = await runProcess('git', ['init', '-b', 'main'], { cwd: dir, timeoutMs: 5000 });
      await runProcess('git', ['config', 'user.name', 'UADE Developer'], { cwd: dir, timeoutMs: 3000 });
      await runProcess('git', ['config', 'user.email', 'dev@uade.local'], { cwd: dir, timeoutMs: 3000 });
      res.json({ ok: r.exitCode === 0, stdout: r.stdout, stderr: r.stderr });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/projects/:id/git/stage', async (req, res) => {
    try {
      const dir = resolveProjectDir(req.params.id);
      const file = req.body?.path ? String(req.body.path) : '.';
      if (file !== '.') resolveProjectFile(req.params.id, file);
      const r = await runProcess('git', ['add', '--', file], { cwd: dir, timeoutMs: 5000 });
      res.json({ ok: r.exitCode === 0, stderr: r.stderr });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/projects/:id/git/unstage', async (req, res) => {
    try {
      const dir = resolveProjectDir(req.params.id);
      const file = String(req.body?.path || '');
      resolveProjectFile(req.params.id, file);
      const r = await runProcess('git', ['reset', 'HEAD', '--', file], { cwd: dir, timeoutMs: 5000 });
      res.json({ ok: r.exitCode === 0, stderr: r.stderr });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/projects/:id/git/commit', async (req, res) => {
    try {
      const dir = resolveProjectDir(req.params.id);
      const message = String(req.body?.message || '').trim();
      if (!message) return res.status(400).json({ error: 'Commit message is required.' });
      const r = await runProcess('git', ['commit', '-m', message], { cwd: dir, timeoutMs: 5000 });
      res.json({ ok: r.exitCode === 0, stdout: r.stdout, stderr: r.stderr });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get('/api/projects/:id/git/diff', async (req, res) => {
    try {
      const dir = resolveProjectDir(req.params.id);
      const file = req.query.path ? String(req.query.path) : '';
      const args = file ? ['diff', '--', file] : ['diff'];
      if (file) resolveProjectFile(req.params.id, file);
      const r = await runProcess('git', args, { cwd: dir, timeoutMs: 5000 });
      res.json({ diff: r.stdout || '' });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/projects/:id/git/branch', async (req, res) => {
    try {
      const dir = resolveProjectDir(req.params.id);
      const name = String(req.body?.name || '').trim();
      const create = Boolean(req.body?.create);
      if (!name || !/^[a-zA-Z0-9._/-]+$/.test(name) || name.includes('..')) {
        return res.status(400).json({ error: 'Invalid branch name.' });
      }
      const args = create ? ['checkout', '-b', name] : ['checkout', name];
      const r = await runProcess('git', args, { cwd: dir, timeoutMs: 5000 });
      res.json({ ok: r.exitCode === 0, stdout: r.stdout, stderr: r.stderr });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // Project ZIP Export & Import
  app.get('/api/projects/:id/export', async (req, res) => {
    try {
      const { buffer, filename, sha256 } = await createProjectZipBuffer(req.params.id);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('X-Archive-SHA256', sha256);
      res.send(buffer);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/projects/import', heavyLimiter, express.json({ limit: '20mb' }), async (req, res) => {
    try {
      const { name, zipBase64 } = req.body || {};
      if (!name || !zipBase64) {
        return res.status(400).json({ error: 'Project name and ZIP archive data are required.' });
      }
      checkUserDiskQuota(req.authUser!.uid, Math.ceil((String(zipBase64).length * 3) / 4));
      const result = await extractProjectZipSafe(String(name), String(zipBase64));
      res.status(201).json(result);
    } catch (err: any) {
      res.status(400).json({ error: sanitizeClientError(err) });
    }
  });

  // Open local app folder into workspace
  app.post('/api/projects/import-folder', heavyLimiter, express.json({ limit: '20mb' }), (req, res) => {
    let targetDir = '';
    try {
      const { name, files } = req.body || {};
      if (!name || typeof name !== 'string' || !Array.isArray(files) || files.length === 0) {
        return res.status(400).json({ error: 'Folder name and file list are required.' });
      }
      if (files.length > 400) {
        return res.status(400).json({ error: 'Folder exceeds 400-file import limit.' });
      }
      checkUserDiskQuota(req.authUser!.uid, 256 * 1024);
      const baseId = sanitizeId(name);
      let id = baseId;
      let suffix = 2;
      while (fs.existsSync(resolveProjectDir(id)) && suffix < 50) {
        id = `${baseId}-${suffix++}`;
      }
      targetDir = resolveProjectDir(id);
      fs.mkdirSync(targetDir, { recursive: true });

      let totalBytes = 0;
      let count = 0;
      for (const f of files) {
        const rel = String(f?.path || '').replace(/\\/g, '/').replace(/^\/+/, '');
        if (!rel || rel.includes('\0') || rel.split('/').includes('..')) continue;
        if (rel.startsWith('.git/') || rel.startsWith('node_modules/') || rel.includes('/node_modules/') || rel.startsWith('.uade/')) {
          continue;
        }
        const content = typeof f?.content === 'string' ? f.content : '';
        totalBytes += Buffer.byteLength(content, 'utf8');
        if (totalBytes > 16 * 1024 * 1024) {
          throw new Error('Folder exceeds 16 MB import safety limit.');
        }
        const dest = assertInsideBase(targetDir, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, content, 'utf8');
        count++;
      }
      if (count === 0) {
        throw new Error('No supported source files found in folder.');
      }
      const detected = detectAndWriteProjectMeta(targetDir, {
        name: name.trim(),
        template: 'folder-import',
        description: `Opened from local folder (${count} files).`,
      });
      res.status(201).json({ id, fileCount: count, ...detected });
    } catch (err: any) {
      if (targetDir && fs.existsSync(targetDir)) {
        try {
          fs.rmSync(targetDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
      res.status(400).json({ error: err.message });
    }
  });

  // Git Remotes (Clone / Pull / Push with in-memory token only)
  app.get('/api/projects/:id/git/remotes', async (req, res) => {
    try {
      res.json(await gitListRemotes(req.params.id));
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/projects/git/clone', heavyLimiter, async (req, res) => {
    try {
      const { name, url, token } = req.body || {};
      if (!name || !url) return res.status(400).json({ error: 'Project name and HTTPS URL are required.' });
      checkUserDiskQuota(req.authUser!.uid, 512 * 1024);
      const r = await gitCloneRemote(String(name), String(url), token ? String(token) : undefined);
      if (!r.ok) return res.status(400).json({ error: r.stderr || 'Git clone failed.' });
      res.status(201).json(r);
    } catch (err: any) {
      res.status(400).json({ error: sanitizeClientError(err) });
    }
  });

  app.post('/api/projects/:id/git/pull', async (req, res) => {
    try {
      const { remote, branch, token } = req.body || {};
      const r = await gitPullPush(req.params.id, 'pull', remote, branch, token);
      res.status(r.ok ? 200 : 400).json(r);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/projects/:id/git/push', async (req, res) => {
    try {
      const { remote, branch, token } = req.body || {};
      const r = await gitPullPush(req.params.id, 'push', remote, branch, token);
      res.status(r.ok ? 200 : 400).json(r);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // Cloud Build Worker Job Queue (strictly scoped by ownerUid)
  app.get('/api/cloud-builds', (req, res) => {
    res.json(listCloudBuildJobs(req.authUser!.uid));
  });

  app.post('/api/cloud-builds/dispatch', heavyLimiter, async (req, res) => {
    try {
      const { projectId, target, endpointUrl, bearerToken } = req.body || {};
      if (!projectId || !target || !endpointUrl) {
        return res.status(400).json({ error: 'projectId, target, and endpointUrl are required.' });
      }
      const meta = getProjectMeta(String(projectId));
      const job = await dispatchCloudBuild({
        ownerUid: req.authUser!.uid,
        projectId: String(projectId),
        projectName: meta.name,
        target: String(target),
        endpointUrl: String(endpointUrl),
        bearerToken: bearerToken ? String(bearerToken) : undefined,
      });
      res.status(202).json(job);
    } catch (err: any) {
      res.status(400).json({ error: sanitizeClientError(err) });
    }
  });

  app.post('/api/cloud-builds/:jobId/cancel', (req, res) => {
    res.json({ ok: cancelCloudBuildJob(req.params.jobId, req.authUser!.uid) });
  });

  // Terminal Emulator API (multi-session SSE with PTY + resize, strictly owned per user)
  app.get('/api/terminal/sessions', (req, res) => {
    const uid = req.authUser!.uid;
    const list: TerminalSessionInfo[] = [...terminals.values()]
      .filter((t) => t.ownerUid === uid)
      .map((t) => ({
        id: t.id,
        title: t.title,
        cwd: 'workspace',
        createdAt: t.createdAt,
        alive: t.alive,
        exitCode: t.exitCode,
        lastCommand: t.lastCommand,
        ptyMode: t.ptyMode,
      }));
    res.json(list);
  });

  app.post('/api/terminal/sessions', execLimiter, (req, res) => {
    const uid = req.authUser!.uid;
    if (!tryAcquireUserSlot(uid, 'terminal', MAX_TERMINALS_PER_USER)) {
      return res.status(429).json({
        error: `Terminal limit reached (max ${MAX_TERMINALS_PER_USER} active shells per account). Close an existing shell first.`,
      });
    }
    const { title, projectId } = req.body || {};
    const term = createTerminalSession(uid, title, projectId);
    res.status(201).json({
      id: term.id,
      title: term.title,
      cwd: 'workspace',
      createdAt: term.createdAt,
      alive: term.alive,
      exitCode: term.exitCode,
      ptyMode: term.ptyMode,
    } satisfies TerminalSessionInfo);
  });

  app.get('/api/terminal/sessions/:sid/stream', async (req, res) => {
    const uid = await resolveStreamOrPreviewUid(req, 'terminal-stream', req.params.sid);
    if (!uid) return res.status(401).json({ error: 'Valid stream ticket required.' });
    const term = terminals.get(req.params.sid);
    if (!term) return res.status(404).end();
    if (term.ownerUid !== uid) return res.status(403).end();
    const lastIdRaw = req.headers['last-event-id'] || req.query.lastEventId;
    const lastId = Number(lastIdRaw) || 0;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    if (lastId > 0) {
      for (const item of term.events) {
        if (item.id > lastId) {
          res.write(`id: ${item.id}\ndata: ${JSON.stringify({ type: 'data', text: item.text, seq: item.id })}\n\n`);
        }
      }
    } else if (term.buffer) {
      const latestSeq = term.events.length > 0 ? term.events[term.events.length - 1].id : 0;
      res.write(`id: ${latestSeq}\ndata: ${JSON.stringify({ type: 'data', text: term.buffer, seq: latestSeq })}\n\n`);
    }
    term.clients.add(res);
    req.on('close', () => term.clients.delete(res));
  });

  app.post('/api/terminal/sessions/:sid/input', (req, res) => {
    const term = terminals.get(req.params.sid);
    if (!term || !term.alive || !term.proc) return res.status(404).json({ error: 'Terminal session is not active.' });
    if (term.ownerUid !== req.authUser!.uid) return res.status(403).json({ error: 'Forbidden.' });
    const text = String(req.body?.data ?? '').slice(0, 16 * 1024);
    const abuse = detectAbusiveContent(text);
    if (abuse) {
      return res.status(403).json({ error: abuse });
    }
    resetTerminalIdleTimer(term);
    if (text.trim()) term.lastCommand = text.trim().slice(0, 120);
    if (term.ptyMode) {
      term.proc.stdin?.write(JSON.stringify({ type: 'input', data: text }) + '\n');
    } else {
      term.proc.stdin?.write(text);
    }
    res.json({ ok: true });
  });

  app.post('/api/terminal/sessions/:sid/resize', (req, res) => {
    const term = terminals.get(req.params.sid);
    if (!term || !term.alive || !term.proc) return res.status(404).json({ error: 'Terminal session is not active.' });
    if (term.ownerUid !== req.authUser!.uid) return res.status(403).json({ error: 'Forbidden.' });
    const cols = Math.min(Math.max(Number(req.body?.cols) || 100, 20), 400);
    const rows = Math.min(Math.max(Number(req.body?.rows) || 28, 5), 150);
    if (term.ptyMode) {
      term.proc.stdin?.write(JSON.stringify({ type: 'resize', cols, rows }) + '\n');
    }
    res.json({ ok: true });
  });

  app.post('/api/terminal/sessions/:sid/interrupt', (req, res) => {
    const term = terminals.get(req.params.sid);
    if (!term || !term.alive || !term.proc) return res.status(404).json({ error: 'Terminal session is not active.' });
    if (term.ownerUid !== req.authUser!.uid) return res.status(403).json({ error: 'Forbidden.' });
    resetTerminalIdleTimer(term);
    if (term.ptyMode) {
      term.proc.stdin?.write(JSON.stringify({ type: 'signal', sig: 'INT' }) + '\n');
    } else {
      term.proc.kill('SIGINT');
    }
    res.json({ ok: true });
  });

  app.delete('/api/terminal/sessions/:sid', (req, res) => {
    const term = terminals.get(req.params.sid);
    if (!term) return res.status(404).json({ error: 'Not found.' });
    if (term.ownerUid !== req.authUser!.uid) return res.status(403).json({ error: 'Forbidden.' });
    destroyTerminalSession(term);
    res.json({ ok: true });
  });

  // Real Python Interactive Debugger API (strictly owned per user)
  app.post('/api/debug/start', execLimiter, (req, res) => {
    const uid = req.authUser!.uid;
    let slotAcquired = false;
    try {
      const { projectId, entryFile, breakpoints } = req.body || {};
      const projectDir = resolveProjectDir(String(projectId || ''), uid);
      const entryAbs = resolveProjectFile(String(projectId || ''), String(entryFile || ''), uid);
      if (!entryAbs.endsWith('.py')) {
        return res.status(400).json({
          error: 'Live interactive stepping currently supports Python (.py) via stdlib bdb. Native GDB/LLDB status is shown in the Debugger view.',
        });
      }
      if (!fs.existsSync(entryAbs)) {
        return res.status(404).json({ error: 'Python entry file not found.' });
      }
      const abuse = detectAbusiveContent(fs.readFileSync(entryAbs, 'utf8').slice(0, 64 * 1024));
      if (abuse) {
        return res.status(403).json({ error: abuse });
      }
      const bridgePath = path.resolve(APP_ROOT, 'server', 'debugger_bridge.py');
      const pyBin = resolveFirstBinary(['python3', 'python']);
      if (!pyBin || !fs.existsSync(bridgePath)) {
        return res.status(503).json({
          error: 'Interactive Python bdb debugger requires native python3 on this server host.',
        });
      }
      if (!tryAcquireUserSlot(uid, 'debug', MAX_DEBUG_SESSIONS_PER_USER)) {
        return res.status(429).json({
          error: `Debugger limit reached (max ${MAX_DEBUG_SESSIONS_PER_USER} active debug session per account). Stop the current session first.`,
        });
      }
      slotAcquired = true;

      const id = crypto.randomUUID().slice(0, 10);
      const tmpDir = path.join(UADE_TMP_ROOT, `dbg-${id}`);
      fs.mkdirSync(tmpDir, { recursive: true });
      const env = buildSandboxedEnv(tmpDir);

      const proc = spawn(pyBin, ['-u', bridgePath, projectDir, entryAbs, JSON.stringify(breakpoints || {})], {
        cwd: projectDir,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const session: LiveDebugSession = {
        id,
        ownerUid: uid,
        projectId: String(projectId),
        entryFile: String(entryFile),
        proc,
        clients: new Set(),
        events: [],
        alive: true,
      };
      debugSessions.set(id, session);

      const finishDebug = (code: number) => {
        if (session.alive) {
          session.alive = false;
          releaseUserSlot(uid, 'debug');
        }
        cleanupTempDir(tmpDir);
        emitDebug(session, { type: 'exited', exitCode: code });
        setTimeout(() => debugSessions.delete(id), 60_000);
      };

      let partial = '';
      proc.stdout?.on('data', (chunk: Buffer) => {
        partial += chunk.toString('utf8');
        const lines = partial.split('\n');
        partial = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const ev = JSON.parse(line) as DebugEvent;
            emitDebug(session, ev);
            if (ev.type === 'exited' && session.alive) {
              session.alive = false;
              releaseUserSlot(uid, 'debug');
            }
          } catch {
            emitDebug(session, { type: 'stdout', text: line + '\n' });
          }
        }
      });

      proc.stderr?.on('data', (chunk: Buffer) => {
        emitDebug(session, { type: 'stderr', text: chunk.toString('utf8') });
      });

      proc.on('error', (err) => {
        emitDebug(session, { type: 'error', error: sanitizeClientError(err) });
        finishDebug(127);
      });

      proc.on('close', (code) => {
        finishDebug(code ?? 0);
      });

      res.status(201).json({ id });
    } catch (err: any) {
      if (slotAcquired) releaseUserSlot(uid, 'debug');
      res.status(400).json({ error: sanitizeClientError(err) });
    }
  });

  app.get('/api/debug/:did/stream', async (req, res) => {
    const uid = await resolveStreamOrPreviewUid(req, 'debug-stream', req.params.did);
    if (!uid) return res.status(401).json({ error: 'Valid stream ticket required.' });
    const session = debugSessions.get(req.params.did);
    if (!session) return res.status(404).end();
    if (session.ownerUid !== uid) return res.status(403).end();
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    for (const ev of session.events) {
      res.write(`data: ${JSON.stringify(ev)}\n\n`);
    }
    session.clients.add(res);
    req.on('close', () => session.clients.delete(res));
  });

  app.post('/api/debug/:did/command', (req, res) => {
    const session = debugSessions.get(req.params.did);
    if (!session) return res.status(404).json({ error: 'Debug session not found.' });
    if (session.ownerUid !== req.authUser!.uid) return res.status(403).json({ error: 'Forbidden.' });
    const cmd = req.body || {};
    if (!session.alive) return res.json({ ok: false, error: 'Debug session has exited.' });
    session.proc.stdin?.write(JSON.stringify(cmd) + '\n');
    res.json({ ok: true });
  });

  // Temp storage cleanup (admin-only to avoid wiping other users' temp files)
  app.post('/api/settings/cleanup', requireAdmin, (_req, res) => {
    const before = getDirectorySizeBytes(UADE_TMP_ROOT);
    try {
      const entries = fs.readdirSync(UADE_TMP_ROOT);
      for (const e of entries) {
        if (e.startsWith('term-') || e.startsWith('dbg-')) continue;
        fs.rmSync(path.join(UADE_TMP_ROOT, e), { recursive: true, force: true });
      }
    } catch {
      // Best-effort
    }
    const after = getDirectorySizeBytes(UADE_TMP_ROOT);
    res.json({ ok: true, reclaimedBytes: Math.max(0, before - after), tempBytes: after });
  });

  // Mount launch endpoints: quotas, data export, account deletion, feedback, admin overview
  app.use(
    '/api',
    createLaunchApiRouter({
      requireAdmin,
      cleanupUserLiveSessions: (uid: string) => {
        for (const s of runSessions.values()) {
          if (s.ownerUid === uid) {
            s.cancelled = true;
            cancelExecution(s.compileExecId);
            try {
              if (s.proc?.pid) process.kill(-s.proc.pid, 'SIGTERM');
            } catch {
              s.proc?.kill('SIGTERM');
            }
            runSessions.delete(s.id);
          }
        }
        for (const t of terminals.values()) {
          if (t.ownerUid === uid) destroyTerminalSession(t);
        }
        for (const d of debugSessions.values()) {
          if (d.ownerUid === uid) {
            try {
              d.proc.kill('SIGTERM');
            } catch {
              // ignore
            }
            debugSessions.delete(d.id);
          }
        }
      },
      getLiveCounts: () => ({
        runs: runSessions.size,
        terminals: terminals.size,
        debuggers: debugSessions.size,
      }),
    })
  );

  // Optional Cloud Build Server URL validator (full DNS + IPv4/IPv6 SSRF protection)
  app.post('/api/settings/remote-check', async (req, res) => {
    const url = String(req.body?.url || '').trim();
    const check = await validateRemoteUrlAsync(url, { allowHttp: false });
    if (!check.valid) return res.status(400).json({ valid: false, reason: check.reason });
    res.json({
      valid: true,
      origin: check.parsed?.origin,
      note: 'Endpoint DNS and URL validated against SSRF policy. Local compilation remains active by default.',
    });
  });

  const httpServer = http.createServer(app);

  // Attach Vite middleware in dev or serve built assets in production
  if (!IS_PROD) {
    const hmrDisabled = process.env.DISABLE_HMR === 'true';
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: hmrDisabled ? false : { server: httpServer },
        ws: { server: httpServer },
        allowedHosts: buildAllowedHosts(),
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(APP_ROOT, 'dist');
    app.use(
      express.static(distDir, {
        setHeaders(res, filePath) {
          if (filePath.endsWith('.webmanifest')) {
            res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
            res.setHeader('Cache-Control', 'no-cache');
          } else if (/[/\\](sw|registerSW|workbox-[^/\\]+)\.js$/.test(filePath)) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.setHeader('Service-Worker-Allowed', '/');
          }
        },
      })
    );
    app.get('*', (req, res) => {
      if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
      if (/\.(js|css|map|png|svg|ico|webmanifest|json|woff2?)$/i.test(req.path)) {
        return res.status(404).type('text/plain').send('Asset not found');
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`UADE server listening on http://localhost:${PORT} (${IS_PROD ? 'prod' : 'dev'})`);
    setTimeout(() => prewarmEmbeddedRuntimesIfNeeded(), 150);
  });

  const shutdownChildren = () => {
    for (const s of runSessions.values()) {
      try {
        if (s.proc?.pid) process.kill(-s.proc.pid, 'SIGTERM');
      } catch {
        s.proc?.kill('SIGTERM');
      }
    }
    for (const t of terminals.values()) {
      try {
        t.proc?.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    for (const d of debugSessions.values()) {
      try {
        d.proc.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
  };
  process.once('SIGTERM', shutdownChildren);
  process.once('SIGINT', shutdownChildren);
}

createServer().catch((err) => {
  console.error('Failed to start UADE server:', err);
  process.exit(1);
});
