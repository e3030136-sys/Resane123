/**
 * Request console for the secretariat.
 *
 * The session cookie is HttpOnly and the CSRF token lives only in this module's
 * memory (never in storage). Every value coming from the API is rendered with
 * textContent — request payloads are user-supplied and must never be injected as
 * HTML.
 */
import { formatJalaliDate, toPersianDigits } from "./lib/dates.js";

const KIND_LABELS = {
  "mim-request": "رویداد میم‌رسانه",
  "workshop-signup": "ثبت‌نام کارگاه",
  "faeraneh-join": "عضویت فائرانه",
  newsletter: "خبرنامه",
  "library-order": "سفارش کتاب",
};

const FIELD_LABELS = {
  orgType: "نوع مجموعه",
  orgName: "نام مجموعه",
  city: "شهر",
  participants: "تعداد شرکت‌کنندگان",
  fullName: "نام و نام خانوادگی",
  role: "نقش",
  mobile: "شماره همراه",
  email: "رایانامه",
  eventDate: "تاریخ رویداد",
  startTime: "ساعت شروع",
  format: "شیوه برگزاری",
  venue: "نشانی",
  message: "توضیح",
  workshop: "کارگاه",
  item: "کتاب / منبع",
  page: "صفحه ثبت",
};

const VALUE_LABELS = {
  school: "مدرسه / مرکز آموزشی",
  mosque: "مسجد / تشکل مردمی",
  office: "اداره / نهاد دولتی",
  company: "سازمان / شرکت",
  other: "سایر",
  in_person: "حضوری",
  online: "برخط",
};

const state = {
  csrf: null,
  actor: "",
  readOnly: false,
  statuses: {},
  filters: { q: "", status: "", kind: "", from: "", to: "" },
  page: 1,
  pages: 1,
  selected: null,
};

const el = (selector) => document.querySelector(selector);
const notice = () => el("[data-console-notice]");
const stateLine = () => el("[data-console-state]");

const NOTHING = "—";

function setState(text, tone = "info") {
  const node = stateLine();
  if (!node) return;
  if (!text) {
    node.hidden = true;
    return;
  }
  node.hidden = false;
  node.textContent = text;
  node.className = `notice notice--${tone}`;
}

function setNotice(text, tone = "warn") {
  const node = notice();
  if (!node) return;
  if (!text) {
    node.hidden = true;
    node.textContent = "";
    return;
  }
  node.hidden = false;
  node.textContent = text;
  node.className = `notice notice--${tone}`;
}

const cell = (text, className) => {
  const td = document.createElement("td");
  if (className) td.className = className;
  td.textContent = text;
  return td;
};

const ltrCell = (text) => cell(text || NOTHING, "numeric");

function fieldError(name, message) {
  const slot = document.querySelector(`[data-error-for="${name}"]`);
  if (slot) slot.textContent = message || "";
}

/* --------------------------------------------------------------- networking */

async function api(pathname, { method = "GET", body } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (state.csrf) headers["x-csrf-token"] = state.csrf;
  let response;
  try {
    response = await fetch(pathname, {
      method,
      headers,
      credentials: "same-origin",
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    return { status: 0, payload: null };
  }
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  return { status: response.status, payload };
}

/* ------------------------------------------------------------------- views */

function showLogin(message = "") {
  state.csrf = null;
  el("[data-console-login]").hidden = false;
  el("[data-console-app]").hidden = true;
  el("[data-console-fallback]").hidden = true;
  setState(message, "warn");
  const password = el("#admin-password");
  if (password) password.focus();
}

function showFallback() {
  el("[data-console-login]").hidden = true;
  el("[data-console-app]").hidden = true;
  el("[data-console-fallback]").hidden = false;
  setState("");
}

async function showConsole(session) {
  state.csrf = session.csrf;
  state.actor = session.actor ?? "";
  state.readOnly = session.readOnly === true;
  state.statuses = session.statuses ?? state.statuses;
  el("[data-console-login]").hidden = true;
  el("[data-console-fallback]").hidden = true;
  el("[data-console-app]").hidden = false;
  setState(state.readOnly ? "این نشست فقط خواندنی است." : "", state.readOnly ? "warn" : "info");
  fillStatusSelects();
  await Promise.all([loadRequests(1), loadStats()]);
}

function fillStatusSelects() {
  const entries = Object.entries(state.statuses);
  for (const select of document.querySelectorAll("[data-status-options]")) {
    const current = select.value;
    const isFilter = select.name === "status" && select.closest("[data-admin-filters]");
    select.replaceChildren();
    if (isFilter) select.append(new Option("همه وضعیت‌ها", ""));
    for (const [value, label] of entries) select.append(new Option(label, value));
    if (current) select.value = current;
  }
}

function statusBadge(status, label) {
  const badge = document.createElement("span");
  badge.className = `badge badge--${status}`;
  badge.textContent = label ?? state.statuses[status] ?? status;
  return badge;
}

function renderRows(items) {
  const body = el("[data-requests-body]");
  body.replaceChildren();
  if (!items.length) {
    const row = document.createElement("tr");
    const td = cell("درخواستی با این فیلترها یافت نشد.");
    td.colSpan = 7;
    row.append(td);
    body.append(row);
    return;
  }
  for (const item of items) {
    const data = item.data ?? {};
    const row = document.createElement("tr");

    const reference = document.createElement("th");
    reference.scope = "row";
    const code = document.createElement("bdi");
    code.textContent = item.reference;
    reference.append(code);
    row.append(reference);

    row.append(cell(KIND_LABELS[item.kind] ?? item.kind));
    row.append(cell(data.orgName || data.fullName || data.item || NOTHING));
    row.append(ltrCell(data.mobile));
    row.append(cell(item.receivedAt ? formatJalaliDate(item.receivedAt) : NOTHING));
    const statusCell = document.createElement("td");
    statusCell.append(statusBadge(item.status, item.statusLabel));
    row.append(statusCell);

    const action = document.createElement("td");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn btn--ghost btn--sm";
    button.dataset.openRequest = item.reference;
    button.textContent = "مشاهده";
    action.append(button);
    row.append(action);

    body.append(row);
  }
}

function renderPager({ page, pages, total }) {
  const pager = el("[data-pager]");
  pager.replaceChildren();
  if (!total) return;

  const previous = document.createElement("button");
  previous.type = "button";
  previous.className = "btn btn--ghost btn--sm";
  previous.textContent = "قبلی";
  previous.disabled = page <= 1;
  previous.dataset.page = String(page - 1);

  const label = document.createElement("span");
  label.className = "pager__label";
  label.textContent = `صفحه ${toPersianDigits(page)} از ${toPersianDigits(pages)} — ${toPersianDigits(total)} درخواست`;

  const next = document.createElement("button");
  next.type = "button";
  next.className = "btn btn--ghost btn--sm";
  next.textContent = "بعدی";
  next.disabled = page >= pages;
  next.dataset.page = String(page + 1);

  pager.append(previous, label, next);
}

function renderStats(stats) {
  const list = el("[data-console-stats]");
  list.replaceChildren();
  if (!stats) return;
  for (const [status, count] of Object.entries(stats.byStatus ?? {})) {
    const item = document.createElement("li");
    item.className = "status-chips__item";
    item.append(statusBadge(status, state.statuses[status]));
    const value = document.createElement("span");
    value.className = "status-chips__count";
    value.textContent = toPersianDigits(count);
    item.append(value);
    list.append(item);
  }
}

function detailRow(label, value) {
  const row = document.createElement("div");
  row.className = "detail-row";
  const term = document.createElement("dt");
  term.textContent = label;
  const description = document.createElement("dd");
  description.textContent = value || NOTHING;
  row.append(term, description);
  return row;
}

function renderDetail(detail) {
  const data = detail.record.data ?? {};
  const body = el("[data-detail-body]");
  body.replaceChildren();

  const list = document.createElement("dl");
  list.className = "detail-list";
  list.append(detailRow("کد پیگیری", detail.record.reference));
  list.append(detailRow("نوع درخواست", KIND_LABELS[detail.record.kind] ?? detail.record.kind));
  list.append(detailRow("وضعیت کنونی", state.statuses[detail.record.status] ?? detail.record.status));
  list.append(detailRow("زمان ثبت", formatJalaliDate(detail.record.receivedAt)));
  for (const [key, label] of Object.entries(FIELD_LABELS)) {
    if (data[key] === undefined || data[key] === "" || data[key] === true) continue;
    list.append(detailRow(label, VALUE_LABELS[data[key]] ?? String(data[key])));
  }
  if (detail.record.estimate?.total) {
    list.append(detailRow("برآورد هزینه (سرور)", `${toPersianDigits(detail.record.estimate.total.toLocaleString("fa-IR"))} تومان`));
  }
  body.append(list);

  const history = el("[data-detail-history]");
  history.replaceChildren();
  if (!detail.history.length) {
    const item = document.createElement("li");
    item.textContent = "هنوز تغییری ثبت نشده است.";
    history.append(item);
  }
  for (const event of detail.history) {
    const item = document.createElement("li");
    const head = document.createElement("strong");
    head.textContent = `${state.statuses[event.from] ?? event.from} ← ${state.statuses[event.status] ?? event.status}`;
    const meta = document.createElement("span");
    meta.className = "timeline__meta";
    meta.textContent = `${formatJalaliDate(event.at)} — ${event.actor ?? NOTHING}`;
    item.append(head, meta);
    if (event.note) {
      const note = document.createElement("p");
      note.className = "timeline__note";
      note.textContent = event.note;
      item.append(note);
    }
    history.append(item);
  }

  const select = el("#status-select");
  if (select) select.value = detail.record.status;
  fieldError("status", "");
  fieldError("note", "");
  el("#status-note").value = "";
  el("[data-detail]").hidden = false;
  el("[data-detail]").scrollIntoView({ block: "nearest", behavior: "smooth" });
}

/* -------------------------------------------------------------------- load */

async function loadRequests(page = state.page) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(state.filters)) if (value) params.set(key, value);
  params.set("page", String(page));
  params.set("pageSize", "20");

  const { status, payload } = await api(`/api/admin/requests?${params.toString()}`);
  if (status === 401) return showLogin("نشست شما بسته شده است. دوباره وارد شوید.");
  if (status === 404) return showFallback();
  if (status === 429) return setNotice("درخواست‌ها بیش از حد مجاز است. چند لحظه بعد دوباره تلاش کنید.");
  if (status !== 200 || !payload?.ok) return setNotice("دریافت فهرست درخواست‌ها انجام نشد. دوباره تلاش کنید.");

  state.page = payload.page;
  state.pages = payload.pages;
  state.statuses = payload.statuses ?? state.statuses;
  renderRows(payload.items);
  renderPager(payload);
  const corrupt = payload.corrupt?.requests ?? 0;
  setNotice(corrupt ? `${toPersianDigits(corrupt)} خط خراب در فایل ذخیره‌سازی نادیده گرفته شد.` : "", "info");
}

async function loadStats() {
  const { status, payload } = await api("/api/admin/session");
  if (status === 200 && payload?.stats) renderStats(payload.stats);
}

async function openDetail(reference) {
  const { status, payload } = await api(`/api/admin/requests/${encodeURIComponent(reference)}`);
  if (status === 401) return showLogin("نشست شما بسته شده است. دوباره وارد شوید.");
  if (status === 404) return setNotice("این درخواست یافت نشد.", "warn");
  if (status !== 200) return setNotice("نمایش جزئیات انجام نشد.");
  state.selected = reference;
  renderDetail(payload);
}

async function loadAudit() {
  const list = el("[data-audit-list]");
  if (list.dataset.loaded === "true") return;
  const { status, payload } = await api("/api/admin/audit?pageSize=50");
  if (status !== 200) {
    list.replaceChildren();
    const item = document.createElement("li");
    item.textContent = "دسترسی به گزارش رویدادها ممکن نشد.";
    list.append(item);
    return;
  }
  list.replaceChildren();
  for (const entry of payload.items) {
    const item = document.createElement("li");
    const head = document.createElement("strong");
    head.textContent = entry.action === "status_changed"
      ? `تغییر وضعیت ${entry.reference ?? ""}`
      : entry.action === "login"
        ? "ورود به صندوق درخواست‌ها"
        : entry.action === "logout"
          ? "خروج از صندوق درخواست‌ها"
          : entry.action === "login_failed"
            ? "تلاش ناموفق برای ورود"
            : entry.action;
    const meta = document.createElement("span");
    meta.className = "timeline__meta";
    meta.textContent = `${formatJalaliDate(entry.at)} — ${entry.actor ?? NOTHING}`;
    item.append(head, meta);
    list.append(item);
  }
  list.dataset.loaded = "true";
}

/* ------------------------------------------------------------------ events */

el("[data-admin-login]")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const password = form.elements.password.value;
  fieldError("password", "");
  if (password.length < 12) {
    fieldError("password", "گذرواژه باید حداقل ۱۲ نویسه باشد.");
    form.elements.password.focus();
    return;
  }
  const submit = el("[data-login-submit]");
  submit.disabled = true;
  submit.textContent = "در حال بررسی…";
  const { status, payload } = await api("/api/admin/session", { method: "POST", body: { password } });
  submit.disabled = false;
  submit.textContent = "ورود";

  if (status === 200 && payload?.ok) {
    form.elements.password.value = "";
    await showConsole(payload);
    return;
  }
  if (status === 401) {
    fieldError("password", "گذرواژه نادرست است.");
    form.elements.password.select();
    return;
  }
  if (status === 429) {
    setState("تلاش‌های ورود بیش از حد مجاز است. چند دقیقه بعد دوباره تلاش کنید.", "warn");
    return;
  }
  if (status === 404) return showFallback();
  setState("ورود انجام نشد. اتصال شبکه را بررسی کنید.", "warn");
});

el("[data-admin-logout]")?.addEventListener("click", async () => {
  await api("/api/admin/session", { method: "DELETE" });
  state.selected = null;
  el("[data-detail]").hidden = true;
  showLogin("از حساب خارج شدید.");
});

el("[data-admin-refresh]")?.addEventListener("click", async () => {
  await Promise.all([loadRequests(state.page), loadStats()]);
  setNotice("فهرست به‌روزرسانی شد.", "info");
});

el("[data-admin-filters]")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  state.filters = {
    q: form.elements.q.value.trim(),
    status: form.elements.status.value,
    kind: form.elements.kind.value,
    from: form.elements.from.value,
    to: form.elements.to.value,
  };
  await loadRequests(1);
});

el("[data-admin-filters]")?.addEventListener("reset", () => {
  state.filters = { q: "", status: "", kind: "", from: "", to: "" };
  setTimeout(() => loadRequests(1), 0);
});

el("[data-requests-body]")?.addEventListener("click", (event) => {
  const button = event.target.closest("[data-open-request]");
  if (button) openDetail(button.dataset.openRequest);
});

el("[data-pager]")?.addEventListener("click", (event) => {
  const button = event.target.closest("[data-page]");
  if (!button || button.disabled) return;
  const page = Number(button.dataset.page);
  if (page >= 1 && page <= state.pages) loadRequests(page);
});

el("[data-detail-close]")?.addEventListener("click", () => {
  el("[data-detail]").hidden = true;
  state.selected = null;
});

el("[data-status-form]")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!state.selected) return;
  const form = event.currentTarget;
  const status = form.elements.status.value;
  const note = form.elements.note.value.trim();
  fieldError("status", "");
  fieldError("note", "");
  if (!status) return fieldError("status", "وضعیت جدید را انتخاب کنید.");
  if (["rejected", "follow_up"].includes(status) && note.length < 3) {
    fieldError("note", "برای این وضعیت، توضیح کوتاه الزامی است.");
    form.elements.note.focus();
    return;
  }
  if (state.readOnly) return setNotice("این نشست فقط خواندنی است.", "warn");

  const submit = el("[data-status-submit]");
  submit.disabled = true;
  submit.textContent = "در حال ثبت…";
  const { status: code, payload } = await api(`/api/admin/requests/${encodeURIComponent(state.selected)}`, {
    method: "PATCH",
    body: { status, note },
  });
  submit.disabled = false;
  submit.textContent = "ثبت وضعیت";

  if (code === 200 && payload?.ok) {
    renderDetail(payload);
    await Promise.all([loadRequests(state.page), loadStats()]);
    setNotice("وضعیت ثبت شد.", "info");
    return;
  }
  if (code === 401) return showLogin("نشست شما بسته شده است. دوباره وارد شوید.");
  if (code === 403) return setNotice("توکن امنیتی نشست معتبر نیست. صفحه را دوباره بارگذاری کنید.", "warn");
  if (code === 409) return setNotice("این درخواست همین وضعیت را دارد.", "warn");
  if (code === 422) return fieldError("note", payload?.error ?? "وضعیت یا توضیح معتبر نیست.");
  setNotice("ثبت وضعیت انجام نشد. دوباره تلاش کنید.");
});

el(".console-audit")?.addEventListener("toggle", (event) => {
  if (event.currentTarget.open) loadAudit();
});

(async function init() {
  const { status, payload } = await api("/api/admin/session");
  if (status === 200 && payload?.ok) return showConsole(payload);
  if (status === 401) return showLogin("");
  if (status === 404) return showFallback();
  setState("ارتباط با سرور برقرار نشد. اتصال اینترنت را بررسی کنید.", "warn");
})();
