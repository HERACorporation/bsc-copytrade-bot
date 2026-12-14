# اجرای بات روی Railway

همان کد، بدون هیچ تغییری در `src/`. Railway یک پروسه‌ی Node همیشه‌روشن می‌دهد و پوشه‌ی `railway/` جای دو چیزِ مخصوص Cloudflare را می‌گیرد: cronها (تایمر داخلی) و D1 (فایل SQLite روی Volume). دیپلوی Cloudflare همچنان دست‌نخورده کار می‌کند.

| | Cloudflare Workers | Railway |
|---|---|---|
| زمان‌بندی | Cron Triggers در `wrangler.toml` | تایمر داخلی: هر دقیقه مانیتور، هر ۱۰ دقیقه چرخه‌ی کامل (همان `scheduled()`) |
| دیتابیس | D1 | فایل SQLite روی Volume (`/data/copytrade.db`)، migrationها خودکار اجرا می‌شوند |
| سقف‌ها | Free: ۵۰ subrequest و ۱۰ms CPU | ندارد؛ `SUBREQUEST_LIMIT` و `D1_QUERY_LIMIT` پیش‌فرض ۹۰۰ است |
| تنظیمات پول | `[vars]` در `wrangler.toml` | **Variables** در Railway (`wrangler.toml` آنجا خوانده نمی‌شود) |
| وب‌هوک تلگرام | موقع دیپلوی ثبت می‌شود | هر بار که سرویس بالا می‌آید خودکار ثبت می‌شود |

## ⚠️ هم‌زمان فقط یکی روشن باشد

- وب‌هوک تلگرام فقط یک آدرس دارد؛ هر کدام آخر ثبت کند، می‌برد.
- دیتابیس‌ها جدا هستند. در حالت `live` اگر هر دو با یک کیف پول روشن باشند ممکن است یک توکن دو بار خریده شود.
- **قبل از رفتن به Railway:** در `live` همه‌ی پوزیشن‌های باز را ببندید (`/close all`)؛ دیتابیس جدید از آن‌ها خبر ندارد. داده‌ی D1 به Railway منتقل نمی‌شود و بات واچ‌لیست را از نو می‌سازد.
- Worker را خاموش کنید: Cloudflare ← Workers & Pages ← `bsc-copytrade-bot` ← Settings ← Triggers ← هر دو Cron را حذف کنید (یا Worker را پاک کنید). فقط برداشتن دیپلوی از GitHub، Worker را که الان روشن است خاموش نمی‌کند.
- در GitHub: Settings ← Secrets and variables ← Actions ← **Variables** ← `CLOUDFLARE_DEPLOY` = `off`. تا وقتی این متغیر هست، با هر push فقط typecheck و تست‌ها اجرا می‌شوند و وب‌هوک به Cloudflare برنمی‌گردد. برای برگشتن به Cloudflare متغیر را پاک کنید.

## راه‌اندازی

1. **پلن:** برای بات همیشه‌روشن پلن **Hobby** (۵ دلار در ماه، شامل ۵ دلار مصرف) لازم است. طبق مستندات Railway، پلن Free سرویس را وقتی بی‌کار است می‌خواباند و تایمر داخلی در آن حالت کار نمی‌کند.
2. **پروژه:** New Project ← Deploy from GitHub repo ← ریپوی بات. Railway خودش `Dockerfile` را پیدا می‌کند و با آن می‌سازد (فایل `railway.json` عمداً نیست: Railway آن را منسوخ کرده و سرویس‌های جدید نمی‌توانند از آن استفاده کنند).
3. **Volume:** روی بوم پروژه راست‌کلیک کنید (یا ⌘K) ← Volume ← به سرویس وصل کنید ← Mount path را `/data` بگذارید. Railway متغیر `RAILWAY_VOLUME_MOUNT_PATH` را خودش می‌گذارد و بات دیتابیس را آنجا می‌سازد.
4. **Variables** (سرویس ← Variables):

   | | |
   |---|---|
   | لازم | `TELEGRAM_BOT_TOKEN`، `TELEGRAM_CHAT_ID`، `TELEGRAM_WEBHOOK_SECRET`، `BSC_RPC_URL` |
   | اختیاری | `MOBULA_API_KEY`، `DEXTOOLS_API_KEY`، `DEXTOOLS_PLAN`، `DEXPAPRIKA_API_KEY`، `TX_RPC_URL` |
   | کیف پول live | از تلگرام با `/setkey`، یا متغیر `PRIVATE_KEY` |
   | پول | `TRADE_MODE`، `BUY_AMOUNT_BNB`، `MAX_OPEN_POSITIONS`، `MAX_DAILY_BUY_BNB`، `DAILY_LOSS_LIMIT_BNB`، `SLIPPAGE_PCT`، `MAX_GAS_GWEI`، `TZ_OFFSET_MIN` |
   | توصیه‌شده | `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` = `30` |

   مقدار متغیرهای «پول» را فقط اگر می‌خواهید عوض کنید بگذارید؛ پیش‌فرض‌ها همان مقادیر `wrangler.toml` است و بدون `TRADE_MODE` بات در حالت `paper` می‌ماند. پیش‌فرض Railway برای زمان خاموش‌شدن ۰ ثانیه است؛ با `30` اجرایی که وسط یک معامله است قطع نمی‌شود.
5. **دامنه:** Settings ← Networking ← Generate Domain. بدون دامنه‌ی عمومی تلگرام نمی‌تواند دستورات را به بات برساند. (اگر دامنه‌ی خودتان را دارید، `PUBLIC_URL=https://…` را هم بگذارید.)
6. **Healthcheck** (اختیاری، توصیه‌شده): Settings ← Deploy ← Healthcheck Path = `/health`.
7. **Deploy.** در Logs باید این‌ها را ببینید: `database /data/copytrade.db, migrations applied: 0001_init.sql`، `listening on port …`، `Telegram webhook registered`. در تلگرام هم پیام «🚂 بات روی Railway بالا آمد» می‌آید. بعد `/selftest` را بفرستید. اولین چرخه‌ی کامل در دقیقه‌ی ۰، ۱۰، ۲۰، … هر ساعت اجرا می‌شود.

## نکته‌ها

- **Volume ضروری است.** بدون Volume فایل دیتابیس (و کلیدی که با `/setkey` داده‌اید) با هر دیپلوی پاک می‌شود. در `TRADE_MODE=live` بات بدون Volume اصلاً بالا نمی‌آید (وگرنه پوزیشن‌های باز فراموش می‌شدند) و `/live` هم بدون آن قبول نمی‌کند.
- فقط **یک replica** (پیش‌فرض). SQLite روی یک Volume برای چند نمونه‌ی هم‌زمان ساخته نشده است.
- به‌روزرسانی مثل قبل است (push یا zip)؛ Railway با هر push دوباره می‌سازد. فرآیند `Unzip.yml` تغییری نکرده است.
- لاگ هر اجرا یک خط JSON است (`job`، `ms`، `subrequests`، `d1`، `notes`) و در Railway ← Deployments ← View logs دیده می‌شود.
- پشتیبان‌گیری: برای سرویس‌های دارای Volume، Railway بخش Backups دارد؛ بعد از راه‌اندازی یک بار بررسی کنید.
- محلی اجرا کردن: `npm install` سپس `npm start` (دیتابیس در `./data/copytrade.db`، پورت ۳۰۰۰). Node ≥ 22.18 لازم است.

## عیب‌یابی

| نشانه | علت و راه‌حل |
|---|---|
| `TRADE_MODE=live needs a database that survives a deploy` | Volume وصل نشده (مرحله‌ی ۳). |
| در لاگ: `no Volume found` | همین؛ تا Volume نگذارید دیتابیس با هر دیپلوی صفر می‌شود. |
| دستورات تلگرام جواب نمی‌دهند | دامنه نساخته‌اید یا وب‌هوک ثبت نشده. `https://<دامنه>/setup/<TELEGRAM_WEBHOOK_SECRET>` را یک بار در مرورگر باز کنید. |
| بعد از هر push وب‌هوک و پیام‌ها به Cloudflare برمی‌گردند | متغیر `CLOUDFLARE_DEPLOY=off` را در GitHub نگذاشته‌اید، یا Worker هنوز Cron دارد. |
| پیام‌ها دوبار می‌آیند | Worker و Railway هر دو روشن‌اند؛ Worker را خاموش کنید. |
| `BSC_RPC_URL is not set` در `/status` | متغیر `BSC_RPC_URL` را در Railway بگذارید. |
