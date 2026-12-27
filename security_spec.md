# Quick Transfer — Firestore Security Spec (Phase 0, Spark / Firestore-Only)

## 1. Data Invariants

1. **No Room Enumeration**: Listing `/rooms` is strictly forbidden; callers must know the exact 4–12 uppercase alphanumeric PIN to `get` `/rooms/{pin}`.
2. **Temporary Expiry Only**: `expiryPreset` is restricted to `'1h' | '6h' | '24h'`, and `expiresAt` must be strictly in the future and `<= request.time + 25h`. Expired rooms reject `get`, `update`, item `read`/`create`, and chunk `read`/`create`.
3. **Server Timestamps**: `createdAt` and `updatedAt` must equal `request.time`. On updates, `pin` and `createdAt` are immutable.
4. **Master Gate on Subcollections**: Items under `/rooms/{pin}/items/{itemId}` and chunks under `/rooms/{pin}/items/{itemId}/chunks/{chunkId}` require the parent room to exist and have `expiresAt > request.time` on `get`, `list`, and `create`.
5. **Immutable Items & Chunks**: Once created, items and chunks cannot be updated (`allow update: if false;`), only deleted.
6. **Strict Schema & Size Bounds (No Firebase Storage)**:
   - `storageMode == 'firestore'`: `size` is `1..716800` bytes (700 KB max), `chunkCount` is `1..5`, `url == ''`.
   - `storageMode == 'link'`: `size >= 0`, `chunkCount == 0`, `url` matches `^https://.*` (8..2048 chars).
   - Chunks: `chunkId` matches `^[0-4]$`, `index` matches `int` equal to `chunkId`, `data` is `1..240000` chars (well under Firestore's 1 MB doc limit), and `getAfter` confirms the parent item is `kind == 'file'`, `storageMode == 'firestore'`, and `index < chunkCount`.

## 2. The "Dirty Dozen" Attack Payloads (All Must Return `PERMISSION_DENIED`)

1. `LIST /rooms` (scraping/enumerating all active room PINs).
2. `CREATE /rooms/abc` (invalid lowercase / too-short PIN).
3. `CREATE /rooms/123456` with `expiryPreset: "never"` (permanent room bypass).
4. `CREATE /rooms/123456` with `expiresAt: request.time + 365 days` (excessive TTL).
5. `CREATE /rooms/123456` with `createdAt: "2020-01-01T00:00:00Z"` (spoofed client timestamp).
6. `CREATE /rooms/123456` with ghost field `{ isAdmin: true }` (shadow field injection).
7. `UPDATE /rooms/123456` changing `pin` or `createdAt` (immutable field tampering).
8. `GET /rooms/EXPIRED1` where `expiresAt <= request.time` (reading expired room).
9. `CREATE /rooms/EXPIRED1/items/i1` (writing item into expired or nonexistent room).
10. `CREATE /rooms/123456/items/i2` with `kind: "file"`, `storageMode: "firestore"`, and `size: 900000` (exceeds 700 KB limit).
11. `CREATE /rooms/123456/items/i3` with `kind: "file"`, `storageMode: "link"`, and `url: "javascript:alert(1)"` (XSS URL injection).
12. `CREATE /rooms/123456/items/i4/chunks/5` with `data.length === 300000` (oversized/out-of-bounds chunk injection or orphaned chunk without matching item).
