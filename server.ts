import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import multer from 'multer';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';

const ROOMS_DATA_DIR = path.join(__dirname, 'data', 'rooms');
const ROOMS_UPLOAD_DIR = path.join(__dirname, 'uploads', 'rooms');

fs.mkdirSync(ROOMS_DATA_DIR, { recursive: true });
fs.mkdirSync(ROOMS_UPLOAD_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// Types & Pure Helpers (mirrors cloudflare-worker/worker.js)
// ---------------------------------------------------------------------------

type ExpiryPreset = '1h' | '6h' | '24h';
type TransferCategory = 'pdf' | 'image' | 'video' | 'audio' | 'document';

interface StoredFileMeta {
  id: string;
  name: string;
  size: number;
  mimeType: string;
  sha256: string;
  category: TransferCategory;
  url: string;
}

interface StoredItem {
  id: string;
  pin: string;
  kind: 'text' | 'file';
  senderDeviceId: string;
  senderLabel: string;
  text?: string;
  file?: StoredFileMeta;
  createdAt: string; // UTC ISO-8601
}

interface StoredRoomMeta {
  pin: string;
  name: string;
  createdAt: string; // UTC ISO-8601
  updatedAt: string; // UTC ISO-8601
  expiresAt: string; // UTC ISO-8601
  expiryPreset: ExpiryPreset;
  pinned?: boolean;
}

interface StoredRoom extends StoredRoomMeta {
  items: StoredItem[];
}

interface StoredFileRecord {
  id: string;
  pin: string;
  storedName: string;
  originalName: string;
  mimeType: string;
  size: number;
  sha256: string;
}

const EXPIRY_MS: Record<ExpiryPreset, number> = {
  '1h': 60 * 60 * 1000,
  '6h': 6 * 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
};

const MAX_FILE_BYTES = 25 * 1024 * 1024;
const BLOCKED_EXTENSIONS = new Set([
  '.exe',
  '.msi',
  '.bat',
  '.cmd',
  '.sh',
  '.ps1',
  '.scr',
  '.com',
  '.pif',
  '.vbs',
  '.dll',
]);

const EXT_MIME_MAP: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.opus': 'audio/opus',
  '.flac': 'audio/flac',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.zip': 'application/zip',
  '.rar': 'application/vnd.rar',
  '.7z': 'application/x-7z-compressed',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const FORCE_ATTACHMENT_MIMES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'text/javascript',
  'application/javascript',
  'application/x-javascript',
]);

function normalizePin(raw: unknown): string {
  return String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 12);
}

function generatePin(): string {
  return String(crypto.randomInt(100000, 1000000));
}

function isExpiryPreset(val: unknown): val is ExpiryPreset {
  return val === '1h' || val === '6h' || val === '24h';
}

function toUtcIso(ms = Date.now()): string {
  return new Date(ms).toISOString();
}

function computeExpiresAtIso(preset: ExpiryPreset, nowMs = Date.now()): string {
  return new Date(nowMs + EXPIRY_MS[preset]).toISOString();
}

function parseUtcMs(val: unknown): number {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim()) {
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return NaN;
}

function isMetaExpired(meta: Partial<StoredRoomMeta> | null, nowMs = Date.now()): boolean {
  const expiresMs = parseUtcMs(meta?.expiresAt);
  if (!Number.isFinite(expiresMs)) return true;
  return nowMs >= expiresMs;
}

function sanitizeDisplayName(name: string): string {
  return path.basename(name || 'file').replace(/[^\w.\- ()]/g, '_').slice(0, 120) || 'file';
}

function inferMimeType(name: string, providedMime?: string): string {
  const clean = (providedMime || '').split(';')[0].trim().toLowerCase();
  if (clean && clean !== 'application/octet-stream') return clean;
  const ext = path.extname(name || '').toLowerCase();
  return EXT_MIME_MAP[ext] || clean || 'application/octet-stream';
}

function classifyCategory(mimeType: string, name: string): TransferCategory {
  const lm = (mimeType || '').toLowerCase();
  const ln = (name || '').toLowerCase();
  if (lm === 'application/pdf' || /\.pdf$/.test(ln)) return 'pdf';
  if (lm.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|heic|heif|avif)$/.test(ln)) return 'image';
  if (lm.startsWith('audio/') || /\.(mp3|wav|ogg|m4a|opus|aac|flac)$/.test(ln)) return 'audio';
  if (lm.startsWith('video/') || /\.(mp4|webm|mov|mkv|avi|m4v)$/.test(ln)) return 'video';
  return 'document';
}

// ---------------------------------------------------------------------------
// Per-Room Folder Storage (`data/rooms/<PIN>/` + `uploads/rooms/<PIN>/`)
// ---------------------------------------------------------------------------

function safeJoin(base: string, ...segments: string[]): string | null {
  const target = path.resolve(base, ...segments);
  return target.startsWith(base + path.sep) ? target : null;
}

function getRoomDataDir(pin: string): string | null {
  return safeJoin(ROOMS_DATA_DIR, pin);
}

function getRoomUploadDir(pin: string): string | null {
  return safeJoin(ROOMS_UPLOAD_DIR, pin);
}

function atomicWriteJson(filePath: string, data: unknown): void {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function writeRoom(room: StoredRoom): void {
  const dir = getRoomDataDir(room.pin);
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  const meta: StoredRoomMeta = {
    pin: room.pin,
    name: room.name,
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
    expiresAt: room.expiresAt,
    expiryPreset: room.expiryPreset,
    pinned: Boolean(room.pinned),
  };
  atomicWriteJson(path.join(dir, 'meta.json'), meta);
  atomicWriteJson(path.join(dir, 'messages.json'), room.items);
}

function purgeRoomFolder(pin: string): boolean {
  let existed = false;
  const dataDir = getRoomDataDir(pin);
  const uploadDir = getRoomUploadDir(pin);
  if (dataDir && fs.existsSync(dataDir)) {
    fs.rmSync(dataDir, { recursive: true, force: true });
    existed = true;
  }
  if (uploadDir && fs.existsSync(uploadDir)) {
    fs.rmSync(uploadDir, { recursive: true, force: true });
    existed = true;
  }
  return existed;
}

function readRoomMeta(pin: string): StoredRoomMeta | null {
  const dir = getRoomDataDir(pin);
  if (!dir) return null;
  const metaPath = path.join(dir, 'meta.json');
  if (!fs.existsSync(metaPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(metaPath, 'utf8')) as StoredRoomMeta;
  } catch {
    return null;
  }
}

function getActiveRoom(rawPin: unknown): StoredRoom | null {
  const pin = normalizePin(rawPin);
  if (!pin || pin.length < 4) return null;
  const meta = readRoomMeta(pin);
  if (!meta) return null;
  if (isMetaExpired(meta)) {
    purgeRoomFolder(pin);
    return null;
  }
  const dir = getRoomDataDir(pin)!;
  const msgPath = path.join(dir, 'messages.json');
  let items: StoredItem[] = [];
  if (fs.existsSync(msgPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(msgPath, 'utf8'));
      if (Array.isArray(parsed)) items = parsed as StoredItem[];
    } catch {
      items = [];
    }
  }
  return {
    ...meta,
    createdAt: toUtcIso(parseUtcMs(meta.createdAt)),
    updatedAt: toUtcIso(parseUtcMs(meta.updatedAt)),
    expiresAt: toUtcIso(parseUtcMs(meta.expiresAt)),
    items,
  };
}

function purgeExpiredRooms(): number {
  const pins = new Set<string>();
  for (const base of [ROOMS_DATA_DIR, ROOMS_UPLOAD_DIR]) {
    if (!fs.existsSync(base)) continue;
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      if (entry.isDirectory()) pins.add(entry.name);
    }
  }
  let removed = 0;
  for (const pin of pins) {
    const meta = readRoomMeta(pin);
    if (!meta || isMetaExpired(meta)) {
      purgeRoomFolder(pin);
      removed += 1;
    }
  }
  return removed;
}

function saveUploadedBuffer(pin: string, rawName: string, providedMime: string, buffer: Buffer): StoredFileMeta {
  if (!buffer || buffer.length === 0) {
    throw Object.assign(new Error('Selected file is empty.'), { statusCode: 400 });
  }
  if (buffer.length > MAX_FILE_BYTES) {
    throw Object.assign(new Error('File exceeds the 25 MB limit.'), { statusCode: 413 });
  }
  const safeOrig = sanitizeDisplayName(rawName);
  const ext = path.extname(safeOrig).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 12).toLowerCase();
  if (BLOCKED_EXTENSIONS.has(ext)) {
    throw Object.assign(new Error('Executable files are blocked for safety.'), { statusCode: 400 });
  }
  const roomDataDir = getRoomDataDir(pin);
  const roomUploadDir = getRoomUploadDir(pin);
  if (!roomDataDir || !roomUploadDir) {
    throw Object.assign(new Error('Invalid room path.'), { statusCode: 400 });
  }
  const filesMetaDir = path.join(roomDataDir, 'files');
  fs.mkdirSync(filesMetaDir, { recursive: true });
  fs.mkdirSync(roomUploadDir, { recursive: true });

  const id = crypto.randomBytes(8).toString('hex');
  const storedName = `${id}${ext}`;
  const destPath = safeJoin(roomUploadDir, storedName);
  if (!destPath) {
    throw Object.assign(new Error('Invalid upload path.'), { statusCode: 400 });
  }
  fs.writeFileSync(destPath, buffer);

  const mimeType = inferMimeType(safeOrig, providedMime);
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const record: StoredFileRecord = {
    id,
    pin,
    storedName,
    originalName: safeOrig,
    mimeType,
    size: buffer.length,
    sha256,
  };
  atomicWriteJson(path.join(filesMetaDir, `${id}.json`), record);

  return {
    id,
    name: safeOrig,
    size: buffer.length,
    mimeType,
    sha256,
    category: classifyCategory(mimeType, safeOrig),
    url: `/api/files/${pin}/${id}`,
  };
}

function removeSingleFileInRoom(pin: string, fileId: string): void {
  const roomDataDir = getRoomDataDir(pin);
  const roomUploadDir = getRoomUploadDir(pin);
  if (!roomDataDir || !roomUploadDir) return;
  const metaPath = safeJoin(roomDataDir, 'files', `${fileId}.json`);
  if (!metaPath || !fs.existsSync(metaPath)) return;
  try {
    const rec = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as StoredFileRecord;
    const blobPath = safeJoin(roomUploadDir, rec.storedName);
    if (blobPath && fs.existsSync(blobPath)) fs.unlinkSync(blobPath);
  } catch {
    // ignore corrupt meta
  }
  try {
    fs.unlinkSync(metaPath);
  } catch {
    // ignore
  }
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_BYTES },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (BLOCKED_EXTENSIONS.has(ext)) {
      cb(new Error('Executable files are blocked for safety.'));
      return;
    }
    cb(null, true);
  },
});

// ---------------------------------------------------------------------------
// Express App
// ---------------------------------------------------------------------------

async function startServer() {
  purgeExpiredRooms();
  setInterval(purgeExpiredRooms, 60_000).unref();

  const app = express();

  app.use((req, res, next) => {
    if (req.path.startsWith('/api/')) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
    }
    next();
  });

  app.use(express.json({ limit: '2mb' }));

  app.get('/api/health', (_req, res) => {
    purgeExpiredRooms();
    res.json({
      ok: true,
      mode: 'quick-transfer-temp',
      storage: 'local-disk-per-room',
      expiryPresets: ['1h', '6h', '24h'],
    });
  });

  // Create a new temporary room
  app.post('/api/rooms', (req, res) => {
    purgeExpiredRooms();
    const body = (req.body || {}) as { pin?: string; name?: string; expiryPreset?: string };
    if (body.expiryPreset !== undefined && !isExpiryPreset(body.expiryPreset)) {
      res.status(400).json({ error: 'Expiry must be 1h, 6h, or 24h.' });
      return;
    }

    let pin = normalizePin(body.pin);
    if (!pin) {
      pin = generatePin();
      while (getActiveRoom(pin)) pin = generatePin();
    } else if (pin.length < 4) {
      res.status(400).json({ error: 'PIN must be at least 4 letters or digits.' });
      return;
    }

    const existing = getActiveRoom(pin);
    if (existing) {
      res.json({ room: existing, created: false });
      return;
    }

    const preset: ExpiryPreset = isExpiryPreset(body.expiryPreset) ? body.expiryPreset : '24h';
    const nowMs = Date.now();
    const room: StoredRoom = {
      pin,
      name: String(body.name || '').trim().slice(0, 40) || `Room ${pin}`,
      createdAt: toUtcIso(nowMs),
      updatedAt: toUtcIso(nowMs),
      expiresAt: computeExpiresAtIso(preset, nowMs),
      expiryPreset: preset,
      pinned: false,
      items: [],
    };
    writeRoom(room);
    res.status(201).json({ room, created: true });
  });

  // Fetch active room by PIN (rejects & deletes expired rooms)
  app.get('/api/rooms/:pin', (req, res) => {
    const room = getActiveRoom(req.params.pin);
    if (!room) {
      res.status(404).json({ error: 'Room not found or expired.' });
      return;
    }
    res.json({ room });
  });

  // Update room name / temporary auto-expiry / pinned
  app.patch('/api/rooms/:pin', (req, res) => {
    const room = getActiveRoom(req.params.pin);
    if (!room) {
      res.status(404).json({ error: 'Room not found or expired.' });
      return;
    }
    const body = (req.body || {}) as { name?: string; expiryPreset?: string; pinned?: boolean };
    if (body.expiryPreset !== undefined && !isExpiryPreset(body.expiryPreset)) {
      res.status(400).json({ error: 'Expiry must be 1h, 6h, or 24h.' });
      return;
    }
    if (typeof body.name === 'string' && body.name.trim()) {
      room.name = body.name.trim().slice(0, 40);
    }
    if (isExpiryPreset(body.expiryPreset)) {
      room.expiryPreset = body.expiryPreset;
      room.expiresAt = computeExpiresAtIso(body.expiryPreset, Date.now());
    }
    if (typeof body.pinned === 'boolean') {
      room.pinned = body.pinned;
    }
    room.updatedAt = toUtcIso();
    writeRoom(room);
    res.json({ room });
  });

  // Delete entire room folder (metadata + messages + all files)
  app.delete('/api/rooms/:pin', (req, res) => {
    const pin = normalizePin(req.params.pin);
    purgeRoomFolder(pin);
    res.json({ ok: true });
  });

  // Send text snippet
  app.post('/api/rooms/:pin/text', (req, res) => {
    const room = getActiveRoom(req.params.pin);
    if (!room) {
      res.status(404).json({ error: 'Room not found or expired.' });
      return;
    }
    const body = (req.body || {}) as { text?: string; senderDeviceId?: string; senderLabel?: string };
    const text = String(body.text || '').trim().slice(0, 20000);
    if (!text) {
      res.status(400).json({ error: 'Message text cannot be empty.' });
      return;
    }
    const nowIso = toUtcIso();
    const item: StoredItem = {
      id: `it-${crypto.randomBytes(6).toString('hex')}`,
      pin: room.pin,
      kind: 'text',
      senderDeviceId: String(body.senderDeviceId || 'device').slice(0, 64),
      senderLabel: String(body.senderLabel || 'Device').trim().slice(0, 32) || 'Device',
      text,
      createdAt: nowIso,
    };
    room.items.push(item);
    room.updatedAt = nowIso;
    writeRoom(room);
    res.status(201).json({ room, item });
  });

  // Upload PDF, image, video, audio, or document (multipart)
  app.post('/api/rooms/:pin/files', (req, res) => {
    const room = getActiveRoom(req.params.pin);
    if (!room) {
      res.status(404).json({ error: 'Room not found or expired.' });
      return;
    }
    upload.single('file')(req, res, (err: unknown) => {
      if (err) {
        if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
          res.status(413).json({ error: 'File exceeds the 25 MB limit.' });
          return;
        }
        res.status(400).json({ error: err instanceof Error ? err.message : 'Upload failed.' });
        return;
      }
      if (!req.file) {
        res.status(400).json({ error: 'No file selected.' });
        return;
      }
      try {
        const meta = saveUploadedBuffer(room.pin, req.file.originalname, req.file.mimetype, req.file.buffer);
        const nowIso = toUtcIso();
        const item: StoredItem = {
          id: `it-${crypto.randomBytes(6).toString('hex')}`,
          pin: room.pin,
          kind: 'file',
          senderDeviceId: String(req.body?.senderDeviceId || 'device').slice(0, 64),
          senderLabel: String(req.body?.senderLabel || 'Device').trim().slice(0, 32) || 'Device',
          file: meta,
          createdAt: nowIso,
        };
        room.items.push(item);
        room.updatedAt = nowIso;
        writeRoom(room);
        res.status(201).json({ room, item });
      } catch (saveErr) {
        const e = saveErr as Error & { statusCode?: number };
        res.status(e.statusCode || 400).json({ error: e.message || 'Upload failed.' });
      }
    });
  });

  // Base64 JSON upload fallback
  app.post('/api/rooms/:pin/files-base64', express.json({ limit: '36mb' }), (req, res) => {
    const room = getActiveRoom(req.params.pin);
    if (!room) {
      res.status(404).json({ error: 'Room not found or expired.' });
      return;
    }
    try {
      const { name, mimeType, dataBase64, senderDeviceId, senderLabel } = (req.body || {}) as {
        name?: string;
        mimeType?: string;
        dataBase64?: string;
        senderDeviceId?: string;
        senderLabel?: string;
      };
      if (!dataBase64 || typeof dataBase64 !== 'string') {
        res.status(400).json({ error: 'Missing file payload.' });
        return;
      }
      const cleaned = dataBase64.includes(',') ? dataBase64.split(',')[1] || '' : dataBase64;
      const buffer = Buffer.from(cleaned, 'base64');
      const meta = saveUploadedBuffer(room.pin, String(name || 'file'), String(mimeType || ''), buffer);
      const nowIso = toUtcIso();
      const item: StoredItem = {
        id: `it-${crypto.randomBytes(6).toString('hex')}`,
        pin: room.pin,
        kind: 'file',
        senderDeviceId: String(senderDeviceId || 'device').slice(0, 64),
        senderLabel: String(senderLabel || 'Device').trim().slice(0, 32) || 'Device',
        file: meta,
        createdAt: nowIso,
      };
      room.items.push(item);
      room.updatedAt = nowIso;
      writeRoom(room);
      res.status(201).json({ room, item });
    } catch (saveErr) {
      const e = saveErr as Error & { statusCode?: number };
      res.status(e.statusCode || 400).json({ error: e.message || 'Upload failed.' });
    }
  });

  // Delete a single item/file from a room
  app.delete('/api/rooms/:pin/items/:itemId', (req, res) => {
    const room = getActiveRoom(req.params.pin);
    if (!room) {
      res.status(404).json({ error: 'Room not found or expired.' });
      return;
    }
    const itemId = String(req.params.itemId || '');
    const idx = room.items.findIndex((i) => i.id === itemId);
    if (idx === -1) {
      res.status(404).json({ error: 'Item not found.' });
      return;
    }
    const [removed] = room.items.splice(idx, 1);
    if (removed.file?.id) {
      removeSingleFileInRoom(room.pin, removed.file.id);
    }
    room.updatedAt = toUtcIso();
    writeRoom(room);
    res.json({ room });
  });

  // Serve stored file inside its per-room folder safely (rejects expired rooms)
  app.get('/api/files/:pin/:id', (req, res) => {
    const pin = normalizePin(req.params.pin);
    const id = String(req.params.id || '').replace(/[^a-f0-9]/gi, '');
    if (!pin || !id) {
      res.status(404).json({ error: 'File not found.' });
      return;
    }
    const meta = readRoomMeta(pin);
    if (!meta || isMetaExpired(meta)) {
      purgeRoomFolder(pin);
      res.status(404).json({ error: 'Room not found or expired.' });
      return;
    }
    const roomDataDir = getRoomDataDir(pin);
    const roomUploadDir = getRoomUploadDir(pin);
    if (!roomDataDir || !roomUploadDir) {
      res.status(404).json({ error: 'File not found.' });
      return;
    }
    const metaPath = safeJoin(roomDataDir, 'files', `${id}.json`);
    if (!metaPath || !fs.existsSync(metaPath)) {
      res.status(404).json({ error: 'File not found or expired.' });
      return;
    }
    const record = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as StoredFileRecord;
    const resolved = safeJoin(roomUploadDir, record.storedName);
    if (!resolved || !fs.existsSync(resolved)) {
      res.status(404).json({ error: 'Stored file missing.' });
      return;
    }
    const forceAttach = FORCE_ATTACHMENT_MIMES.has(record.mimeType.toLowerCase());
    const isDownload = req.query.download === '1' || forceAttach;
    res.setHeader('Content-Type', record.mimeType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Accept-Ranges', 'bytes');
    if (forceAttach) {
      res.setHeader('Content-Security-Policy', 'sandbox');
    }
    res.setHeader(
      'Content-Disposition',
      `${isDownload ? 'attachment' : 'inline'}; filename="${record.originalName.replace(/["\r\n]/g, '')}"`
    );
    res.sendFile(resolved);
  });

  app.all('/api/*', (_req, res) => {
    res.status(404).json({ error: 'Not found.' });
  });

  app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.path.startsWith('/api/')) {
      const status =
        (err as { status?: number; statusCode?: number })?.status ||
        (err as { status?: number; statusCode?: number })?.statusCode ||
        500;
      const message =
        status === 413
          ? 'File exceeds the 25 MB limit.'
          : err instanceof Error
            ? err.message
            : 'Server error.';
      res.status(status).json({ error: message });
      return;
    }
    next(err);
  });

  const httpServer = http.createServer(app);

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`[QuickTransfer] Ready on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('[QuickTransfer] Startup error:', err);
  process.exit(1);
});
