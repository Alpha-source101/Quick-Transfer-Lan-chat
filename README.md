# NetPulse — Quick Transfer (Temporary PIN Rooms)

A lightweight cross-device **Quick Transfer** app with a dark charcoal & emerald layout and first-letter monogram logos. Every room is **temporary** (`1h`, `6h`, or `24h` default, stored in UTC) and runs **100% on Firebase Firestore** (Spark free-plan compatible — **no Firebase Storage required**).

## How Rooms & Expiry Work

- **Join Room**: opens an existing, non-expired room by its 4–12 character PIN (missing or expired PINs are rejected by Firestore rules and cleaned up).
- **Create New Room**: generates a 6-digit PIN with temporary expiry (`1h`, `6h`, or `24h` default) using Firestore server timestamps and UTC `expiresAt`.
- **Real-Time Sync**: active rooms subscribe to `rooms/{pin}` and `rooms/{pin}/items` via Firestore `onSnapshot` so messages and files appear immediately on every open browser/device.
- **Firestore-Only File Transfers (No Storage Bucket)**:
  - Small files (up to **700 KB**; executable extensions blocked) are stored as compressed base64 chunks under `rooms/{pin}/items/{itemId}/chunks/{0..4}` (each chunk ≤ 240 KB, well below Firestore's 1 MB document limit).
  - Raster images larger than 700 KB are automatically compressed in the browser before uploading.
  - For larger files (videos, big PDFs, archives), paste a Google Drive or temporary `https://` file link right in chat — links render as clickable shortcuts.
- **Manual Delete & Expiry Cleanup**: deleting an item or room removes its Firestore documents and payload chunks. Expired rooms are blocked immediately by security rules and cleaned up when accessed (for unattended background purging, add a Firestore TTL policy on `expiresAt` or a scheduled Cloud Function in Firebase Console).

## Security Rules

- `firestore.rules` — denies `/rooms` listing, blocks reads/writes on expired rooms, validates field shapes/types/sizes, enforces `request.time` timestamps, caps expiry at 25 hours, caps Firestore-chunked files at 700 KB (max 5 chunks × 240 KB), and prevents orphaned chunks using `getAfter`/`existsAfter`.

> **Before broad public deployment**: review and tighten `firestore.rules` (for example, adding Firebase Authentication or App Check if you need stricter abuse protection beyond capability-code PINs).

## Local Development

```bash
npm install
npm run dev
```

## Unit Tests

```bash
npx tsx --test src/shared/metrics.test.ts src/shared/runtime.test.ts src/shared/quickTransfer.test.ts src/shared/fileChunks.test.ts
```

## Deploy Frontend on Netlify

`public/_redirects` (`/* /index.html 200`) and `netlify.toml` (`npm run build`, `publish = "dist"`) are already configured. Firebase client configuration lives in `firebase-applet-config.json`.
