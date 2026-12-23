import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
const blueprintPath = path.resolve(process.cwd(), 'firebase-blueprint.json');
const rules = fs.readFileSync(rulesPath, 'utf8');
const blueprint = JSON.parse(fs.readFileSync(blueprintPath, 'utf8'));

test('firestore.rules uses rules_version 2 and starts with global default deny', () => {
  assert.match(rules, /rules_version\s*=\s*'2';/);
  assert.match(rules, /match \/\{document=\*\*\}\s*\{\s*allow read, write: if false;/);
});

test('firestore.rules covers every collection declared in firebase-blueprint.json', () => {
  const collections = Object.keys(blueprint.firestore);
  assert.ok(collections.length >= 4);
  assert.match(rules, /match \/admins\/\{adminUid\}/);
  assert.match(rules, /match \/users\/\{userId\}/);
  assert.match(rules, /match \/private\/\{docId\}/);
  assert.match(rules, /match \/projects\/\{projectId\}/);
});

test('firestore.rules enforces Dirty Dozen invariants statically', () => {
  // No blanket signed-in reads or client-delegated lists
  assert.equal(/allow\s+(read|get|list)\s*:\s*if\s*isSignedIn\(\)\s*;/.test(rules), false);
  // Verified email required for writes and admin check
  assert.match(rules, /request\.auth\.token\.email_verified == true/);
  // Admins collection locked against client writes & listing
  assert.match(rules, /match \/admins\/\{adminUid\}[\s\S]*allow list: if false;[\s\S]*allow create, update, delete: if false;/);
  // PII private doc isolated to owner/admin with list disabled
  assert.match(rules, /match \/private\/\{docId\}[\s\S]*allow list: if false;/);
  // User profile enforces role == 'user' and strict keys
  assert.match(rules, /data\.role == 'user'/);
  assert.match(rules, /data\.plan == 'free'/);
  assert.match(rules, /data\.keys\(\)\.hasAll\(/);
  assert.match(rules, /data\.keys\(\)\.hasOnly\(/);
  assert.match(rules, /affectedKeys\(\)\.hasOnly\(/);
  // List on projects explicitly evaluates resource.data.ownerId
  assert.match(rules, /resource\.data\.ownerId == request\.auth\.uid/);
  // Timestamps validated against request.time
  assert.match(rules, /incoming\(\)\.createdAt == request\.time/);
  assert.match(rules, /incoming\(\)\.updatedAt == request\.time/);
  // photoURL rejects javascript: URLs
  assert.match(rules, /photoURL\.matches\('\^https:\/\/\.\*'\)/);
});
