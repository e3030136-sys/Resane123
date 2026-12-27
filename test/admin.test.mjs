/**
 * Administrator console tests against a real server process: session login,
 * cookie flags, CSRF enforcement, authorisation boundaries, the read-only
 * automation token, request management, filters, pagination and audit trail.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { hashPassword } from "../server/lib/security.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const PASSWORD = "correct horse battery staple";
const TOKEN = "read-only-automation-token";

let child;
let base;
let dataDir;
let cookie = "";
let csrf = "";

async function waitForHealth(url, attempts = 80) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      const response = await fetch(`${url}/api/health`);
      if (response.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("server did not start");
}

before(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), "resane-admin-"));
  const hash = await hashPassword(PASSWORD);
  const port = 23000 + Math.floor(Math.random() * 20000);
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ["server/index.mjs"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      DATA_DIR: dataDir,
      ADMIN_PASSWORD_HASH: hash,
      ADMIN_NAME: "دبیرخانه آزمایشی",
      ADMIN_TOKEN: TOKEN,
      TRUST_PROXY_HOPS: "0",
      SITE_URL: "",
      COOKIE_SECURE: "false",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await waitForHealth(base);
});

after(async () => {
  child?.kill("SIGTERM");
  await new Promise((resolve) => child?.once("exit", resolve));
  await rm(dataDir, { recursive: true, force: true });
});

const login = (password) =>
  fetch(`${base}/api/admin/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
  });

const adminFetch = (pathname, { method = "GET", body, token, csrfToken, withCookie = true } = {}) => {
  const headers = { "Content-Type": "application/json" };
  if (withCookie && cookie) headers.Cookie = cookie;
  if (token) headers.Authorization = `Bearer ${token}`;
  if (csrfToken !== undefined) headers["x-csrf-token"] = csrfToken;
  return fetch(`${base}${pathname}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
};

const seed = (kind, extra) =>
  fetch(`${base}/api/requests`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ kind, consent: true, ...extra }),
  });

describe("administrator session", () => {
  test("rejects a wrong password without leaking whether the account exists", async () => {
    const response = await login("wrong-password");
    assert.equal(response.status, 401);
    const payload = await response.json();
    assert.equal(payload.ok, false);
    assert.match(payload.error, /گذرواژه/);
    assert.equal(response.headers.get("set-cookie"), null, "no cookie on failure");
  });

  test("issues a hardened session cookie and a CSRF token", async () => {
    const response = await login(PASSWORD);
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.ok, true);
    assert.ok(payload.csrf.length >= 20);
    assert.equal(payload.actor, "دبیرخانه آزمایشی");
    assert.equal(payload.statuses.reviewing, "در حال بررسی");

    const setCookie = response.headers.get("set-cookie");
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    assert.match(setCookie, /Path=\//);
    assert.ok(!/Secure/.test(setCookie), "COOKIE_SECURE=false must not send the Secure flag over http");

    cookie = setCookie.split(";")[0];
    csrf = payload.csrf;
    assert.ok(cookie.startsWith("resane_admin="));
  });

  test("exposes the current session but not the password or token", async () => {
    const response = await adminFetch("/api/admin/session");
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.csrf, csrf);
    assert.equal(payload.readOnly, false);
    assert.equal(payload.actor, "دبیرخانه آزمایشی");
    const raw = JSON.stringify(payload);
    assert.ok(!raw.includes(PASSWORD));
    assert.ok(!raw.includes(TOKEN));
  });

  test("rejects a forged cookie signature", async () => {
    const forged = cookie.replace(/resane_admin=([^.]+)\./, "resane_admin=$1.aaaa");
    const response = await fetch(`${base}/api/admin/session`, { headers: { Cookie: forged } });
    assert.equal(response.status, 401);
  });

  test("rate-limits password guessing", async () => {
    let last = 0;
    for (let i = 0; i < 4; i += 1) {
      const response = await login("still-wrong");
      last = response.status;
      if (last === 429) break;
    }
    assert.equal(last, 429, "repeated failures must be throttled");
    const limited = await login(PASSWORD);
    assert.equal(limited.status, 429, "the limiter also applies to a correct password while locked");
  });
});

describe("authorisation boundaries", () => {
  test("unauthenticated listing is refused", async () => {
    const response = await adminFetch("/api/admin/requests", { withCookie: false });
    assert.equal(response.status, 401);
  });

  test("a bad token is refused", async () => {
    const response = await adminFetch("/api/admin/requests", { token: "nope", withCookie: false });
    assert.equal(response.status, 401);
  });

  test("the automation token may read but never write", async () => {
    const list = await adminFetch("/api/admin/requests", { token: TOKEN, withCookie: false });
    assert.equal(list.status, 200);
    const session = await adminFetch("/api/admin/session", { token: TOKEN, withCookie: false });
    const payload = await session.json();
    assert.equal(payload.readOnly, true);

    const write = await adminFetch("/api/admin/requests/RS-ANY-0001", { method: "PATCH", token: TOKEN, withCookie: false, body: { status: "approved" } });
    assert.equal(write.status, 403, "privilege escalation through the token must fail");

    const audit = await adminFetch("/api/admin/audit", { token: TOKEN, withCookie: false });
    assert.equal(audit.status, 403, "the audit trail is session-only");
  });

  test("unknown admin routes 404 and API is never served as a file", async () => {
    const response = await adminFetch("/api/admin/whatever");
    assert.equal(response.status, 404);
  });
});

describe("request management", () => {
  const references = [];

  test("seeded public submissions appear in the inbox", async () => {
    const seeds = [
      await seed("newsletter", { mobile: "09120000001" }),
      await seed("workshop-signup", { mobile: "09120000002", fullName: "سارا رضایی", workshop: "عکاسی خبری" }),
      await seed("mim-request", {
        mobile: "09120000003",
        orgName: "دبیرستان شهید بهشتی",
        city: "تهران",
        orgType: "school",
        participants: "60",
        fullName: "محمد احمدی",
        role: "معاون",
        eventDate: "2999-05-01",
        startTime: "10:00",
        format: "in_person",
        venue: "خیابان آزادی پلاک ۱۲",
      }),
    ];
    for (const response of seeds) {
      assert.equal(response.status, 201);
      references.push((await response.json()).reference);
    }

    const list = await adminFetch("/api/admin/requests?pageSize=50");
    assert.equal(list.status, 200);
    const payload = await list.json();
    assert.ok(payload.total >= 3);
    assert.equal(payload.counts.new, payload.total);
    const found = payload.items.find((item) => item.reference === references[2]);
    assert.ok(found, "the mim request must be listed");
    assert.equal(found.statusLabel, "جدید");
    assert.ok(found.estimate.total > 0, "the server-side tariff estimate is stored");
    assert.equal(found.estimate.discountRate, 0.4, "the school subsidy must be applied server-side");
  });

  test("filters by kind, status, free text and Persian digits", async () => {
    const byKind = await (await adminFetch("/api/admin/requests?kind=workshop-signup&pageSize=50")).json();
    assert.ok(byKind.items.every((item) => item.kind === "workshop-signup"));
    assert.ok(byKind.items.some((item) => item.reference === references[1]));

    const bySearch = await (await adminFetch(`/api/admin/requests?q=${encodeURIComponent("دبیرستان شهید")}`)).json();
    assert.ok(bySearch.items.some((item) => item.reference === references[2]));

    const byDigits = await (await adminFetch(`/api/admin/requests?q=${encodeURIComponent("۰۹۱۲۰۰۰۰۰۰۲")}`)).json();
    assert.equal(byDigits.items.length, 1);
    assert.equal(byDigits.items[0].reference, references[1]);

    const byStatus = await (await adminFetch("/api/admin/requests?status=approved")).json();
    assert.equal(byStatus.items.length, 0);

    const invalidStatus = await adminFetch("/api/admin/requests?status=whatever");
    assert.equal(invalidStatus.status, 422);
  });

  test("paginates without losing or repeating records", async () => {
    const first = await (await adminFetch("/api/admin/requests?pageSize=1&page=1")).json();
    const second = await (await adminFetch("/api/admin/requests?pageSize=1&page=2")).json();
    assert.equal(first.items.length, 1);
    assert.equal(second.items.length, 1);
    assert.notEqual(first.items[0].reference, second.items[0].reference);
    assert.ok(first.pages >= 2);
    assert.equal(first.pageSize, 1);
  });

  test("status changes require the session CSRF token", async () => {
    const reference = references[0];
    const missing = await adminFetch(`/api/admin/requests/${reference}`, { method: "PATCH", body: { status: "reviewing" } });
    assert.equal(missing.status, 403);

    const wrong = await adminFetch(`/api/admin/requests/${reference}`, { method: "PATCH", csrfToken: "x".repeat(24), body: { status: "reviewing" } });
    assert.equal(wrong.status, 403);

    const ok = await adminFetch(`/api/admin/requests/${reference}`, {
      method: "PATCH",
      csrfToken: csrf,
      body: { status: "reviewing", note: "در حال بررسی تلفنی" },
    });
    assert.equal(ok.status, 200);
    const payload = await ok.json();
    assert.equal(payload.record.status, "reviewing");
    assert.equal(payload.history.length, 1);
    assert.equal(payload.history[0].actor, "دبیرخانه آزمایشی");
  });

  test("rejects invalid transitions with clear server errors", async () => {
    const reference = references[0];
    const invalid = await adminFetch(`/api/admin/requests/${reference}`, { method: "PATCH", csrfToken: csrf, body: { status: "teleported" } });
    assert.equal(invalid.status, 422);

    const noNote = await adminFetch(`/api/admin/requests/${reference}`, { method: "PATCH", csrfToken: csrf, body: { status: "rejected" } });
    assert.equal(noNote.status, 422);

    const same = await adminFetch(`/api/admin/requests/${reference}`, { method: "PATCH", csrfToken: csrf, body: { status: "reviewing" } });
    assert.equal(same.status, 409);

    const unknown = await adminFetch("/api/admin/requests/RS-NOPE-9999", { method: "PATCH", csrfToken: csrf, body: { status: "approved" } });
    assert.equal(unknown.status, 404);

    const detail = await adminFetch("/api/admin/requests/RS-NOPE-9999");
    assert.equal(detail.status, 404);
  });

  test("status counts follow the transitions", async () => {
    const payload = await (await adminFetch("/api/admin/requests?pageSize=50")).json();
    assert.ok(payload.counts.reviewing >= 1);
    assert.equal(payload.counts.new, payload.counts.all - payload.counts.reviewing);
  });

  test("the audit trail records the login and the status change", async () => {
    const response = await adminFetch("/api/admin/audit?pageSize=50");
    assert.equal(response.status, 200);
    const payload = await response.json();
    const actions = payload.items.map((item) => item.action);
    assert.ok(actions.includes("login"));
    assert.ok(actions.includes("status_changed"));
    assert.ok(actions.includes("login_failed"));
    const change = payload.items.find((item) => item.action === "status_changed");
    assert.equal(change.actor, "دبیرخانه آزمایشی");
    assert.ok(!JSON.stringify(payload).includes("09120000001"), "the audit trail must not store phone numbers");
  });

  test("logout invalidates the session server-side", async () => {
    const response = await adminFetch("/api/admin/session", { method: "DELETE", csrfToken: csrf });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("set-cookie") ?? "", /resane_admin=;.*Max-Age=0/);

    const after = await adminFetch("/api/admin/session");
    assert.equal(after.status, 401, "the cookie must no longer be accepted");
  });
});
