/**
 * Administrator API for the public-site request inbox.
 *
 * Authentication is a server-side session (HttpOnly, SameSite=Strict cookie,
 * HMAC-signed) obtained by posting the password to /api/admin/session. The
 * static ADMIN_TOKEN remains available for read-only automation; it is never
 * handed to the browser and cannot change data.
 *
 * Every state-changing call needs the per-session CSRF token in `x-csrf-token`
 * and a same-origin request, and every change appends an audit record.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { ADMIN_TOKEN, COOKIE_SECURE, adminConfigured } from "../lib/config.mjs";
import {
  clientIp,
  originAllowed,
  parseCookies,
  readJsonBody,
  sendError,
  sendJson,
  sendMethodNotAllowed,
  sendOk,
  serializeCookie,
  text,
} from "../lib/http.mjs";
import { log } from "../lib/log.mjs";
import {
  COOKIE_NAME,
  createLimiter,
  csrfMatches,
  destroySession,
  issueSession,
  readSession,
  sessionMaxAgeSeconds,
  verifyPassword,
} from "../lib/security.mjs";
import {
  STATUSES,
  STATUS_KEYS,
  changeStatus,
  getRequest,
  listAudit,
  listRequests,
  recordAudit,
  stats,
} from "../lib/store.mjs";

const loginLimiter = createLimiter({ windowMs: 15 * 60_000, max: 5, name: "admin-login" });
const readLimiter = createLimiter({ windowMs: 60_000, max: 120, name: "admin-read" });

const safeEqual = (a, b) =>
  timingSafeEqual(createHash("sha256").update(String(a)).digest(), createHash("sha256").update(String(b)).digest());

/** Session cookie, or a constant-time check of the automation token (read-only). */
function authenticate(request) {
  const session = readSession(parseCookies(request)[COOKIE_NAME]);
  if (session) return { kind: "session", session, actor: session.actor };

  const header = String(request.headers.authorization ?? "");
  if (header.startsWith("Bearer ") && ADMIN_TOKEN) {
    const token = header.slice(7).trim();
    if (token && safeEqual(token, ADMIN_TOKEN)) return { kind: "token", session: null, actor: "api-token" };
  }
  return null;
}

const sessionCookie = (value, maxAgeSeconds) =>
  serializeCookie(COOKIE_NAME, value, { maxAgeSeconds, secure: COOKIE_SECURE, httpOnly: true, sameSite: "Strict" });

/** Nothing is revealed when the console is not configured. */
const featureDisabled = (response) => sendError(response, 404, "مسیر یافت نشد.");

export async function handleAdmin(request, response, url) {
  const { pathname, searchParams } = url;

  /* ------------------------------------------------------------ session API */

  if (pathname === "/api/admin/session") {
    if (request.method === "POST") {
      if (!adminConfigured) return featureDisabled(response);
      const ip = clientIp(request);
      const limit = loginLimiter.consume(ip);
      if (!limit.allowed) {
        log("warn", "admin_login_rate_limited", { ip });
        return sendError(response, 429, "تلاش‌های ورود بیش از حد مجاز است. لطفاً چند دقیقه بعد دوباره تلاش کنید.", {
          "Retry-After": String(limit.retryAfterSeconds),
        });
      }
      if (!originAllowed(request)) return sendError(response, 403, "منبع درخواست مجاز نیست.");

      let payload;
      try {
        payload = await readJsonBody(request, 4 * 1024);
      } catch (error) {
        return sendError(response, error.status ?? 400, "داده ارسالی معتبر نیست.");
      }

      if (!(await verifyPassword(text(payload?.password, 200)))) {
        await recordAudit({ action: "login_failed", actor: "anonymous", ip }).catch(() => {});
        log("warn", "admin_login_failed", { ip });
        return sendError(response, 401, "گذرواژه نادرست است.");
      }

      const session = issueSession(ip);
      await recordAudit({ action: "login", actor: session.actor, ip }).catch(() => {});
      log("info", "admin_login", { ip });
      response.setHeader("Set-Cookie", sessionCookie(session.cookieValue, sessionMaxAgeSeconds()));
      return sendJson(response, 200, {
        ok: true,
        csrf: session.csrf,
        actor: session.actor,
        expiresAt: session.expiresAt,
        statuses: STATUSES,
      });
    }

    if (request.method === "GET") {
      const auth = authenticate(request);
      if (!auth) return sendError(response, 401, "نشست معتبر نیست.");
      return sendOk(response, {
        mode: auth.kind,
        csrf: auth.session?.csrf ?? null,
        actor: auth.actor,
        readOnly: auth.kind === "token",
        statuses: STATUSES,
        stats: await stats(),
      });
    }

    if (request.method === "DELETE") {
      const session = readSession(parseCookies(request)[COOKIE_NAME]);
      if (!session) return sendError(response, 401, "نشست معتبر نیست.");
      if (!originAllowed(request)) return sendError(response, 403, "منبع درخواست مجاز نیست.");
      if (!csrfMatches(session, String(request.headers["x-csrf-token"] ?? ""))) {
        return sendError(response, 403, "توکن امنیتی نشست معتبر نیست.");
      }
      destroySession(session.sid);
      await recordAudit({ action: "logout", actor: session.actor, ip: clientIp(request) }).catch(() => {});
      response.setHeader("Set-Cookie", sessionCookie("", 0));
      return sendOk(response);
    }

    return sendMethodNotAllowed(response, "GET, POST, DELETE");
  }

  /* ------------------------------------------------------------ data access */

  const auth = authenticate(request);
  if (!auth) {
    return adminConfigured || ADMIN_TOKEN ? sendError(response, 401, "دسترسی غیرمجاز.") : featureDisabled(response);
  }
  if (!readLimiter.consume(clientIp(request)).allowed) {
    return sendError(response, 429, "تعداد درخواست‌ها بیش از حد مجاز است.");
  }

  if (pathname === "/api/admin/requests") {
    if (request.method !== "GET") return sendMethodNotAllowed(response, "GET");
    const status = searchParams.get("status") ?? "";
    const from = searchParams.get("from") ?? "";
    const to = searchParams.get("to") ?? "";
    if (status && !STATUS_KEYS.includes(status)) return sendError(response, 422, "وضعیت انتخابی معتبر نیست.");
    const result = await listRequests({
      status,
      kind: text(searchParams.get("kind"), 40),
      q: text(searchParams.get("q"), 120),
      from: /^\d{4}-\d{2}-\d{2}$/.test(from) ? from : "",
      to: /^\d{4}-\d{2}-\d{2}$/.test(to) ? to : "",
      page: Number(searchParams.get("page") ?? 1),
      pageSize: Number(searchParams.get("pageSize") ?? 20),
    });
    return sendJson(response, 200, { ok: true, statuses: STATUSES, ...result });
  }

  const detailMatch = pathname.match(/^\/api\/admin\/requests\/([A-Za-z0-9-]{4,40})$/);
  if (detailMatch) {
    const reference = detailMatch[1].toUpperCase();

    if (request.method === "GET") {
      const detail = await getRequest(reference);
      if (!detail) return sendError(response, 404, "درخواستی با این کد یافت نشد.");
      return sendJson(response, 200, { ok: true, statuses: STATUSES, ...detail });
    }

    if (request.method === "PATCH") {
      if (auth.kind !== "session") return sendError(response, 403, "تغییر وضعیت فقط با نشست مدیریتی مجاز است.");
      if (!originAllowed(request)) return sendError(response, 403, "منبع درخواست مجاز نیست.");
      if (!csrfMatches(auth.session, String(request.headers["x-csrf-token"] ?? ""))) {
        return sendError(response, 403, "توکن امنیتی نشست معتبر نیست.");
      }

      let payload;
      try {
        payload = await readJsonBody(request, 4 * 1024);
      } catch (error) {
        return sendError(response, error.status ?? 400, "داده ارسالی معتبر نیست.");
      }

      try {
        const event = await changeStatus({
          reference,
          status: text(payload?.status, 40),
          note: text(payload?.note, 500),
          actor: auth.actor,
          ip: clientIp(request),
        });
        log("info", "admin_status_changed", { reference, status: event.status, actor: auth.actor });
        const detail = await getRequest(reference);
        return sendJson(response, 200, { ok: true, statuses: STATUSES, ...detail });
      } catch (error) {
        if (error.status === 422) return sendError(response, 422, "وضعیت یا توضیح ارسالی معتبر نیست (برای «رد شده» و «نیازمند پیگیری» توضیح الزامی است).");
        if (error.status === 404) return sendError(response, 404, "درخواستی با این کد یافت نشد.");
        if (error.status === 409) return sendError(response, 409, "این درخواست همین وضعیت را دارد.");
        throw error;
      }
    }

    return sendMethodNotAllowed(response, "GET, PATCH");
  }

  if (pathname === "/api/admin/audit") {
    if (request.method !== "GET") return sendMethodNotAllowed(response, "GET");
    if (auth.kind !== "session") return sendError(response, 403, "مشاهده گزارش رویدادها فقط با نشست مدیریتی مجاز است.");
    const result = await listAudit({
      page: Number(searchParams.get("page") ?? 1),
      pageSize: Number(searchParams.get("pageSize") ?? 50),
    });
    return sendJson(response, 200, { ok: true, ...result });
  }

  return sendError(response, 404, "مسیر یافت نشد.");
}
