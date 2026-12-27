#!/usr/bin/env node
/**
 * Resane123 server — static site + the small public API used by the request forms.
 *
 * Deliberately dependency-free (Node built-ins only): it runs unchanged on an
 * IranServer VPS, in Docker, or locally, and it contains no user accounts — the
 * festival platform (Resane12) owns identity and authorisation.
 *
 * Routes
 *   GET  /*                static files from the site root
 *   POST /api/requests     validated, rate-limited request form submission
 *   GET  /api/requests     list stored requests (Bearer ADMIN_TOKEN only)
 *   GET  /api/health       liveness/readiness probe
 */
import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { appendFile, mkdir, readFile, stat } from "node:fs/promises";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createGzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import { estimateEvent } from "../src/js/lib/tariffs.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.SITE_ROOT ?? path.join(HERE, ".."));
const DATA_DIR = path.resolve(process.env.DATA_DIR ?? path.join(ROOT, "data"));
const STORE_FILE = path.join(DATA_DIR, "requests.ndjson");

const PORT = Number(process.env.PORT ?? 8080);
const HOST = process.env.HOST ?? "0.0.0.0";
const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? "";
const TRUST_PROXY_HOPS = Number(process.env.TRUST_PROXY_HOPS ?? 0);
const MAX_BODY_BYTES = 16 * 1024;
const STARTED_AT = Date.now();

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};

const SECURITY_HEADERS = {
  "Content-Security-Policy": [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "object-src 'none'",
  ].join("; "),
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
};

/* ----------------------------------------------------------------- logging */

const log = (level, event, fields = {}) => {
  process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), level, event, ...fields })}\n`);
};

/* -------------------------------------------------------------- rate limits */

const buckets = new Map();
const RATE_LIMIT = { windowMs: 10 * 60 * 1000, max: 8 };

function rateLimit(key) {
  const now = Date.now();
  const bucket = buckets.get(key);
  if (!bucket || now - bucket.start > RATE_LIMIT.windowMs) {
    buckets.set(key, { start: now, count: 1 });
    return { allowed: true, remaining: RATE_LIMIT.max - 1 };
  }
  bucket.count += 1;
  return { allowed: bucket.count <= RATE_LIMIT.max, remaining: Math.max(0, RATE_LIMIT.max - bucket.count) };
}

setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of buckets) if (now - bucket.start > RATE_LIMIT.windowMs) buckets.delete(key);
}, 5 * 60 * 1000).unref();

/* ----------------------------------------------------------------- helpers */

function clientIp(request) {
  const socketIp = request.socket.remoteAddress ?? "unknown";
  if (TRUST_PROXY_HOPS <= 0) return socketIp;
  const header = String(request.headers["x-forwarded-for"] ?? "");
  const hops = header
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  // Right-most entries are appended by the trusted proxies closest to us.
  return hops[Math.max(0, hops.length - TRUST_PROXY_HOPS)] ?? socketIp;
}

function sendJson(response, status, payload, extraHeaders = {}) {
  const body = Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
  response.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": MIME[".json"],
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  response.end(body);
}

function sendMethodNotAllowed(response, allow) {
  sendJson(response, 405, { ok: false, error: "روش درخواست پشتیبانی نمی‌شود." }, { Allow: allow });
}

async function readJsonBody(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("invalid json"), { status: 400 });
  }
}

/** Same-origin check for state-changing requests (defence in depth next to CSP). */
function originAllowed(request) {
  const origin = request.headers.origin;
  if (!origin) return true; // same-origin fetch from older browsers / curl
  try {
    const originUrl = new URL(origin);
    const host = request.headers.host;
    if (host && originUrl.host === host) return true;
    const extra = (process.env.ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    return extra.includes(originUrl.origin);
  } catch {
    return false;
  }
}

const text = (value, max) => (typeof value === "string" ? value.trim().slice(0, max) : "");
const digits = (value) => String(value ?? "").replace(/[۰-۹]/g, (d) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d))).replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d))).replace(/\D/g, "");

function normalizeMobile(value) {
  const value2 = digits(value).replace(/^0098/, "0").replace(/^98/, "0");
  return /^09\d{9}$/.test(value2) ? value2 : null;
}

const KINDS = {
  "mim-request": {
    required: ["orgType", "orgName", "city", "participants", "fullName", "role", "mobile", "eventDate", "startTime", "format"],
    validate(record) {
      const errors = {};
      if (!normalizeMobile(record.mobile)) errors.mobile = "شماره همراه معتبر نیست.";
      const participants = Number(digits(record.participants));
      if (!Number.isInteger(participants) || participants < 1 || participants > 500) errors.participants = "تعداد شرکت‌کنندگان معتبر نیست.";
      if (!["school", "mosque", "office", "company", "other"].includes(record.orgType)) errors.orgType = "نوع مجموعه معتبر نیست.";
      if (!["in_person", "online"].includes(record.format)) errors.format = "شیوه برگزاری معتبر نیست.";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(record.eventDate)) errors.eventDate = "تاریخ معتبر نیست.";
      if (record.format === "in_person" && String(record.venue ?? "").trim().length < 5) errors.venue = "نشانی محل برگزاری لازم است.";
      return errors;
    },
  },
  "workshop-signup": {
    required: ["workshop", "fullName", "mobile"],
    validate(record) {
      const errors = {};
      if (!normalizeMobile(record.mobile)) errors.mobile = "شماره همراه معتبر نیست.";
      if (String(record.workshop).trim().length < 3) errors.workshop = "عنوان دوره مشخص نیست.";
      return errors;
    },
  },
  "faeraneh-join": {
    required: ["fullName", "mobile"],
    validate(record) {
      const errors = {};
      if (!normalizeMobile(record.mobile)) errors.mobile = "شماره همراه معتبر نیست.";
      return errors;
    },
  },
  newsletter: {
    required: ["mobile"],
    validate(record) {
      const errors = {};
      if (!normalizeMobile(record.mobile)) errors.mobile = "شماره همراه معتبر نیست.";
      return errors;
    },
  },
  "library-order": {
    required: ["item", "fullName", "mobile"],
    validate(record) {
      const errors = {};
      if (!normalizeMobile(record.mobile)) errors.mobile = "شماره همراه معتبر نیست.";
      return errors;
    },
  },
};

const ALLOWED_FIELDS = [
  "kind", "orgType", "orgName", "city", "participants", "fullName", "role", "mobile", "email",
  "eventDate", "startTime", "format", "venue", "message", "workshop", "item", "consent", "page",
];

function sanitize(payload) {
  const record = {};
  for (const field of ALLOWED_FIELDS) {
    if (!(field in payload)) continue;
    if (field === "participants") record[field] = Number(digits(payload[field]));
    else if (field === "consent") record[field] = payload[field] === true || payload[field] === "on";
    else record[field] = text(payload[field], field === "message" ? 1000 : 120);
  }
  return record;
}

function makeReference() {
  // No personal data: time base36 + random suffix, e.g. RS-1K2M3-7QF.
  const time = Date.now().toString(36).toUpperCase();
  const random = randomBytes(3).toString("hex").toUpperCase();
  return `RS-${time.slice(-5)}-${random}`;
}

async function storeRequest(record) {
  await mkdir(DATA_DIR, { recursive: true, mode: 0o750 });
  await appendFile(STORE_FILE, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

/* ----------------------------------------------------------------- API: POST */

async function handleCreateRequest(request, response) {
  if (request.method !== "POST") return sendMethodNotAllowed(response, "POST");
  if (!/^application\/json\b/i.test(String(request.headers["content-type"] ?? ""))) {
    return sendJson(response, 415, { ok: false, error: "قالب درخواست باید JSON باشد." });
  }
  if (!originAllowed(request)) {
    log("warn", "origin_rejected", { origin: request.headers.origin });
    return sendJson(response, 403, { ok: false, error: "منبع درخواست مجاز نیست." });
  }

  const ip = clientIp(request);
  const limit = rateLimit(ip);
  if (!limit.allowed) {
    log("warn", "rate_limited", { ip });
    return sendJson(response, 429, { ok: false, error: "تعداد درخواست‌ها بیش از حد مجاز است." }, { "Retry-After": "600" });
  }

  let payload;
  try {
    payload = await readJsonBody(request);
  } catch (error) {
    return sendJson(response, error.status ?? 400, { ok: false, error: "داده ارسالی معتبر نیست." });
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return sendJson(response, 400, { ok: false, error: "داده ارسالی معتبر نیست." });
  }

  const kind = text(payload.kind, 40);
  const schema = KINDS[kind];
  if (!schema) return sendJson(response, 400, { ok: false, error: "نوع درخواست شناخته نشد." });

  const record = sanitize(payload);
  const missing = schema.required.filter((field) => record[field] === undefined || record[field] === "");
  if (missing.length) {
    return sendJson(response, 400, { ok: false, error: "تکمیل فیلدهای الزامی ضروری است.", fields: missing });
  }
  if (record.consent !== true) {
    return sendJson(response, 400, { ok: false, error: "تأیید شرایط الزامی است." });
  }
  const errors = schema.validate(record);
  if (Object.keys(errors).length) {
    return sendJson(response, 400, { ok: false, error: "برخی فیلدها معتبر نیستند.", fields: errors });
  }

  const stored = {
    reference: makeReference(),
    kind,
    receivedAt: new Date().toISOString(),
    ip,
    userAgent: text(request.headers["user-agent"], 200),
    page: text(payload.page, 120),
    data: { ...record, mobile: normalizeMobile(record.mobile) },
  };
  if (kind === "mim-request") {
    stored.estimate = estimateEvent({ orgType: record.orgType, format: record.format, participants: record.participants });
  }

  try {
    await storeRequest(stored);
  } catch (error) {
    log("error", "store_failed", { message: error.message });
    return sendJson(response, 503, { ok: false, error: "ثبت درخواست در حال حاضر ممکن نیست؛ لطفاً تلفنی یا در واتساپ پیام دهید." });
  }

  log("info", "request_created", { kind, reference: stored.reference });
  return sendJson(response, 201, { ok: true, reference: stored.reference });
}

/* ------------------------------------------------------------------ API: GET */

function constantTimeEqual(a, b) {
  const left = createHash("sha256").update(String(a)).digest();
  const right = createHash("sha256").update(String(b)).digest();
  return timingSafeEqual(left, right);
}

async function handleListRequests(request, response) {
  if (request.method !== "GET") return sendMethodNotAllowed(response, "GET");
  if (!ADMIN_TOKEN) return sendJson(response, 503, { ok: false, error: "ADMIN_TOKEN تنظیم نشده است." });
  const header = String(request.headers.authorization ?? "");
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token || !constantTimeEqual(token, ADMIN_TOKEN)) return sendJson(response, 401, { ok: false, error: "دسترسی غیرمجاز." });

  const limit = Math.min(200, Math.max(1, Number(new URL(request.url, "http://local").searchParams.get("limit") ?? 50)));
  try {
    const raw = await readFile(STORE_FILE, "utf8");
    const items = raw
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .slice(-limit)
      .reverse();
    return sendJson(response, 200, { ok: true, count: items.length, items });
  } catch (error) {
    if (error.code === "ENOENT") return sendJson(response, 200, { ok: true, count: 0, items: [] });
    log("error", "list_failed", { message: error.message });
    return sendJson(response, 500, { ok: false, error: "خواندن درخواست‌ها ممکن نشد." });
  }
}

/* --------------------------------------------------------------------- static */

const cacheControlFor = (filePath) => {
  const ext = path.extname(filePath);
  if (ext === ".html") return "no-cache";
  if (filePath.includes(`${path.sep}assets${path.sep}fonts${path.sep}`) || filePath.includes(`${path.sep}assets${path.sep}images${path.sep}`)) {
    return "public, max-age=604800";
  }
  if (ext === ".css" || ext === ".js") return "public, max-age=86400";
  return "public, max-age=3600";
};

async function resolveStaticPath(urlPath) {
  const clean = decodeURIComponent(urlPath.split("?")[0]);
  if (clean.includes("\0")) return null;
  const relative = clean.replace(/^\/+/, "");
  const candidate = path.resolve(ROOT, relative);
  if (candidate !== ROOT && !candidate.startsWith(ROOT + path.sep)) return null;
  try {
    const info = await stat(candidate);
    if (info.isDirectory()) {
      const index = path.join(candidate, "index.html");
      const indexInfo = await stat(index).catch(() => null);
      return indexInfo?.isFile() ? index : null;
    }
    return info.isFile() ? candidate : null;
  } catch {
    return null;
  }
}

async function serveStatic(request, response) {
  if (request.method !== "GET" && request.method !== "HEAD") return sendMethodNotAllowed(response, "GET, HEAD");
  const url = new URL(request.url, "http://local");
  // The API surface is not part of the static tree.
  if (url.pathname.startsWith("/api/")) return sendJson(response, 404, { ok: false, error: "مسیر یافت نشد." });
  if (url.pathname === "/data" || url.pathname.startsWith("/data/") || url.pathname.startsWith("/src/") || url.pathname.startsWith("/tools/")) {
    return sendJson(response, 404, { ok: false, error: "مسیر یافت نشد." });
  }

  let filePath = await resolveStaticPath(url.pathname === "/" ? "/index.html" : url.pathname);
  let status = 200;
  if (!filePath) {
    filePath = path.join(ROOT, "404.html");
    status = 404;
    const fallback = await stat(filePath).catch(() => null);
    if (!fallback?.isFile()) {
      return sendJson(response, 404, { ok: false, error: "مسیر یافت نشد." });
    }
  }

  const ext = path.extname(filePath).toLowerCase();
  const type = MIME[ext] ?? "application/octet-stream";
  const info = await stat(filePath);
  const etag = `W/"${info.size.toString(16)}-${info.mtimeMs.toString(16)}"`;
  const headers = {
    ...SECURITY_HEADERS,
    "Content-Type": type,
    "Cache-Control": status === 404 ? "no-store" : cacheControlFor(filePath),
    ETag: etag,
    "Last-Modified": info.mtime.toUTCString(),
  };

  if (request.headers["if-none-match"] === etag) {
    response.writeHead(304, headers);
    return response.end();
  }

  const compressible = /^(text\/|application\/(json|xml|javascript)|image\/svg)/.test(type) && info.size > 1024;
  const acceptsGzip = /\bgzip\b/.test(String(request.headers["accept-encoding"] ?? ""));
  if (compressible && acceptsGzip) headers["Content-Encoding"] = "gzip";
  headers.Vary = "Accept-Encoding";
  if (!headers["Content-Encoding"]) headers["Content-Length"] = info.size;
  response.writeHead(status, headers);
  if (request.method === "HEAD") return response.end();

  const stream = createReadStream(filePath);
  if (headers["Content-Encoding"] === "gzip") await pipeline(stream, createGzip({ level: 6 }), response).catch(() => {});
  else await pipeline(stream, response).catch(() => {});
}

/* --------------------------------------------------------------------- server */

const server = createServer(async (request, response) => {
  const started = Date.now();
  const url = new URL(request.url, "http://local");

  try {
    if (url.pathname === "/api/health" || url.pathname === "/api/health/live") {
      if (request.method !== "GET") return sendMethodNotAllowed(response, "GET");
      return sendJson(response, 200, {
        ok: true,
        status: "healthy",
        uptimeSeconds: Math.round((Date.now() - STARTED_AT) / 1000),
        storage: STORE_FILE,
      });
    }
    if (url.pathname === "/api/requests") {
      return request.method === "POST" ? await handleCreateRequest(request, response) : await handleListRequests(request, response);
    }
    if (url.pathname.startsWith("/api/")) return sendJson(response, 404, { ok: false, error: "مسیر یافت نشد." });
    await serveStatic(request, response);
  } catch (error) {
    log("error", "unhandled", { message: error.message, path: url.pathname });
    if (!response.headersSent) sendJson(response, 500, { ok: false, error: "خطای سرور." });
    else response.destroy();
  } finally {
    log("info", "request", {
      method: request.method,
      path: url.pathname,
      status: response.statusCode,
      ms: Date.now() - started,
      ip: clientIp(request),
    });
  }
});

server.keepAliveTimeout = 65_000;
server.headersTimeout = 70_000;

server.listen(PORT, HOST, () => {
  log("info", "server_started", { host: HOST, port: PORT, root: ROOT, dataDir: DATA_DIR, adminApi: Boolean(ADMIN_TOKEN) });
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    log("info", "shutdown", { signal });
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
