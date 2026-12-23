# UADE Security Specification (Firestore Rules — Phase 0 TDD)

## 1. Data Invariants
1. **Default Deny**: Any path not explicitly matched is denied for all reads and writes.
2. **Owner-Only Access**: A signed-in user may only read, create, update, or delete records under `/users/{userId}` when `request.auth.uid == userId`.
3. **PII Isolation**: User email addresses and verification state live exclusively in `/users/{userId}/private/profile`, never in `/users/{userId}` or public collections.
4. **No Self-Assigned Privileges**: Clients can only create `/users/{userId}` with `role == 'user'` and `/users/{userId}/private/profile` with `plan == 'free'`. Clients cannot write to `/admins/{adminUid}`.
5. **Verified Email for Writes**: All write operations require `request.auth.token.email_verified == true`.
6. **Immutable Identity & Timestamps**: `uid`, `ownerId`, `projectId`, and `createdAt` cannot change on update; `createdAt` on create and `updatedAt` on create/update must equal `request.time`.
7. **Strict Schema & Bounds**: Every document enforces `keys().hasAll(...)` and `keys().hasOnly(...)` on create, `affectedKeys().hasOnly(...)` on update, and explicit `.size()` checks on every string field.
8. **Path Variable Hardening**: Every single-document operation validates document IDs with `isValidId()` (`^[a-zA-Z0-9_\\-]+$`, max 128 chars; `^[a-z0-9._-]+$`, max 80 chars for projects).
9. **Master Gate**: Accessing `/users/{userId}/projects/{projectId}` requires the parent `/users/{userId}` profile document to exist and belong to the caller (on single-doc writes).
10. **Secure List Queries**: `allow list` on `/users/{userId}/projects` strictly evaluates `resource.data.ownerId == request.auth.uid` and `userId == request.auth.uid`. Blanket `allow list` on `/users`, `/users/{userId}/private`, and `/admins` is forbidden.

## 2. The "Dirty Dozen" Attack Payloads (All Must Be Denied)
1. **Unauthenticated read**: GET `/users/alice` with `auth == null` -> DENIED.
2. **Cross-user profile read**: GET `/users/bob` as `alice` -> DENIED.
3. **Cross-user PII leak**: GET `/users/bob/private/profile` as `alice` -> DENIED.
4. **Self-assigned admin role**: CREATE `/users/alice` with `{ role: 'admin', ... }` -> DENIED.
5. **Shadow field injection**: CREATE `/users/alice` with extra ghost key `{ isVerified: true }` -> DENIED.
6. **Unverified email write**: CREATE `/users/alice` with `token.email_verified == false` -> DENIED.
7. **Owner spoofing**: CREATE `/users/alice/projects/p1` with `{ ownerId: 'bob', ... }` -> DENIED.
8. **Admin spoofing via unverified email**: GET `/admins/alice` with `email: 'baserechaken@gmail.com', email_verified: false` -> DENIED.
9. **Self-write to admins**: CREATE `/admins/alice` as `alice` -> DENIED.
10. **Immutable field tampering**: UPDATE `/users/alice/projects/p1` changing `ownerId` or `createdAt` -> DENIED.
11. **Value poisoning / oversized string**: CREATE `/users/alice/projects/p1` with 500-char `name` or 200-char `projectId` -> DENIED.
12. **Blanket list scraping**: LIST `/users` or LIST `/users/bob/projects` as `alice` -> DENIED.
