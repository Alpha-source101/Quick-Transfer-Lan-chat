# TRANSFER

I made TRANSFER, a simple lightweight web to send text and files between mobile and laptop using a room PIN — zero-latency opening when WhatsApp is stuck.

**Live:** https://quick-lan-chat.vercel.app

<img src="https://github.com/Alpha-source101/Quick-Transfer-Lan-chat/blob/75d0534148be0636d0d3be4db0293c2b4132120e/screenshot.png?raw=true" alt="TRANSFER preview" width="800" />

## How I Made It

Built with React, Vite, and TypeScript using a dark charcoal and emerald UI with first-letter monogram logos. Instead of waiting on Firebase Storage billing, rooms sync through **Firebase Firestore** on the Spark free plan:
- **Join Room & Create New Room**: 4–12 character PINs (6-digit default on create) with temporary UTC expiry (`1h`, `6h`, `24h` default) and manual delete.
- **Firestore-Only Transfers**: files up to **700 KB** are split into compressed base64 chunks under `rooms/{pin}/items/{itemId}/chunks/{0..4}` (≤ 240 KB each; large raster images auto-compress, and bigger files use clickable `https://` links).
- **Cleanup & Security**: `firestore.rules` blocks `/rooms` listing and expired room access, enforces field/size checks and 25-hour expiry caps, and cleans up chunks on delete (add a Firestore TTL policy on `expiresAt` for unattended purging).

## How to Use

1. Open https://quick-lan-chat.vercel.app on your first device.
2. Create a room with an expiry window and copy the PIN or room link.
3. Join on another browser/device to view, download, or delete items.
4. Run locally with `npm install && npm run dev`, or test with `npx tsx --test src/shared/metrics.test.ts src/shared/runtime.test.ts src/shared/quickTransfer.test.ts src/shared/fileChunks.test.ts`.
5. Deploy frontend via `netlify.toml` / `public/_redirects` (or Vercel) with `firebase-applet-config.json` configured; tighten auth/App Check rules before broad public use.

## Key Parts & Components

- **Frontend UI & Room View**: PIN room switcher, monogram badges, media/file previews, copy/delete actions, and expiry controls.
- **Chunking & Sync Layer**: `src/shared/fileChunks.ts`, `src/shared/quickTransfer.ts`, `src/shared/runtime.ts`, and `src/shared/metrics.ts`.
- **Database Rules & Config**: `firestore.rules`, `firebase-applet-config.json`, `netlify.toml`, and `public/_redirects`.
