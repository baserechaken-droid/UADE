import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  UADE_STATE_DIR,
  WORKSPACE_ROOT,
  getDirectorySizeBytes,
  getUserWorkspaceRoot,
} from './sandbox.js';
import { USER_WORKSPACE_QUOTA_BYTES, isValidUid } from './security.js';

export interface FeedbackItem {
  id: string;
  uid: string;
  category: 'bug' | 'feature' | 'performance' | 'other';
  message: string;
  route?: string;
  createdAt: string;
}

const FEEDBACK_FILE = path.join(UADE_STATE_DIR, 'feedback.json');
const MAX_FEEDBACK_ITEMS = 500;

export function readFeedbackItems(): FeedbackItem[] {
  try {
    if (!fs.existsSync(FEEDBACK_FILE)) return [];
    const parsed = JSON.parse(fs.readFileSync(FEEDBACK_FILE, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function appendFeedbackItem(input: {
  uid: string;
  category: string;
  message: string;
  route?: string;
}): FeedbackItem {
  const validCategories = new Set(['bug', 'feature', 'performance', 'other']);
  const category = (validCategories.has(input.category) ? input.category : 'other') as FeedbackItem['category'];
  const message = String(input.message || '').trim().slice(0, 2000);
  if (message.length < 5) {
    throw new Error('Please write at least 5 characters so we can act on your feedback.');
  }
  const item: FeedbackItem = {
    id: crypto.randomBytes(8).toString('hex'),
    uid: input.uid.slice(0, 128),
    category,
    message,
    route: input.route ? String(input.route).slice(0, 64) : undefined,
    createdAt: new Date().toISOString(),
  };
  fs.mkdirSync(UADE_STATE_DIR, { recursive: true });
  const existing = readFeedbackItems();
  existing.push(item);
  const trimmed = existing.slice(-MAX_FEEDBACK_ITEMS);
  fs.writeFileSync(FEEDBACK_FILE, JSON.stringify(trimmed, null, 2), 'utf8');
  return item;
}

export function collectUserDataExport(uid: string): {
  exportedAt: string;
  uid: string;
  quotaBytes: number;
  usedBytes: number;
  projects: { id: string; fileCount: number; files: { path: string; sizeBytes: number; content?: string }[] }[];
  feedbackCount: number;
} {
  const root = getUserWorkspaceRoot(uid);
  const projects: { id: string; fileCount: number; files: { path: string; sizeBytes: number; content?: string }[] }[] = [];
  const entries = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.'));

  let totalIncludedBytes = 0;
  const MAX_EXPORT_TEXT_BYTES = 10 * 1024 * 1024; // 10 MB inline export ceiling

  const walk = (dir: string, relBase: string, out: { path: string; sizeBytes: number; content?: string }[]) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git' || e.name === '__pycache__' || e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      const rel = relBase ? path.posix.join(relBase, e.name) : e.name;
      if (e.isDirectory()) {
        walk(full, rel, out);
      } else if (e.isFile()) {
        const st = fs.statSync(full);
        if (st.size <= 512 * 1024 && totalIncludedBytes + st.size <= MAX_EXPORT_TEXT_BYTES) {
          try {
            const content = fs.readFileSync(full, 'utf8');
            out.push({ path: rel, sizeBytes: st.size, content });
            totalIncludedBytes += st.size;
            continue;
          } catch {
            // binary file fallback below
          }
        }
        out.push({ path: rel, sizeBytes: st.size });
      }
    }
  };

  for (const dir of entries) {
    const files: { path: string; sizeBytes: number; content?: string }[] = [];
    walk(path.join(root, dir.name), '', files);
    projects.push({ id: dir.name, fileCount: files.length, files });
  }

  const feedbackCount = readFeedbackItems().filter((f) => f.uid === uid).length;
  return {
    exportedAt: new Date().toISOString(),
    uid,
    quotaBytes: USER_WORKSPACE_QUOTA_BYTES,
    usedBytes: getDirectorySizeBytes(root),
    projects,
    feedbackCount,
  };
}

export function deleteUserWorkspaceData(uid: string): { deletedBytes: number; deletedFeedback: number } {
  if (!isValidUid(uid)) throw new Error('Invalid user identifier.');
  const usersDir = path.resolve(WORKSPACE_ROOT, 'users');
  const root = path.resolve(usersDir, uid);
  let deletedBytes = 0;
  if (root.startsWith(usersDir + path.sep) && fs.existsSync(root)) {
    deletedBytes = getDirectorySizeBytes(root);
    fs.rmSync(root, { recursive: true, force: true });
  }

  const feedback = readFeedbackItems();
  const kept = feedback.filter((f) => f.uid !== uid);
  const deletedFeedback = feedback.length - kept.length;
  if (deletedFeedback > 0) {
    fs.mkdirSync(UADE_STATE_DIR, { recursive: true });
    fs.writeFileSync(FEEDBACK_FILE, JSON.stringify(kept, null, 2), 'utf8');
  }
  return { deletedBytes, deletedFeedback };
}

export function getQuotaAndCostSummary(uid?: string): {
  freeTierQuotaBytes: number;
  usedBytes: number;
  activeUserCount: number;
  totalWorkspaceBytes: number;
  estimatedMonthlyCostPerActiveUserUsd: number;
  costModelNote: string;
} {
  const usersDir = path.resolve(WORKSPACE_ROOT, 'users');
  let activeUserCount = 0;
  let totalWorkspaceBytes = 0;
  if (fs.existsSync(usersDir)) {
    const dirs = fs.readdirSync(usersDir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.'));
    activeUserCount = dirs.length;
    totalWorkspaceBytes = getDirectorySizeBytes(usersDir);
  }
  const usedBytes = uid && isValidUid(uid) ? getDirectorySizeBytes(getUserWorkspaceRoot(uid)) : 0;
  // Transparent free-tier / commodity Cloud Run estimate per active user
  const avgGb = Math.max(0.005, (usedBytes || 5 * 1024 * 1024) / (1024 ** 3));
  const estStorageUsd = avgGb * 0.1; // ~$0.10/GB-mo standard SSD
  const estComputeUsd = 0.02; // conservative scale-to-zero free-tier marginal compute
  const estimatedMonthlyCostPerActiveUserUsd = Number((estStorageUsd + estComputeUsd).toFixed(4));

  return {
    freeTierQuotaBytes: USER_WORKSPACE_QUOTA_BYTES,
    usedBytes,
    activeUserCount,
    totalWorkspaceBytes,
    estimatedMonthlyCostPerActiveUserUsd,
    costModelNote:
      'Estimate assumes free-tier Firebase Auth/Firestore plus scale-to-zero container hosting (~50 MB storage quota cap per user). Actual cost is $0 within free-tier limits.',
  };
}
