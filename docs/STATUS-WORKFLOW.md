# گردش‌کار وضعیت درخواست‌ها

این سند قرارداد رسمی بین سرور (`server/lib/store.mjs`) و کنسول دبیرخانه است.
مرجع نهایی همیشه سرور است؛ کنسول فقط گزینه‌های مجاز را نشان می‌دهد.

## وضعیت‌ها (برچسب فارسی)

| کلید | برچسب | پایانی؟ |
|---|---|---|
| `new` | جدید | خیر |
| `reviewing` | در حال بررسی | خیر |
| `follow_up` | نیازمند پیگیری | خیر |
| `approved` | تأیید شده | خیر |
| `rejected` | رد شده | **بله** |
| `completed` | تکمیل شده | **بله** |

## گذارهای مجاز

```
new        → reviewing | follow_up | approved | rejected
reviewing  → follow_up | approved | rejected
follow_up  → reviewing | approved | rejected
approved   → completed | rejected
rejected   → (قفل) فقط با بازگشایی رسمی → reviewing
completed  → (قفل) فقط با بازگشایی رسمی → reviewing
```

قواعد:

* **بازگشت به عقب مجاز نیست** (مثلاً `approved → reviewing`): تصمیم ثبت‌شده از تاریخچه حذف نمی‌شود.
* **وضعیت تکراری**: `409 UNCHANGED`.
* **توضیح الزامی**: برای `rejected` و `follow_up` و هر بازگشایی، حداقل ۳ نویسه پس از trim.
  برای سایر گذارها توضیح اختیاری است و در صورت وجود، trim و در تاریخچه ذخیره می‌شود.
* **کد وضعیت نامعتبر**: `422 INVALID_STATUS`.
* **گذار غیرمجاز**: `422 INVALID_TRANSITION` (پاسخ شامل هدر `X-Transition-Error`).
* **درخواست پایانی بدون بازگشایی**: `409 TERMINAL`.
* **مقصد بازگشایی غیر از `reviewing`**: `422 INVALID_REOPEN_TARGET`.
* **تصمیم کهنه**: اگر کلاینت `expectedStatus` بفرستد و وضعیت فعلی فرق کند → `409 STALE`
  (بدون اعمال تغییر). کنسول همیشه `expectedStatus` را از آخرین جزئیات خوانده‌شده می‌فرستد.

## بازگشایی رسمی

درخواست `rejected`/`completed` با `PATCH` و بدنه‌ی
`{"status":"reviewing","reopen":true,"note":"دلیل بازگشایی"}` بازگشایی می‌شود.
رخداد با `action: "reopened"` در `status-events.ndjson` و `status_reopened` در `audit.ndjson`
ثبت می‌شود. بازگشایی بدون توضیح: `422 NOTE_REQUIRED`.

## تاریخچه

هر رخداد شامل `reference`، `action` (`transition` یا `reopened`)، `from`، `status`، `note`،
`actor`، `ip` و `at` است و هرگز بازنویسی یا حذف نمی‌شود. تاریخچه‌ی هر درخواست با
`GET /api/admin/requests/:reference` برگردانده می‌شود.

## هم‌زمانی

* بررسی وضعیت و افزودن رخداد در یک بخش بحرانی به‌ازای هر کد پیگیری انجام می‌شود
  (`withLock` در `server/lib/store.mjs`)، بنابراین دو به‌روزرسانی هم‌زمان یک درخواست
  نمی‌توانند هر دو «از وضعیت قدیم» بخوانند.
* `expectedStatus` لایه‌ی دوم محافظت در برابر تصمیم کهنه است.
* فرض معماری: **یک فرایند نویسنده برای هر `DATA_DIR`**. چند replica روی یک volume
  پشتیبانی نمی‌شود و صریحاً مستند شده است؛ برای آن باید ذخیره‌سازی به PostgreSQL منتقل شود.
* شکست نوشتن روی دیسک باعث رد شدن درخواست می‌شود (۵۰۰/۵۰۳ در API) و هیچ موفقیتی گزارش نمی‌شود.
