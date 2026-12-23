import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createWorkspaceBackup, verifyAndRestoreBackup } from '../server/backup.js';
import {
  appendFeedbackItem,
  collectUserDataExport,
  deleteUserWorkspaceData,
  getQuotaAndCostSummary,
} from '../server/account.js';
import { getRecentIssueLogs, logEvent } from '../server/logger.js';
import { getUserWorkspaceRoot } from '../server/sandbox.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('backup and restore round-trips files and verifies SHA-256 integrity', () => {
  const src = makeTempDir('uade-bk-src-');
  const bk = makeTempDir('uade-bk-out-');
  const dst = makeTempDir('uade-bk-dst-');
  try {
    fs.mkdirSync(path.join(src, 'demo'), { recursive: true });
    fs.writeFileSync(path.join(src, 'demo', 'main.py'), 'print("hello")\n', 'utf8');
    fs.writeFileSync(path.join(src, 'demo', 'notes.txt'), 'line 1\nline 2\n', 'utf8');

    const manifest = createWorkspaceBackup(src, bk, 'test-src');
    assert.equal(manifest.fileCount, 2);

    const restored = verifyAndRestoreBackup(bk, dst);
    assert.equal(restored.verified, true);
    assert.equal(restored.restoredFiles, 2);
    assert.equal(fs.readFileSync(path.join(dst, 'demo', 'main.py'), 'utf8'), 'print("hello")\n');

    // Tamper test: mutating a backup file must fail checksum verification
    fs.writeFileSync(path.join(bk, 'data', 'demo', 'main.py'), 'print("tampered")\n', 'utf8');
    assert.throws(() => verifyAndRestoreBackup(bk, dst), /checksum mismatch/i);
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(bk, { recursive: true, force: true });
    fs.rmSync(dst, { recursive: true, force: true });
  }
});

test('structured logger redacts sensitive fields and stores recent issues', () => {
  logEvent('error', 'unit_test_failure', {
    message: 'Simulated failure',
    meta: {
      token: 'secret-token-value',
      password: 'my-password',
      email: 'user@example.com',
      status: 500,
    },
  });
  const recent = getRecentIssueLogs(5);
  const hit = recent.find((e) => e.event === 'unit_test_failure');
  assert.ok(hit, 'expected error event in recent issue buffer');
  assert.equal(hit.meta?.token, '[redacted]');
  assert.equal(hit.meta?.password, '[redacted]');
  assert.equal(hit.meta?.email, '[redacted]');
  assert.equal(hit.meta?.status, 500);
});

test('account export, feedback validation, quota estimate, and deletion work cleanly', () => {
  const testUid = 'test-uid-launch-check-9999';
  const root = getUserWorkspaceRoot(testUid);
  try {
    const pdir = path.join(root, 'sample-app');
    fs.mkdirSync(pdir, { recursive: true });
    fs.writeFileSync(path.join(pdir, 'app.js'), 'console.log(42);\n', 'utf8');

    const exp = collectUserDataExport(testUid);
    assert.equal(exp.uid, testUid);
    assert.equal(exp.projects.length, 1);
    assert.equal(exp.projects[0].files[0].content, 'console.log(42);\n');

    assert.throws(() => appendFeedbackItem({ uid: testUid, category: 'bug', message: 'hi' }), /5 characters/i);
    const fb = appendFeedbackItem({ uid: testUid, category: 'bug', message: 'Unit test bug report message' });
    assert.equal(fb.category, 'bug');

    const quota = getQuotaAndCostSummary(testUid);
    assert.ok(quota.freeTierQuotaBytes >= 50 * 1024 * 1024);
    assert.ok(quota.estimatedMonthlyCostPerActiveUserUsd >= 0);

    const del = deleteUserWorkspaceData(testUid);
    assert.ok(del.deletedBytes > 0);
    assert.ok(del.deletedFeedback >= 1);
    assert.equal(fs.existsSync(root), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
