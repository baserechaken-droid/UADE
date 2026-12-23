import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { assertInsideBase } from './sandbox.js';

export interface BackupFileRecord {
  relPath: string;
  sizeBytes: number;
  sha256: string;
}

export interface BackupManifest {
  version: 1;
  createdAt: string;
  sourceLabel: string;
  fileCount: number;
  totalBytes: number;
  files: BackupFileRecord[];
}

const SKIP_DIRS = new Set(['node_modules', '.git', '__pycache__', '.uade-tmp']);

function walkFiles(baseDir: string, currentRel = '', out: string[] = []): string[] {
  const fullDir = path.join(baseDir, currentRel);
  if (!fs.existsSync(fullDir)) return out;
  for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;
    const rel = currentRel ? path.posix.join(currentRel, entry.name) : entry.name;
    if (entry.isDirectory()) {
      walkFiles(baseDir, rel, out);
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function createWorkspaceBackup(sourceDir: string, backupRootDir: string, label = 'workspace'): BackupManifest {
  if (!fs.existsSync(sourceDir)) {
    throw new Error(`Backup source directory does not exist: ${label}`);
  }
  fs.mkdirSync(backupRootDir, { recursive: true });
  const dataDir = path.join(backupRootDir, 'data');
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const relFiles = walkFiles(sourceDir);
  const files: BackupFileRecord[] = [];
  let totalBytes = 0;

  for (const relPath of relFiles) {
    const srcPath = assertInsideBase(sourceDir, relPath);
    const dstPath = assertInsideBase(dataDir, relPath);
    const buf = fs.readFileSync(srcPath);
    fs.mkdirSync(path.dirname(dstPath), { recursive: true });
    fs.writeFileSync(dstPath, buf);
    files.push({
      relPath,
      sizeBytes: buf.length,
      sha256: sha256(buf),
    });
    totalBytes += buf.length;
  }

  const manifest: BackupManifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    sourceLabel: label,
    fileCount: files.length,
    totalBytes,
    files,
  };
  fs.writeFileSync(path.join(backupRootDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  return manifest;
}

export function verifyAndRestoreBackup(
  backupRootDir: string,
  targetDir: string
): { restoredFiles: number; totalBytes: number; verified: boolean } {
  const manifestPath = path.join(backupRootDir, 'manifest.json');
  const dataDir = path.join(backupRootDir, 'data');
  if (!fs.existsSync(manifestPath) || !fs.existsSync(dataDir)) {
    throw new Error('Backup is missing manifest.json or data directory.');
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as BackupManifest;
  if (manifest.version !== 1 || !Array.isArray(manifest.files)) {
    throw new Error('Unsupported backup manifest format.');
  }

  // Verify every file checksum before touching targetDir
  const staged: { relPath: string; buf: Buffer }[] = [];
  for (const record of manifest.files) {
    const srcPath = assertInsideBase(dataDir, record.relPath);
    if (!fs.existsSync(srcPath)) {
      throw new Error(`Backup integrity error: missing file ${record.relPath}`);
    }
    const buf = fs.readFileSync(srcPath);
    if (sha256(buf) !== record.sha256 || buf.length !== record.sizeBytes) {
      throw new Error(`Backup integrity error: checksum mismatch for ${record.relPath}`);
    }
    staged.push({ relPath: record.relPath, buf });
  }

  fs.mkdirSync(targetDir, { recursive: true });
  let totalBytes = 0;
  for (const item of staged) {
    const dstPath = assertInsideBase(targetDir, item.relPath);
    fs.mkdirSync(path.dirname(dstPath), { recursive: true });
    const tmp = `${dstPath}.restore-tmp-${process.pid}`;
    fs.writeFileSync(tmp, item.buf);
    fs.renameSync(tmp, dstPath);
    totalBytes += item.buf.length;
  }

  return { restoredFiles: staged.length, totalBytes, verified: true };
}
