import path from 'node:path';
import { createWorkspaceBackup, verifyAndRestoreBackup } from '../server/backup.js';

const cmd = process.argv[2] || 'backup';
const workspaceDir = path.resolve(process.cwd(), 'workspace');
const backupDir = path.resolve(process.argv[3] || path.join(process.cwd(), '.uade-state', 'backups', 'latest'));

if (cmd === 'backup') {
  const manifest = createWorkspaceBackup(workspaceDir, backupDir, 'workspace');
  console.log(JSON.stringify({ ok: true, action: 'backup', backupDir, fileCount: manifest.fileCount, totalBytes: manifest.totalBytes }));
} else if (cmd === 'restore') {
  const targetDir = path.resolve(process.argv[4] || workspaceDir);
  const res = verifyAndRestoreBackup(backupDir, targetDir);
  console.log(JSON.stringify({ ok: true, action: 'restore', targetDir, ...res }));
} else {
  console.error('Usage: tsx scripts/backup.ts <backup|restore> [backupDir] [targetDir]');
  process.exit(1);
}
