import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { CloudBuildJob } from '../shared/types.js';
import {
  WORKSPACE_ROOT,
  cleanupTempDir,
  createIsolatedTempDir,
  getActiveWorkspaceRoot,
  resolveFirstBinary,
  resolveProjectDir,
  runProcess,
  sanitizeId,
  sha256Buffer,
  validateRemoteBuildUrl,
} from './sandbox.js';
import { safeFetchWithRedirects, validateRemoteUrlAsync } from './security.js';

const MAX_ZIP_ENTRIES = 600;
const MAX_ZIP_UNCOMPRESSED_BYTES = 25 * 1024 * 1024; // 25 MB cap

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function computeCrc32(buf: Buffer): number {
  if (typeof (zlib as any).crc32 === 'function') {
    return (zlib as any).crc32(buf) >>> 0;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZipBufferPureNode(projectDir: string): Buffer {
  const skipDirs = new Set(['.git', 'node_modules', '__pycache__']);
  const entries: { rel: string; raw: Buffer; compressed: Buffer; crc: number; method: number }[] = [];

  const walk = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skipDirs.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        const st = fs.statSync(full);
        if (st.size > 10 * 1024 * 1024) continue;
        const raw = fs.readFileSync(full);
        const compressed = zlib.deflateRawSync(raw, { level: 6 });
        const useDeflate = compressed.length < raw.length;
        const rel = path.relative(projectDir, full).replace(/\\/g, '/');
        entries.push({
          rel,
          raw,
          compressed: useDeflate ? compressed : raw,
          crc: computeCrc32(raw),
          method: useDeflate ? 8 : 0,
        });
      }
    }
  };
  walk(projectDir);

  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.rel, 'utf8');
    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHdr.writeUInt16LE(e.method, 8);
    localHdr.writeUInt16LE(0, 10);
    localHdr.writeUInt16LE(0x5421, 12);
    localHdr.writeUInt32LE(e.crc, 14);
    localHdr.writeUInt32LE(e.compressed.length, 18);
    localHdr.writeUInt32LE(e.raw.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);
    localChunks.push(localHdr, nameBuf, e.compressed);

    const centralHdr = Buffer.alloc(46);
    centralHdr.writeUInt32LE(0x02014b50, 0);
    centralHdr.writeUInt16LE(20, 4);
    centralHdr.writeUInt16LE(20, 6);
    centralHdr.writeUInt16LE(0x0800, 8);
    centralHdr.writeUInt16LE(e.method, 10);
    centralHdr.writeUInt16LE(0, 12);
    centralHdr.writeUInt16LE(0x5421, 14);
    centralHdr.writeUInt32LE(e.crc, 16);
    centralHdr.writeUInt32LE(e.compressed.length, 20);
    centralHdr.writeUInt32LE(e.raw.length, 24);
    centralHdr.writeUInt16LE(nameBuf.length, 28);
    centralHdr.writeUInt16LE(0, 30);
    centralHdr.writeUInt16LE(0, 32);
    centralHdr.writeUInt16LE(0, 34);
    centralHdr.writeUInt16LE(0, 36);
    centralHdr.writeUInt32LE(0, 38);
    centralHdr.writeUInt32LE(offset, 42);
    centralChunks.push(centralHdr, nameBuf);

    offset += localHdr.length + nameBuf.length + e.compressed.length;
  }

  const centralSize = centralChunks.reduce((acc, b) => acc + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, ...centralChunks, eocd]);
}

function extractZipPureNode(zipBuf: Buffer, dstDir: string): number {
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65557); i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP archive: End of Central Directory not found.');
  }
  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(`Archive has too many entries (${totalEntries} > ${MAX_ZIP_ENTRIES})`);
  }

  const realDst = fs.realpathSync(dstDir);
  let pos = cdOffset;
  let totalUncompressed = 0;
  let count = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > zipBuf.length || zipBuf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('Corrupt ZIP central directory header.');
    }
    const method = zipBuf.readUInt16LE(pos + 10);
    const compSize = zipBuf.readUInt32LE(pos + 20);
    const uncompSize = zipBuf.readUInt32LE(pos + 24);
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const extAttr = zipBuf.readUInt32LE(pos + 38);
    const localOffset = zipBuf.readUInt32LE(pos + 42);
    const rawName = zipBuf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    const cleanName = rawName.replace(/\\/g, '/');
    const parts = cleanName.split('/');
    if (!cleanName || cleanName.startsWith('/') || parts.includes('..') || parts[0].includes(':')) {
      throw new Error(`Blocked unsafe archive path: ${cleanName}`);
    }
    // Skip Unix symlinks (S_IFLNK = 0o120000)
    const unixMode = (extAttr >>> 16) & 0o170000;
    if (unixMode === 0o120000) continue;

    if (cleanName.endsWith('/')) {
      const targetDirPath = path.resolve(realDst, cleanName);
      if (targetDirPath !== realDst && !targetDirPath.startsWith(realDst + path.sep)) {
        throw new Error(`Blocked zip-slip path: ${cleanName}`);
      }
      fs.mkdirSync(targetDirPath, { recursive: true });
      continue;
    }

    totalUncompressed += uncompSize;
    if (totalUncompressed > MAX_ZIP_UNCOMPRESSED_BYTES) {
      throw new Error('Archive exceeds 25 MB uncompressed safety limit');
    }

    if (localOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Corrupt ZIP local file header for ${cleanName}`);
    }
    const lNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const lExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const compData = zipBuf.subarray(dataStart, dataStart + compSize);

    let fileData: Buffer;
    if (method === 0) {
      fileData = compData;
    } else if (method === 8) {
      fileData = zlib.inflateRawSync(compData, { maxOutputLength: MAX_ZIP_UNCOMPRESSED_BYTES });
    } else {
      throw new Error(`Unsupported ZIP compression method (${method}) for ${cleanName}`);
    }

    if (fileData.length > MAX_ZIP_UNCOMPRESSED_BYTES) {
      throw new Error('Archive entry exceeds uncompressed safety limit');
    }

    const outPath = path.resolve(realDst, cleanName);
    if (outPath !== realDst && !outPath.startsWith(realDst + path.sep)) {
      throw new Error(`Blocked zip-slip path: ${cleanName}`);
    }
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, fileData);
    count += 1;
  }

  return count;
}

export async function createProjectZipBuffer(projectId: string): Promise<{ buffer: Buffer; filename: string; sha256: string }> {
  const projectDir = resolveProjectDir(projectId);
  if (!fs.existsSync(projectDir)) {
    throw new Error('Project not found.');
  }
  const pyBin = resolveFirstBinary(['python3', 'python']);
  if (!pyBin) {
    const buffer = buildZipBufferPureNode(projectDir);
    return {
      buffer,
      filename: `${projectId}.zip`,
      sha256: sha256Buffer(buffer),
    };
  }

  const tmpDir = createIsolatedTempDir('zip-out-');
  const outZip = path.join(tmpDir, `${projectId}.zip`);
  try {
    const pyScript = `
import os, sys, zipfile
src_dir, out_zip = sys.argv[1], sys.argv[2]
skip_dirs = {'.git', 'node_modules', '__pycache__'}
with zipfile.ZipFile(out_zip, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
    for root, dirs, files in os.walk(src_dir):
        dirs[:] = [d for d in dirs if d not in skip_dirs]
        for fname in files:
            full = os.path.join(root, fname)
            if not os.path.isfile(full) or os.path.islink(full):
                continue
            if os.path.getsize(full) > 10 * 1024 * 1024:
                continue
            rel = os.path.relpath(full, src_dir)
            zf.write(full, arcname=rel)
print("OK")
`;
    const r = await runProcess(pyBin, ['-c', pyScript, projectDir, outZip], {
      cwd: tmpDir,
      timeoutMs: 20000,
    });
    if (r.exitCode !== 0 || !fs.existsSync(outZip)) {
      throw new Error(r.stderr || 'Failed to build ZIP archive.');
    }
    const buffer = fs.readFileSync(outZip);
    return {
      buffer,
      filename: `${projectId}.zip`,
      sha256: sha256Buffer(buffer),
    };
  } finally {
    cleanupTempDir(tmpDir);
  }
}

export async function createAppSourceZipBuffer(): Promise<{ buffer: Buffer; filename: string; sha256: string; fileCount: number }> {
  const appRoot = process.cwd();
  const skipDirs = new Set([
    'node_modules',
    '.git',
    'dist',
    'dev-dist',
    '.uade-state',
    '.aistudio',
    '__pycache__',
    'artifacts',
  ]);
  const entries: { rel: string; raw: Buffer; compressed: Buffer; crc: number; method: number }[] = [];

  const walk = (dir: string, relBase = '') => {
    let items: fs.Dirent[];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of items) {
      if (skipDirs.has(ent.name)) continue;
      // Never leak real .env files or local sqlite/log artifacts
      if (/^\.env(\..+)?$/i.test(ent.name) && ent.name !== '.env.example') continue;
      if (ent.name.endsWith('.log') || ent.name.endsWith('.tsbuildinfo')) continue;
      if (ent.isSymbolicLink()) continue;

      const full = path.join(dir, ent.name);
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      // Never export user screenshots or multi-tenant user workspace data
      if (rel === 'public/assets/aistudio' || rel.startsWith('public/assets/aistudio/')) continue;
      if (rel === 'workspace/users' || rel.startsWith('workspace/users/')) continue;
      if (ent.isDirectory()) {
        walk(full, rel);
      } else if (ent.isFile()) {
        const st = fs.statSync(full);
        if (st.size > 5 * 1024 * 1024) continue;
        const raw = fs.readFileSync(full);
        const compressed = zlib.deflateRawSync(raw, { level: 6 });
        const useDeflate = compressed.length < raw.length;
        entries.push({
          rel: `uade-source/${rel}`,
          raw,
          compressed: useDeflate ? compressed : raw,
          crc: computeCrc32(raw),
          method: useDeflate ? 8 : 0,
        });
      }
    }
  };
  walk(appRoot);

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.rel, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(e.method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x5421, 12);
    local.writeUInt32LE(e.crc, 14);
    local.writeUInt32LE(e.compressed.length, 18);
    local.writeUInt32LE(e.raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, e.compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(e.method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x5421, 14);
    central.writeUInt32LE(e.crc, 16);
    central.writeUInt32LE(e.compressed.length, 20);
    central.writeUInt32LE(e.raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + e.compressed.length;
  }

  const centralSize = centralParts.reduce((a, b) => a + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  const buffer = Buffer.concat([...localParts, ...centralParts, eocd]);
  return {
    buffer,
    filename: 'uade-source-code.zip',
    sha256: sha256Buffer(buffer),
    fileCount: entries.length,
  };
}

export async function extractProjectZipSafe(
  projectName: string,
  zipBase64: string
): Promise<{ id: string; extractedFiles: number }> {
  const id = sanitizeId(projectName);
  const targetDir = resolveProjectDir(id);
  if (fs.existsSync(targetDir)) {
    throw new Error(`Project "${id}" already exists. Choose a different name.`);
  }

  const rawBuf = Buffer.from(zipBase64.replace(/^data:[^;]+;base64,/, ''), 'base64');
  if (rawBuf.length === 0 || rawBuf.length > 12 * 1024 * 1024) {
    throw new Error('ZIP archive is empty or exceeds the 12 MB upload limit.');
  }

  const tmpDir = createIsolatedTempDir('zip-in-');
  const inZip = path.join(tmpDir, 'upload.zip');
  try {
    fs.mkdirSync(targetDir, { recursive: true });
    let count = 0;

    const pyBin = resolveFirstBinary(['python3', 'python']);
    if (!pyBin) {
      count = extractZipPureNode(rawBuf, targetDir);
    } else {
      fs.writeFileSync(inZip, rawBuf);
      const pyScript = `
import json, os, stat, sys, zipfile
zip_path, dst_dir, max_entries, max_bytes = sys.argv[1], os.path.realpath(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])
total = 0
count = 0
with zipfile.ZipFile(zip_path, 'r') as zf:
    infos = zf.infolist()
    if len(infos) > max_entries:
        raise ValueError(f"Archive has too many entries ({len(infos)} > {max_entries})")
    for info in infos:
        name = info.filename.replace('\\\\', '/')
        if not name or name.startswith('/') or '..' in name.split('/') or ':' in name.split('/')[0]:
            raise ValueError(f"Blocked unsafe archive path: {name}")
        # Reject symlinks
        unix_mode = (info.external_attr >> 16)
        if unix_mode and stat.S_ISLNK(unix_mode):
            continue
        if info.is_dir():
            os.makedirs(os.path.realpath(os.path.join(dst_dir, name)), exist_ok=True)
            continue
        total += info.file_size
        if total > max_bytes:
            raise ValueError("Archive exceeds 25 MB uncompressed safety limit")
        out_path = os.path.realpath(os.path.join(dst_dir, name))
        if out_path != dst_dir and not out_path.startswith(dst_dir + os.sep):
            raise ValueError(f"Blocked zip-slip path: {name}")
        os.makedirs(os.path.dirname(out_path), exist_ok=True)
        with zf.open(info, 'r') as src, open(out_path, 'wb') as dst:
            dst.write(src.read())
        count += 1
print(json.dumps({"count": count}))
`;
      const r = await runProcess(
        pyBin,
        ['-c', pyScript, inZip, targetDir, String(MAX_ZIP_ENTRIES), String(MAX_ZIP_UNCOMPRESSED_BYTES)],
        { cwd: tmpDir, timeoutMs: 20000 }
      );
      if (r.exitCode !== 0) {
        fs.rmSync(targetDir, { recursive: true, force: true });
        const lastLine = r.stderr.trim().split(/\r?\n/).filter(Boolean).pop() || '';
        throw new Error(lastLine.replace(/^ValueError:\s*/, '') || 'ZIP extraction rejected.');
      }
      const parsed = JSON.parse(r.stdout || '{"count":0}');
      count = Number(parsed.count) || 0;
    }

    // Auto-detect entry file, language, and write .uade metadata + build.json
    detectAndWriteProjectMeta(targetDir, {
      name: projectName.trim(),
      template: 'zip-import',
      description: `Imported from ZIP archive (${count} files).`,
    });
    return { id, extractedFiles: count };
  } catch (err) {
    if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
    throw err;
  } finally {
    cleanupTempDir(tmpDir);
  }
}

export function detectAndWriteProjectMeta(
  targetDir: string,
  info: { name: string; template: string; description: string }
): { language: string; entryFile: string } {
  const metaDir = path.join(targetDir, '.uade');
  fs.mkdirSync(path.join(metaDir, 'artifacts'), { recursive: true });

  const allFiles: string[] = [];
  const skip = new Set(['.git', '.uade', 'node_modules', '__pycache__', '.vscode', '.idea']);
  const walk = (rel: string, depth: number) => {
    if (depth > 4 || allFiles.length > 400) return;
    const full = rel ? path.join(targetDir, rel) : targetDir;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(full, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      if (skip.has(e.name)) continue;
      const nextRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(nextRel, depth + 1);
      else if (e.isFile()) allFiles.push(nextRel);
    }
  };
  walk('', 0);

  // Detect common wrapping single root folder inside ZIPs (e.g. "my-app/index.html")
  const topSegments = new Set(allFiles.map((f) => f.split('/')[0]));
  const prefix =
    topSegments.size === 1 && allFiles.some((f) => f.includes('/'))
      ? `${[...topSegments][0]}/`
      : '';

  const pickBySuffix = (candidates: string[]): string | null => {
    for (const cand of candidates) {
      if (allFiles.includes(cand)) return cand;
      if (prefix && allFiles.includes(`${prefix}${cand}`)) return `${prefix}${cand}`;
    }
    return null;
  };

  const preferred = [
    'index.html',
    'public/index.html',
    'dist/index.html',
    'src/App.tsx',
    'src/main.tsx',
    'App.tsx',
    'src/index.ts',
    'index.ts',
    'main.ts',
    'src/index.js',
    'index.js',
    'app.js',
    'server.js',
    'main.py',
    'app.py',
    'src/main.py',
    'main.cpp',
    'src/main.cpp',
    'main.c',
    'src/main.c',
    'queries.sql',
    'schema.sql',
    'main.sh',
    'run.sh',
    'main.pl',
    'hello.s',
  ];

  let entryFile = pickBySuffix(preferred) || '';
  if (!entryFile) {
    const codeExts = new Set(['.html', '.tsx', '.jsx', '.ts', '.js', '.mjs', '.py', '.cpp', '.cc', '.c', '.s', '.sql', '.sh', '.pl']);
    entryFile =
      allFiles.find((f) => codeExts.has(path.extname(f).toLowerCase())) ||
      allFiles[0] ||
      '';
  }

  const ext = path.extname(entryFile).toLowerCase();
  const langMap: Record<string, string> = {
    '.c': 'C',
    '.h': 'C',
    '.cpp': 'C++',
    '.cc': 'C++',
    '.cxx': 'C++',
    '.s': 'Assembly',
    '.py': 'Python',
    '.js': 'JavaScript',
    '.mjs': 'JavaScript',
    '.cjs': 'JavaScript',
    '.ts': 'TypeScript',
    '.tsx': 'React / TSX',
    '.jsx': 'React / JSX',
    '.html': 'HTML/CSS',
    '.htm': 'HTML/CSS',
    '.css': 'HTML/CSS',
    '.sql': 'SQL',
    '.sh': 'Shell',
    '.bash': 'Shell',
    '.pl': 'Perl',
  };
  const language = langMap[ext] || (allFiles.includes('package.json') ? 'JavaScript' : 'Project');

  const metaPath = path.join(metaDir, 'project.json');
  if (!fs.existsSync(metaPath)) {
    fs.writeFileSync(
      metaPath,
      JSON.stringify(
        {
          name: info.name,
          language,
          template: info.template,
          description: info.description,
          entryFile,
          isScaffoldOnly: false,
        },
        null,
        2
      ),
      'utf8'
    );
  }
  const buildPath = path.join(metaDir, 'build.json');
  if (!fs.existsSync(buildPath)) {
    fs.writeFileSync(
      buildPath,
      JSON.stringify(
        {
          activeProfile: 'Default',
          profiles: [
            {
              name: 'Default',
              mode: 'debug',
              compilerFlags: '',
              linkerFlags: '',
              entryFile,
              buildSystem: 'auto',
              env: {},
              timeoutMs: 15000,
            },
          ],
        },
        null,
        2
      ),
      'utf8'
    );
  }
  return { language, entryFile };
}

export async function validateGitRemoteUrlAsync(rawUrl: string): Promise<string> {
  const check = await validateRemoteUrlAsync(rawUrl.trim(), { allowHttp: false });
  if (!check.valid || !check.parsed) {
    throw new Error(check.reason || 'Invalid Git remote URL.');
  }
  if (check.parsed.protocol !== 'https:') {
    throw new Error('Only HTTPS Git remote URLs are allowed.');
  }
  return check.parsed.toString();
}

export function validateGitRemoteUrl(rawUrl: string): string {
  const check = validateRemoteBuildUrl(rawUrl.trim());
  if (!check.valid || !check.parsed) {
    throw new Error(check.reason || 'Invalid Git remote URL.');
  }
  if (check.parsed.protocol !== 'https:') {
    throw new Error('Only HTTPS Git remote URLs are allowed.');
  }
  return check.parsed.toString();
}

/**
 * Executes git with an ephemeral askpass helper so user-supplied personal access
 * tokens stay in memory only and are never written to .git/config or logs.
 */
async function runGitWithToken(
  cwd: string,
  args: string[],
  token?: string,
  timeoutMs = 25000
) {
  const tmpDir = createIsolatedTempDir('git-auth-');
  const env: Record<string, string> = {
    GIT_TERMINAL_PROMPT: '0',
  };
  try {
    if (token && token.trim()) {
      const askpassPath = path.join(tmpDir, 'askpass.sh');
      fs.writeFileSync(
        askpassPath,
        '#!/bin/sh\ncase "$1" in\n  *Username*) printf "x-access-token\\n" ;;\n  *) printf "%s\\n" "$UADE_GIT_PASS" ;;\nesac\n',
        { mode: 0o700 }
      );
      env.GIT_ASKPASS = askpassPath;
      // Note: buildSandboxedEnv scrubs keys containing PASS/TOKEN/SECRET so pass via clean custom env var name
      env.UADE_GIT_PASS = token.trim();
    }
    const hardenedArgs = [
      '-c', 'http.followRedirects=false',
      '-c', 'protocol.allow=never',
      '-c', 'protocol.https.allow=always',
      ...args,
    ];
    return await runProcess('git', hardenedArgs, { cwd, env, timeoutMs });
  } finally {
    cleanupTempDir(tmpDir);
  }
}

export async function gitCloneRemote(
  projectName: string,
  remoteUrl: string,
  token?: string
): Promise<{ id: string; stdout: string; stderr: string; ok: boolean }> {
  const safeUrl = await validateGitRemoteUrlAsync(remoteUrl);
  const id = sanitizeId(projectName);
  const targetDir = resolveProjectDir(id);
  if (fs.existsSync(targetDir)) {
    throw new Error(`Project "${id}" already exists.`);
  }
  const r = await runGitWithToken(getActiveWorkspaceRoot(), ['clone', '--depth', '20', '--', safeUrl, id], token, 35000);
  if (r.exitCode !== 0) {
    if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
    return { id, ok: false, stdout: r.stdout, stderr: r.stderr || 'Git clone failed.' };
  }
  detectAndWriteProjectMeta(targetDir, {
    name: projectName.trim(),
    template: 'git-clone',
    description: `Cloned from ${new URL(safeUrl).host}${new URL(safeUrl).pathname}`,
  });
  return { id, ok: true, stdout: r.stdout, stderr: r.stderr };
}

export async function gitListRemotes(projectId: string) {
  const dir = resolveProjectDir(projectId);
  const r = await runProcess('git', ['remote', '-v'], { cwd: dir, timeoutMs: 4000 });
  if (r.exitCode !== 0) return [];
  const seen = new Set<string>();
  const remotes: { name: string; url: string }[] = [];
  for (const line of r.stdout.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 2 && !seen.has(parts[0])) {
      seen.add(parts[0]);
      // Strip embedded credentials if any
      let url = parts[1];
      try {
        const u = new URL(url);
        u.username = '';
        u.password = '';
        url = u.toString();
      } catch {
        // leave as-is
      }
      remotes.push({ name: parts[0], url });
    }
  }
  return remotes;
}

export async function gitPullPush(
  projectId: string,
  action: 'pull' | 'push',
  remote = 'origin',
  branch?: string,
  token?: string
) {
  const dir = resolveProjectDir(projectId);
  const safeRemote = /^[a-zA-Z0-9._-]+$/.test(remote) ? remote : 'origin';
  const args = branch && /^[a-zA-Z0-9._/-]+$/.test(branch) && !branch.includes('..')
    ? [action, safeRemote, branch]
    : [action, safeRemote];
  const r = await runGitWithToken(dir, args, token, 30000);
  return {
    ok: r.exitCode === 0,
    stdout: r.stdout,
    stderr: r.stderr,
    exitCode: r.exitCode,
  };
}

// In-memory Cloud Build Worker job queue (scoped by ownerUid)
interface OwnedCloudBuildJob {
  ownerUid: string;
  job: CloudBuildJob;
}
const cloudJobs = new Map<string, OwnedCloudBuildJob>();
const cloudAbortControllers = new Map<string, AbortController>();

export function listCloudBuildJobs(ownerUid?: string): CloudBuildJob[] {
  return [...cloudJobs.values()]
    .filter((entry) => !ownerUid || entry.ownerUid === ownerUid)
    .map((entry) => entry.job)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 30);
}

export function cancelCloudBuildJob(jobId: string, ownerUid?: string): boolean {
  const entry = cloudJobs.get(jobId);
  if (!entry) return false;
  if (ownerUid && entry.ownerUid !== ownerUid) return false;
  const ctrl = cloudAbortControllers.get(jobId);
  if (ctrl) ctrl.abort();
  entry.job.status = 'cancelled';
  entry.job.updatedAt = new Date().toISOString();
  entry.job.logs.push('Build cancelled by user.');
  return true;
}

export async function dispatchCloudBuild(params: {
  ownerUid: string;
  projectId: string;
  projectName: string;
  target: string;
  endpointUrl: string;
  bearerToken?: string;
}): Promise<CloudBuildJob> {
  const check = await validateRemoteUrlAsync(params.endpointUrl, { allowHttp: false });
  if (!check.valid || !check.parsed) {
    throw new Error(check.reason || 'Invalid remote build server URL.');
  }

  const jobId = crypto.randomUUID().slice(0, 10);
  const now = new Date().toISOString();
  const { buffer, filename, sha256 } = await createProjectZipBuffer(params.projectId);

  const job: CloudBuildJob = {
    id: jobId,
    projectId: params.projectId,
    projectName: params.projectName,
    target: params.target,
    endpointOrigin: check.parsed.origin,
    status: 'uploading',
    createdAt: now,
    updatedAt: now,
    archiveBytes: buffer.length,
    archiveSha256: sha256,
    logs: [
      `[${now.slice(11, 19)}] Packaged ${filename} (${buffer.length} bytes, sha256:${sha256.slice(0, 16)}...)`,
      `[${now.slice(11, 19)}] Target: ${params.target} -> ${check.parsed.origin}/v1/builds`,
    ],
  };

  cloudJobs.set(jobId, { ownerUid: params.ownerUid, job });
  const ctrl = new AbortController();
  cloudAbortControllers.set(jobId, ctrl);

  // Fire remote dispatch asynchronously with strict SSRF + manual redirect validation & timeout
  (async () => {
    const timer = setTimeout(() => ctrl.abort(), 30000);
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-UADE-Target': params.target,
        'X-UADE-Archive-SHA256': sha256,
      };
      if (params.bearerToken && params.bearerToken.trim()) {
        headers.Authorization = `Bearer ${params.bearerToken.trim()}`;
      }
      const res = await safeFetchWithRedirects(
        `${check.parsed!.origin}/v1/builds`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            jobId,
            projectId: params.projectId,
            target: params.target,
            filename,
            sha256,
            archiveBase64: buffer.toString('base64'),
          }),
          signal: ctrl.signal,
        },
        { allowHttp: false, maxRedirects: 2 }
      );
      const text = await res.text();
      if (!res.ok) {
        job.status = 'failed';
        job.error = `Remote worker returned HTTP ${res.status}`;
        job.logs.push(`HTTP ${res.status}: ${text.slice(0, 300)}`);
      } else {
        job.status = 'completed';
        job.logs.push(`Remote worker accepted build: ${text.slice(0, 300)}`);
        try {
          const parsed = JSON.parse(text);
          if (parsed.artifactName) job.artifactName = String(parsed.artifactName);
        } catch {
          // plain text response
        }
      }
    } catch (err: any) {
      if (job.status !== 'cancelled') {
        job.status = 'failed';
        job.error = err?.name === 'AbortError' ? 'Remote build request timed out (30s).' : err.message || 'Unreachable remote build server.';
        job.logs.push(`Error: ${job.error}`);
        job.logs.push('Local compilation remains available offline.');
      }
    } finally {
      clearTimeout(timer);
      job.updatedAt = new Date().toISOString();
      cloudAbortControllers.delete(jobId);
    }
  })();

  return job;
}
