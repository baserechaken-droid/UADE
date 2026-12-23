import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { DiagnosticItem } from '../shared/types.js';
import {
  APP_ROOT,
  MAX_OUTPUT_BYTES,
  buildSandboxedEnv,
  createIsolatedTempDir,
  resolveFirstBinary,
  runProcess,
} from './sandbox.js';
import { parseDiagnostics } from './toolchains.js';

const ANSI_REGEX = /\u001b\[[0-9;]*[A-Za-z]/g;

function stripAnsi(text: string): string {
  return String(text || '').replace(ANSI_REGEX, '');
}

export function isClangWasmAvailable(): boolean {
  return fs.existsSync(
    path.resolve(APP_ROOT, 'node_modules', '@live-codes', 'clang-wasm', 'src', 'toolchain.node.js')
  );
}

export function isPyodideAvailable(): boolean {
  return fs.existsSync(path.resolve(APP_ROOT, 'node_modules', 'pyodide', 'pyodide.asm.wasm'));
}

export function isNodeSqliteAvailable(): boolean {
  const major = Number(process.versions.node.split('.')[0] || 0);
  return major >= 22;
}

// ============================================================================
// Clang 22 WebAssembly (WASI) Compiler & Interactive Runner
// ============================================================================

interface ClangToolchainInstance {
  runtime: {
    compileArtifact: (
      code: string,
      options: Record<string, unknown>
    ) => Promise<{ bytes: Uint8Array; fileName: string; language: string }>;
  };
  lock: <T>(work: () => Promise<T>) => Promise<T>;
  captureCompilerOutput: <T>(
    work: () => Promise<T>
  ) => Promise<{ result: T; raw: string; error: Error | null }>;
  execute: (
    artifact: unknown,
    options: {
      args?: string[];
      stdin?: () => string | Uint8Array | null;
      stdout?: (chunk: string) => void;
      stderr?: (chunk: string) => void;
    }
  ) => Promise<{ exitCode: number }>;
}

let clangToolchainPromise: Promise<{
  tc: ClangToolchainInstance;
  defaultArgs: string[];
  compilerDiagnostics: (raw: string) => string[];
}> | null = null;

async function getClangToolchain() {
  if (!clangToolchainPromise) {
    clangToolchainPromise = (async () => {
      const mod: any = await import('@live-codes/clang-wasm/toolchain');
      const tc = (await mod.createToolchain()) as ClangToolchainInstance;
      const defaultArgs: string[] = Array.isArray(mod.CLANG_DRIVER_DEFAULT_ARGS)
        ? mod.CLANG_DRIVER_DEFAULT_ARGS
        : [];
      const compilerDiagnostics: (raw: string) => string[] =
        typeof mod.compilerDiagnostics === 'function'
          ? mod.compilerDiagnostics
          : (raw: string) => stripAnsi(raw).split(/\r?\n/).filter(Boolean);
      return { tc, defaultArgs, compilerDiagnostics };
    })().catch((err) => {
      clangToolchainPromise = null;
      throw err;
    });
  }
  return clangToolchainPromise;
}

const UNBUF_STDIO_UNIT = {
  path: '__uade_stdio_unbuf.c',
  content:
    '#include <stdio.h>\n__attribute__((constructor)) static void __uade_stdio_unbuf(void) { setvbuf(stdout, NULL, _IONBF, 0); setvbuf(stderr, NULL, _IONBF, 0); }\n',
};

function filterWasiFlags(flags: string[]): string[] {
  const incompatible = new Set([
    '-pthread',
    '-static',
    '-rdynamic',
    '-shared',
    '-fPIC',
    '-fsanitize=address',
    '-fsanitize=undefined',
  ]);
  return flags.filter((f) => !incompatible.has(f) && !f.startsWith('-march=') && !f.startsWith('-mtune='));
}

function collectClangWorkspaceFiles(
  projectDir: string,
  entryRel: string,
  isCpp: boolean
): { path: string; content: string }[] {
  const allowedExts = isCpp
    ? new Set(['.cpp', '.cc', '.cxx', '.h', '.hpp', '.hh', '.hxx', '.c'])
    : new Set(['.c', '.h']);
  const sourceExts = new Set(['.c', '.cpp', '.cc', '.cxx']);
  const ignoreDirs = new Set(['.uade', '.git', 'node_modules', 'dist', 'build']);
  const files: { path: string; content: string }[] = [];

  const scan = (dir: string, relBase = '') => {
    if (files.length >= 40) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (files.length >= 40) return;
      if (ignoreDirs.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        scan(full, rel);
      } else if (ent.isFile() && rel !== entryRel) {
        const ext = path.extname(ent.name).toLowerCase();
        if (!allowedExts.has(ext)) continue;
        try {
          const st = fs.statSync(full);
          if (st.size > 512 * 1024) continue;
          const content = fs.readFileSync(full, 'utf8');
          if (sourceExts.has(ext) && /\b(int|void)\s+main\s*\(/.test(content)) {
            continue;
          }
          files.push({ path: rel, content });
        } catch {
          // ignore unreadable files
        }
      }
    }
  };

  scan(projectDir);
  files.push(UNBUF_STDIO_UNIT);
  return files;
}

const WASI_RUNNER_SCRIPT = `
const fs = require('node:fs');
const { WASI } = require('node:wasi');
const [wasmPath, projectDir] = process.argv.slice(1);
(async () => {
  const wasi = new WASI({
    version: 'preview1',
    args: ['app.wasm'],
    env: {},
    preopens: { '/': projectDir, '.': projectDir },
  });
  const mod = await WebAssembly.compile(fs.readFileSync(wasmPath));
  const inst = await WebAssembly.instantiate(mod, wasi.getImportObject());
  wasi.start(inst);
})().catch((err) => {
  console.error(err && err.message ? err.message : String(err));
  process.exit(1);
});
`;

export function spawnWasiArtifactProcess(options: {
  wasmPath: string;
  projectDir: string;
  env?: Record<string, string>;
}): ChildProcess {
  const tmpDir = createIsolatedTempDir('wasi-');
  const env = buildSandboxedEnv(tmpDir, options.env);
  return spawn(
    process.execPath,
    ['--no-warnings', '-e', WASI_RUNNER_SCRIPT, options.wasmPath, options.projectDir],
    {
      cwd: options.projectDir,
      env,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    }
  );
}

export async function compileClangWasm(options: {
  projectDir: string;
  artDir: string;
  entryRel: string;
  isCpp: boolean;
  compilerFlags: string[];
}): Promise<{
  ok: boolean;
  toolchain: string;
  commandDisplay: string;
  exitCode: number;
  durationMs: number;
  stdout: string;
  stderr: string;
  diagnostics: DiagnosticItem[];
  wasmPath?: string;
}> {
  const start = Date.now();
  const { projectDir, artDir, entryRel, isCpp, compilerFlags } = options;
  const entryAbs = path.join(projectDir, entryRel);
  const mainCode = fs.readFileSync(entryAbs, 'utf8');
  const workspaceFiles = collectClangWorkspaceFiles(projectDir, entryRel, isCpp);

  const defaultStd = isCpp ? '-std=gnu++17' : '-std=gnu11';
  const filteredUserFlags = filterWasiFlags(compilerFlags);
  const hasStdFlag = filteredUserFlags.some((f) => f.startsWith('-std='));
  const effectiveFlags = [
    ...(hasStdFlag ? [] : [defaultStd]),
    ...(filteredUserFlags.length > 0 ? filteredUserFlags : ['-Wall']),
  ];

  const { tc, defaultArgs, compilerDiagnostics } = await getClangToolchain();
  const toolchainLabel = isCpp ? 'Clang 22 WASM (C++ WASI)' : 'Clang 22 WASM (C WASI)';
  const compilerCmd = isCpp ? 'clang++' : 'clang';
  const flagPreview = effectiveFlags.join(' ');

  const compileRes = await tc.lock(async () => {
    return await tc.captureCompilerOutput(() =>
      tc.runtime.compileArtifact(mainCode, {
        language: isCpp ? 'CPP' : 'C',
        activePath: entryRel,
        workspaceFiles,
        compileArgs: [...defaultArgs, ...effectiveFlags],
      })
    );
  });

  const compilerDiagText = compilerDiagnostics(compileRes.raw).join('\n');
  const diags = parseDiagnostics(compilerDiagText, entryRel, compilerCmd);

  if (compileRes.error || !compileRes.result) {
    const errText = compilerDiagText || String(compileRes.error?.message || 'Compilation failed.');
    return {
      ok: false,
      toolchain: toolchainLabel,
      commandDisplay: `${compilerCmd} ${flagPreview} ${entryRel} -o .uade/artifacts/app.wasm`.trim(),
      exitCode: 1,
      durationMs: Date.now() - start,
      stdout: '',
      stderr: errText,
      diagnostics: diags.length > 0 ? diags : parseDiagnostics(errText, entryRel, compilerCmd),
    };
  }

  fs.mkdirSync(artDir, { recursive: true });
  const wasmOutPath = path.join(artDir, 'app.wasm');
  fs.writeFileSync(wasmOutPath, Buffer.from(compileRes.result.bytes));

  return {
    ok: true,
    toolchain: toolchainLabel,
    commandDisplay: `${compilerCmd} ${flagPreview} ${entryRel} -o .uade/artifacts/app.wasm`.trim(),
    exitCode: 0,
    durationMs: Date.now() - start,
    stdout: `Built .uade/artifacts/app.wasm (${compileRes.result.bytes.length} bytes).`,
    stderr: compilerDiagText,
    diagnostics: diags,
    wasmPath: wasmOutPath,
  };
}

export async function runClangWasm(options: {
  projectDir: string;
  artDir: string;
  entryRel: string;
  isCpp: boolean;
  action: 'build' | 'run';
  compilerFlags: string[];
  stdin?: string;
  timeoutMs: number;
}): Promise<{
  ok: boolean;
  toolchain: string;
  commandDisplay: string;
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  diagnostics: DiagnosticItem[];
}> {
  const buildRes = await compileClangWasm(options);
  if (!buildRes.ok || options.action === 'build' || !buildRes.wasmPath) {
    return {
      ok: buildRes.ok,
      toolchain: buildRes.toolchain,
      commandDisplay: buildRes.commandDisplay,
      exitCode: buildRes.exitCode,
      timedOut: false,
      durationMs: buildRes.durationMs,
      stdout: buildRes.stdout,
      stderr: buildRes.stderr,
      diagnostics: buildRes.diagnostics,
    };
  }

  const runRes = await runProcess(
    process.execPath,
    ['--no-warnings', '-e', WASI_RUNNER_SCRIPT, buildRes.wasmPath, options.projectDir],
    {
      cwd: options.projectDir,
      stdin: options.stdin,
      timeoutMs: options.timeoutMs,
    }
  );

  return {
    ok: runRes.exitCode === 0 && !runRes.timedOut && !runRes.cancelled,
    toolchain: buildRes.toolchain,
    commandDisplay: `${options.isCpp ? 'clang++' : 'clang'} ${options.entryRel} -o app.wasm && wasi app.wasm`,
    exitCode: runRes.exitCode ?? 1,
    timedOut: runRes.timedOut,
    durationMs: buildRes.durationMs + runRes.durationMs,
    stdout: runRes.stdout,
    stderr: [buildRes.stderr, runRes.stderr].filter(Boolean).join('\n'),
    diagnostics: buildRes.diagnostics,
  };
}

// ============================================================================
// Pyodide WebAssembly (CPython) Runner & Interactive Worker
// ============================================================================

let pyodideMutex: Promise<unknown> = Promise.resolve();
let pyodideInstancePromise: Promise<any> | null = null;
let pyWorkSeq = 0;

function withPyodideLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = pyodideMutex.then(fn, fn);
  pyodideMutex = next.catch(() => undefined);
  return next;
}

async function getPyodide() {
  if (!pyodideInstancePromise) {
    pyodideInstancePromise = (async () => {
      const { loadPyodide } = await import('pyodide');
      const indexURL = path.resolve(APP_ROOT, 'node_modules', 'pyodide') + path.sep;
      return await loadPyodide({ indexURL });
    })().catch((err) => {
      pyodideInstancePromise = null;
      throw err;
    });
  }
  return pyodideInstancePromise;
}

const PYODIDE_INTERACTIVE_SCRIPT = `
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [indexURL, projectDir, entryRel] = process.argv.slice(1);
const { loadPyodide } = await import(pathToFileURL(path.join(indexURL, 'pyodide.mjs')).href);
const pyodide = await loadPyodide({ indexURL });
const vfsBase = '/uade_live';
const ignoreDirs = new Set(['.git', 'node_modules', '.uade', '__pycache__']);
const ensureDir = (d) => {
  let cur = '';
  for (const p of d.split('/').filter(Boolean)) {
    cur += '/' + p;
    try { pyodide.FS.mkdir(cur); } catch {}
  }
};
ensureDir(vfsBase);
let count = 0;
const walk = (dir, relBase = '') => {
  if (count >= 120) return;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (count >= 120 || ignoreDirs.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    const rel = relBase ? relBase + '/' + ent.name : ent.name;
    const vfsPath = vfsBase + '/' + rel;
    if (ent.isDirectory()) { ensureDir(vfsPath); walk(full, rel); }
    else if (ent.isFile() && fs.statSync(full).size <= 1024 * 1024) {
      pyodide.FS.writeFile(vfsPath, fs.readFileSync(full));
      count++;
    }
  }
};
walk(projectDir);

pyodide.setStdout({ write: (buf) => { fs.writeSync(1, buf); return buf.length; } });
pyodide.setStderr({ write: (buf) => { fs.writeSync(2, buf); return buf.length; } });
pyodide.setStdin({
  read: (buf) => {
    while (true) {
      try {
        return fs.readSync(0, buf, 0, buf.length, null);
      } catch (err) {
        if (err && err.code === 'EAGAIN') continue;
        return 0;
      }
    }
  },
});

const entryVfs = vfsBase + '/' + entryRel.replace(/^\\/+/, '');
const exitCode = await pyodide.runPythonAsync(\`
import os, runpy, sys, traceback
os.chdir(\${JSON.stringify(vfsBase)})
sys.path.insert(0, \${JSON.stringify(vfsBase)})
_exit_code = 0
try:
    sys.argv = [\${JSON.stringify(entryVfs)}]
    runpy.run_path(\${JSON.stringify(entryVfs)}, run_name='__main__')
except SystemExit as e:
    _exit_code = 0 if e.code is None else (e.code if isinstance(e.code, int) else 1)
except Exception:
    traceback.print_exc()
    _exit_code = 1
_exit_code
\`);
process.exit(typeof exitCode === 'number' ? exitCode : 0);
`;

export function spawnPyodideInteractiveProcess(options: {
  projectDir: string;
  entryRel: string;
  env?: Record<string, string>;
}): ChildProcess {
  const tmpDir = createIsolatedTempDir('pyodide-');
  const env = buildSandboxedEnv(tmpDir, options.env);
  const pyIndexUrl = path.resolve(APP_ROOT, 'node_modules', 'pyodide') + path.sep;
  return spawn(
    process.execPath,
    [
      '--no-warnings',
      '--input-type=module',
      '-e',
      PYODIDE_INTERACTIVE_SCRIPT,
      pyIndexUrl,
      options.projectDir,
      options.entryRel,
    ],
    {
      cwd: options.projectDir,
      env,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    }
  );
}

function mountProjectInPyodide(pyodide: any, hostDir: string, vfsBase: string) {
  const ignoreDirs = new Set(['.git', 'node_modules', '.uade', '__pycache__']);
  let count = 0;

  const ensureDir = (vfsDir: string) => {
    const parts = vfsDir.split('/').filter(Boolean);
    let cur = '';
    for (const p of parts) {
      cur += `/${p}`;
      try {
        pyodide.FS.mkdir(cur);
      } catch {
        // already exists
      }
    }
  };

  ensureDir(vfsBase);

  const walk = (dir: string, relBase = '') => {
    if (count >= 120) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (count >= 120) return;
      if (ignoreDirs.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      const vfsPath = `${vfsBase}/${rel}`;
      if (ent.isDirectory()) {
        ensureDir(vfsPath);
        walk(full, rel);
      } else if (ent.isFile()) {
        try {
          const st = fs.statSync(full);
          if (st.size > 1024 * 1024) continue;
          const bytes = fs.readFileSync(full);
          pyodide.FS.writeFile(vfsPath, bytes);
          count += 1;
        } catch {
          // ignore unreadable
        }
      }
    }
  };

  walk(hostDir);
}

function removePyodideDir(pyodide: any, vfsDir: string) {
  try {
    const names: string[] = pyodide.FS.readdir(vfsDir);
    for (const name of names) {
      if (name === '.' || name === '..') continue;
      const child = `${vfsDir}/${name}`;
      const stat = pyodide.FS.stat(child);
      if (pyodide.FS.isDir(stat.mode)) {
        removePyodideDir(pyodide, child);
      } else {
        pyodide.FS.unlink(child);
      }
    }
    pyodide.FS.rmdir(vfsDir);
  } catch {
    // best-effort cleanup
  }
}

export async function runPyodideWasm(options: {
  projectDir: string;
  entryRel: string;
  action: 'build' | 'run';
  stdin?: string;
}): Promise<{
  ok: boolean;
  toolchain: string;
  commandDisplay: string;
  exitCode: number;
  durationMs: number;
  stdout: string;
  stderr: string;
  diagnostics: DiagnosticItem[];
}> {
  const start = Date.now();
  const { projectDir, entryRel, action, stdin } = options;

  return withPyodideLock(async () => {
    const pyodide = await getPyodide();
    const workId = ++pyWorkSeq;
    const vfsBase = `/uade_work_${workId}`;
    mountProjectInPyodide(pyodide, projectDir, vfsBase);

    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    const stdinBuf = Buffer.from(stdin ?? '', 'utf8');
    let stdinPos = 0;

    pyodide.setStdout({
      batched: (txt: string) => {
        if (stdoutLines.join('\n').length < MAX_OUTPUT_BYTES) {
          stdoutLines.push(txt);
        }
      },
    });
    pyodide.setStderr({
      batched: (txt: string) => {
        if (stderrLines.join('\n').length < MAX_OUTPUT_BYTES) {
          stderrLines.push(txt);
        }
      },
    });
    pyodide.setStdin({
      read: (buf: Uint8Array) => {
        if (stdinPos >= stdinBuf.length) return 0;
        const n = Math.min(buf.length, stdinBuf.length - stdinPos);
        stdinBuf.copy(buf, 0, stdinPos, stdinPos + n);
        stdinPos += n;
        return n;
      },
    });

    const entryVfs = `${vfsBase}/${entryRel.replace(/^\/+/, '')}`;
    const modeFlag = action === 'build' ? 'build' : 'run';

    const pyHarness = `
import os, py_compile, runpy, sys, traceback

_work_dir = ${JSON.stringify(vfsBase)}
_entry_path = ${JSON.stringify(entryVfs)}
_mode = ${JSON.stringify(modeFlag)}
_exit_code = 0

os.chdir(_work_dir)
if _work_dir not in sys.path:
    sys.path.insert(0, _work_dir)

try:
    if _mode == 'build':
        py_compile.compile(_entry_path, doraise=True)
    else:
        _old_argv = sys.argv
        sys.argv = [_entry_path]
        try:
            runpy.run_path(_entry_path, run_name='__main__')
        finally:
            sys.argv = _old_argv
except SystemExit as e:
    code = e.code
    if code is None:
        _exit_code = 0
    elif isinstance(code, int):
        _exit_code = code
    else:
        print(str(code), file=sys.stderr)
        _exit_code = 1
except Exception:
    traceback.print_exc()
    _exit_code = 1

_exit_code
`;

    let exitCode = 0;
    try {
      const res = await pyodide.runPythonAsync(pyHarness);
      exitCode = typeof res === 'number' ? res : 0;
    } catch (err: any) {
      exitCode = 1;
      stderrLines.push(String(err?.message || err));
    } finally {
      removePyodideDir(pyodide, vfsBase);
    }

    const stdout = stdoutLines.join('\n').slice(0, MAX_OUTPUT_BYTES);
    const stderr = stderrLines
      .join('\n')
      .replace(new RegExp(`${vfsBase}/`, 'g'), '')
      .slice(0, MAX_OUTPUT_BYTES);

    const pyCmd = action === 'build' ? `python3 -m py_compile ${entryRel}` : `python3 ${entryRel}`;
    return {
      ok: exitCode === 0,
      toolchain: 'Python 3 (Pyodide WASM)',
      commandDisplay: pyCmd,
      exitCode,
      durationMs: Date.now() - start,
      stdout:
        stdout || (action === 'build' && exitCode === 0 ? `Syntax check passed for ${entryRel}` : ''),
      stderr,
      diagnostics: parseDiagnostics(stderr, entryRel, 'python3'),
    };
  });
}

// ============================================================================
// Node.js 22 Built-in SQLite Engine Runner
// ============================================================================

const NODE_SQLITE_SCRIPT = `
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const [sqlFile, dbPath] = process.argv.slice(1);
const script = fs.readFileSync(sqlFile, 'utf8');

function splitStatements(sql) {
  const stmts = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1] || '';
    if (inLineComment) {
      if (ch === '\\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === '-' && next === '-') {
        inLineComment = true;
        i++;
        continue;
      }
      if (ch === '/' && next === '*') {
        inBlockComment = true;
        i++;
        continue;
      }
      if (ch === "'") {
        inSingle = true;
        cur += ch;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        cur += ch;
        continue;
      }
      if (ch === ';') {
        if (cur.trim()) stmts.push(cur.trim());
        cur = '';
        continue;
      }
      cur += ch;
    } else if (inSingle) {
      cur += ch;
      if (ch === "'" && next === "'") {
        cur += next;
        i++;
      } else if (ch === "'") {
        inSingle = false;
      }
    } else if (inDouble) {
      cur += ch;
      if (ch === '"' && next === '"') {
        cur += next;
        i++;
      } else if (ch === '"') {
        inDouble = false;
      }
    }
  }
  if (cur.trim()) stmts.push(cur.trim());
  return stmts;
}

const db = new DatabaseSync(dbPath);
const results = [];
let stmtCount = 0;

try {
  const statements = splitStatements(script);
  for (const sql of statements) {
    stmtCount += 1;
    const stmt = db.prepare(sql);
    const colsMeta = typeof stmt.columns === 'function' ? stmt.columns() : [];
    if (colsMeta && colsMeta.length > 0) {
      const columns = colsMeta.map((c) => c.name);
      const rawRows = stmt.all();
      const rows = rawRows.slice(0, 200).map((rowObj) => columns.map((col) => rowObj[col] ?? null));
      results.push({ columns, rows, statementCount: stmtCount });
    } else {
      stmt.run();
    }
  }
  console.log(JSON.stringify({ ok: true, results, statements: stmtCount }));
} catch (err) {
  console.log(JSON.stringify({ ok: false, error: err && err.message ? err.message : String(err) }));
  process.exit(1);
} finally {
  db.close();
}
`;

export async function runNodeSqlite(options: {
  projectDir: string;
  entryAbs: string;
  dbPath: string;
  env?: Record<string, string>;
  timeoutMs: number;
  execId?: string;
}): Promise<{
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
}> {
  return await runProcess(
    'node',
    ['--no-warnings', '--experimental-sqlite', '-e', NODE_SQLITE_SCRIPT, options.entryAbs, options.dbPath],
    {
      cwd: options.projectDir,
      env: options.env,
      timeoutMs: options.timeoutMs,
      execId: options.execId,
    }
  );
}

// ============================================================================
// Background Pre-Warm for Embedded WASM Toolchains
// ============================================================================

export function prewarmEmbeddedRuntimesIfNeeded(): void {
  const hasNativeC = Boolean(resolveFirstBinary(['g++', 'gcc', 'clang++', 'clang']));
  const hasNativePy = Boolean(resolveFirstBinary(['python3', 'python']));
  if (!hasNativeC && isClangWasmAvailable()) {
    getClangToolchain().catch(() => undefined);
  }
  if (!hasNativePy && isPyodideAvailable()) {
    getPyodide().catch(() => undefined);
  }
}
