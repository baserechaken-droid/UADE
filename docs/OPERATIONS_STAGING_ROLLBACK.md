# Operations, Staging, Backup & Rollback Guide

## 1. Health & Readiness Endpoints
- **Liveness**: `GET /healthz` → `{ "ok": true, "uptimeSec": ... }`
- **Readiness**: `GET /readyz` → verifies `workspace/` and `.uade-state/` are writable and reports free RAM.
- **Legacy health**: `GET /api/health` → `{ "ok": true }`

## 2. Structured Logging & Monitoring (Zero Paid Services)
- All `/api/*` requests and server errors emit single-line JSON logs to stdout/stderr (`ts`, `level`, `event`, `reqId`, redacted `meta`).
- Tokens, passwords, cookies, authorization headers, secrets, and email fields are automatically redacted.
- Admins can view the latest 40 warning/error events and feedback items inside **Settings → Admin controls & monitoring** (`GET /api/admin/overview`).

## 3. Backups & Integrity-Verified Restore
- Create a SHA-256 verified backup:
  ```bash
  npm run backup backup .uade-state/backups/$(date +%Y%m%d)
  ```
- Verify checksums and restore atomically:
  ```bash
  npm run backup restore .uade-state/backups/<snapshot> ./workspace
  ```
- Automated restore and tamper-detection tests live in `tests/reliability_and_launch.test.ts`.

## 4. Staging Environment
- Run staging with a separate Firebase project ID (`firebase-applet-config.json`), separate `APP_URL`, and `NODE_ENV=production`.
- Execute `npm ci && npm run lint && npx eslint firestore.rules && npm test && npm run build` before promoting any commit.

## 5. Rollback Procedure
1. Identify the last known-good Git commit or container revision.
2. Revert or redeploy that revision immediately.
3. Confirm `GET /healthz` and `GET /readyz` return `200 OK`.
4. If workspace files were affected, run `npm run backup restore` from the latest verified snapshot before reopening traffic.
