# Document Translator

An Angular app that translates documents with **Azure AI Translator**, preserving
the original layout and formatting. Hosted on Netlify, with Netlify Functions
acting as the server side so no Azure credential is ever shipped to the browser.

---

## How it works

```
Browser                    Netlify Functions              Azure
   │                              │                         │
   │  POST /api/upload-url        │                         │
   ├─────────────────────────────►│  mint write-only SAS    │
   │◄─────────────────────────────┤  (one blob, 30 min)     │
   │                              │                         │
   │  PUT <sasUrl>  ── file bytes go straight to Blob ──────►│  source container
   │                              │                         │
   │  POST /api/translate         │                         │
   ├─────────────────────────────►│  start batch job ──────►│  Translator
   │◄──────── jobId ──────────────┤                         │
   │                              │                         │
   │  GET /api/status  (poll)     │                         │
   ├─────────────────────────────►├────────────────────────►│
   │                              │                         │  target container
   │  GET /api/download-url       │                         │
   ├─────────────────────────────►│  mint read SAS (15 min) │
   │◄──────── downloadUrl ────────┤                         │
   │                                                        │
   │  GET <downloadUrl> ── translated file ─────────────────►│
```

The file never passes through a Netlify Function. That sidesteps the ~6 MB
function request-body limit and the 10 s execution timeout, so large documents
work normally.

### Why there is a backend at all

Anything bundled into an Angular app is public — `environment.ts` is not a
secret store. The Translator subscription key and the storage account key live
only in Netlify environment variables, read only by the functions in
[netlify/functions/](netlify/functions/).

### Why two kinds of SAS

Four SAS URLs are minted, and they are deliberately scoped differently:

| Used by | Scope | Permissions | Lifetime |
| --- | --- | --- | --- |
| Browser upload | single blob | `cw` | 30 min |
| Browser download | single blob | `r` | 15 min |
| Translator reads source | **container** | `rl` | 4 h |
| Translator writes target | **container** | `wl` | 4 h |

Document Translation requires **List** on both sides. `list` is a container-level
permission with no blob-level equivalent, so a blob-scoped SAS makes the service
fail the job with:

```
ValidationFailed: Cannot access target document location with the current permissions.
```

The container-scoped URLs still name the exact blob, and they go only to Azure —
the browser never receives one. See `containerScopedBlobUrl` in
[netlify/lib/azure.mts](netlify/lib/azure.mts).

### Why download links carry a token

`/api/download-url` mints a read SAS for a blob in the target container. Without
proof of ownership, anyone could ask it for someone else's document. Each blob
name is signed with an HMAC (`SIGNING_SECRET`) when it is created, and the
signature must be presented to start a translation or to download a result.

---

## Notes scratchpad

Below the translator is a **Notes** box: a single scratchpad you can type into
or paste text and images into. It autosaves and syncs across devices.

- **Storage.** The whole scratchpad is one JSON blob, `scratchpad.json`, in its
  own container (`AZURE_NOTES_CONTAINER`, default `notes`). The functions create
  the container on the first save. Like documents, the content goes straight
  between the browser and Blob Storage on 5-minute SAS URLs, which the
  functions mint.
- **Access.** Both notes functions require a password, sent URI-encoded in an
  `x-notes-key` header, and refuse every request without it (401). The read
  and write SAS URLs are only minted after that check, and the container is
  private, so the link alone gets nobody in. The Notes box stays hidden until
  the server accepts the password; the browser then keeps it in
  `sessionStorage` until the tab is closed or **Lock** is clicked.
- **The password** is stored only as an scrypt hash (`PASSWORD_SALT` and
  `PASSWORD_HASH` in [netlify/lib/notes.mts](netlify/lib/notes.mts)), which is
  slow by design so it cannot practically be recovered from the repository.
  Each wrong guess is delayed 750 ms. To change it, generate a new pair with
  the command in that file's comment, paste both values in and redeploy.
- **Images** are downscaled to at most 2000 px on the long edge, re-encoded as
  WebP (JPEG where WebP is unsupported) and embedded in the document. The
  whole scratchpad is capped at **25 MB**.
- **Pasted HTML** goes through Angular's sanitizer before it reaches the page,
  both on paste and on load. Scripts, event handlers and inline styles are
  stripped. Bold, italics, lists, links and tables survive.
- **Two devices.** Each save sends the version (ETag) it was loaded from. If the
  stored copy has changed since, the save is refused, and the UI asks whether
  to load the latest copy or overwrite it. A tab that comes back into focus with
  nothing unsaved quietly reloads newer notes first.

---

## Files

At the bottom of the **Load planner** page is a **Files** section for keeping
spreadsheets, documents, screenshots or anything else, available from any
device. (It moved there from the documents page, next to the plans the files
feed.)

- **Adding files.** Drop several at once, click to browse, or paste a
  screenshot with Ctrl+V anywhere on the page outside a text field or the
  notes editor. Pasted screenshots are named `Screenshot <date> at <time>.png`.
  Uploads run one at a time with a progress bar each, and can be cancelled.
- **Storage.** Each file is one blob in its own container
  (`AZURE_FILES_CONTAINER`, default `files`), created on the first upload. Blob
  names are `<uuid>/<original name>`: the UUID keeps two uploads of
  `Budget.xlsx` apart, and the name keeps files recognisable in the Azure
  portal. Files added to the container through the portal show up in the list
  too.
- **Transfer.** Like documents and notes, bytes go straight between the browser
  and Blob Storage on SAS URLs scoped to one blob (`cw` for 30 minutes to
  upload, `r` for 5 minutes to download). Downloads carry a
  `Content-Disposition` override, so they save under the original name. The
  existing CORS rule covers this; nothing new is needed.
- **Access.** Files share the notes password. All three files functions refuse
  requests without it, and unlocking or locking either section applies to both.
- **Limit.** **250 MB** per file (`MAX_STORED_FILE_BYTES`, mirrored in
  [files.service.ts](src/app/files.service.ts) and
  [netlify/lib/files.mts](netlify/lib/files.mts)).
- **Deleting** asks first and cannot be undone from the app. As a safety net,
  turn on **blob soft delete** (storage account → Data management → Data
  protection), which keeps deleted blobs recoverable for a set number of days.

---

## Load planner

A second page, at `/loads`, plans truckloads out of the plant so the
warehouse neither runs short nor piles up. The plan runs continuously across
months, and stock counts correct it as reality drifts from the plan.

- **Products.** Each has an average production per working day, a load size
  in **tons per load**, **bales per load** or both, an optional **lbs per
  bale**, an optional target stock to keep on hand, an optional **max loads
  per day**, a **customer** and **hauler** for the load list, and the date its
  plan starts (with an empty warehouse unless a count says otherwise).
- **Bale weight.** With lbs per bale, a blank tons or bales per load is worked
  out from the other (tons = bales x lbs / 2000), the same arithmetic as the
  plant's Daily Inventory sheet; the blank field shows the derived value.
- **Loads as a unit.** Besides tons and bales, production, target, warehouse
  space and stock counts can be given in **loads** - a count of "loads on the
  floor" needs no load size at all.
- **Per load and days to make a load.** Each warehouse card and each product
  in settings shows one load in tons and bales, and how many working days it
  takes to make one (load size / production per day), as the Loads tab does.
- **Plant commodities.** **+ Add plant commodities** (in Product settings) adds
  the 13 commodities from the Daily Inventory sheet - UBC, HDPE Color and
  Natural, OCC, OCC #12, Mixed Paper, OP, PET, TIN, #5 Plastics, Mixed Rigid,
  Post Office, Single Stream Bales - with their lbs per bale and tons per load,
  and production in bales per day from the ONP-OCC Tracker's Loads tab (Mixed
  Paper from the Inbound Tons sheets). Names already in use are skipped; OCC
  #12, OP and Single Stream have no production figure yet. The values live in
  [commodity-template.ts](src/app/loads/commodity-template.ts).
- **Tons and bales.** Everything is planned in truckloads, so production,
  target and counts can each be given in tons or bales, as long as the product
  has a load size in that unit. A product with only bale figures works as well
  as one with only tonnage. The Tons / Bales switch picks how stock is shown.
- **Working days.** Monday to Friday by default. Clicking a day opens the day
  panel, where it can be switched between working and off, for weekend make-up
  shifts and weekday holidays. Weekend make-up days run production only — no
  haulers are scheduled on Saturdays or Sundays, so the stock produced waits
  for the next weekday hauling day. Working days are shared by all products.
- **Date comments.** Each calendar date includes an inline comment field (also
  editable from the day panel) for shift notes or reminders, saved with the
  plan and included in the CSV export.
- **Date–SN# extractor.** A separate paste box on the Load planner page accepts
  copied Excel rows and columns (dates and SN#s) and outputs a single-line
  `date-SN#, date-SN#` string with one-click copy.
- **Stock counts.** The day panel also records the stock counted at the
  **end** of that day, per product, in tons or bales. The count replaces the
  projected stock, and every later day - into later months - is re-planned from
  it. Entering bales shows the tons and loads beside it, like the inventory
  sheet's Tons and Total Loads columns. **Count today** (top of the page) opens
  today's panel for every product.
- **Loads hauled.** The day panel also takes the loads that actually left, per
  product. A recorded number replaces the plan for that day - also on a weekend
  or day off - so a missed truck leaves its stock for the next hauling day,
  which catches up. Missed loads show as grey pips, in the product's stats and
  on its warehouse card. **All went as planned** records the planned loads for
  every product in one click.
- **Warehouse space.** An optional limit per product, in tons or bales. The
  plan cannot haul more than the trucks take, so the limit warns rather than
  reschedules: days that end over it are tagged **Full** on the calendar, drawn
  as a red line on the stock chart, counted in the product's stats, and the
  warehouse card shows a second tick on the stock meter, an **Over capacity**
  badge when stock is over, and "Over capacity from Dec 29 at this rate" when
  the plan gets there later in the month.
- **The live rule** ([load-plan.ts](src/app/loads/load-plan.ts)). Until a
  month is recalculated, each working day adds that day's production, then
  ships every full truckload above the target stock, up to the daily limit, and
  re-plans with every edit. Loads come out as evenly as whole trucks allow
  (60 t/day in 25 t loads ships 2, 2, 3, 2, 3, ...).
- **Recalculate and lock.** **Recalculate** (calendar header) opens a panel
  with each product's projected **loads on floor**; type a fresh count where
  you have one (counted at the start or end of today) and it previews the rest
  of the month: the loads to ship, spread evenly over the hauling days left so
  stock ends the month as close to target as the daily limit and the stock on
  the floor allow, and the month-end stock that gives. Applying it saves the
  counts and **locks** those planned loads. After that, edits still update
  stock, warnings and the chart, but locked loads stay put, so booked trucks do
  not shift; a banner shows when a recalculation would now change the plan.
  Months not yet recalculated stay live.
- **Warehouse panel.** One card per product with three meters: stock on the
  day (today, or month-end for other months) against its target, production in
  and average loads out per day. A badge reads **Balanced**, **Backlog** (a
  full load or more waiting, usually the daily limit or missed loads) or
  **Short** (a count came in under target), always as icon plus label.
- **Views.** One product at a time, with a chart of end-of-day stock against
  the target (counted days marked) and a thin stock bar in each calendar day;
  or all products with total trucks per day. Trucks show as pips: filled for
  loads leaving, hollow for loads the daily limit held back, grey for missed.
  **Download CSV** exports the month for Excel. **Load list** exports planned
  loads from today on, one row per truck, in the shipping planner sheet's
  columns (P/L, Time, Hauler, Product, Customer, Shipping Date, Load ID,
  Notes), ready to paste in; days with recorded hauls are left out.
- **Colours.** Stock is blue, production teal and loads out orange everywhere
  (`--flow-*` in [styles.css](src/styles.css)); the three were checked for
  colour-blind and normal-vision separation against both light and dark cards.
  Product settings fold away once every product is complete.
- **Storage.** The whole plan is one JSON blob, `plan.json`, in its own
  container (`AZURE_PLANNER_CONTAINER`, default `planner`), created on the
  first save. It goes through [netlify/functions/planner.mts](netlify/functions/planner.mts),
  behind the notes password, and is the same on every device. Changes save
  about 1.5 s after the last edit. Each save names the version it was based
  on and Azure refuses it if the stored copy has moved on, so two devices
  cannot silently overwrite each other; the page then asks which copy to keep.
  Data from the first, browser-only version is imported on the first unlock.
- **Daily backups.** Before the first save of each day (the browser's local
  day), the stored plan is copied to `history/<day>.json`, so each copy is how
  the plan stood that morning. The last 60 are kept. **Daily backups…** in
  Product settings lists them and restores one; a restore is an ordinary save,
  so the next morning's backup can undo it too.

---

## Project layout

| Path | What it is |
| --- | --- |
| [src/app/app.component.ts](src/app/app.component.ts) | The shell: nav bar and router outlet; routes are in [app.routes.ts](src/app/app.routes.ts) |
| [src/app/home.component.ts](src/app/home.component.ts) | The documents page: file selection, language pickers, progress, result, plus Notes |
| [src/app/loads/](src/app/loads/) | The load planner page (with Files), its scheduling rule, synced storage, warehouse panel and stock chart |
| [src/app/translation.service.ts](src/app/translation.service.ts) | Drives the upload → translate → poll → download pipeline |
| [src/app/translation.models.ts](src/app/translation.models.ts) | Shared types, size and extension limits |
| [src/app/notes.component.ts](src/app/notes.component.ts) | The Notes scratchpad: editor, paste/drop, autosave, conflicts |
| [src/app/notes.service.ts](src/app/notes.service.ts) | Loads and saves the scratchpad; compresses pasted images |
| [src/app/files.component.ts](src/app/files.component.ts) | The Files section: upload queue, drop/paste, search, download, delete |
| [src/app/files.service.ts](src/app/files.service.ts) | Calls the files endpoints and uploads to Blob Storage |
| [src/app/access.service.ts](src/app/access.service.ts) | The shared password that locks and unlocks Notes and Files together |
| [netlify/functions/](netlify/functions/) | The API endpoints: five for translation, two for notes, three for files, one for the planner |
| [netlify/lib/azure.mts](netlify/lib/azure.mts) | SAS minting, HMAC tokens, env validation, error shaping |
| [netlify/lib/notes.mts](netlify/lib/notes.mts) | Notes blob ETag, container creation, the password check |
| [netlify/lib/files.mts](netlify/lib/files.mts) | File naming, listing, per-file SAS, container creation |
| [netlify/lib/planner.mts](netlify/lib/planner.mts) | Reads the planner blob, container creation |
| [netlify.toml](netlify.toml) | Build command, publish dir, SPA fallback, security headers |

---

## Azure setup

You already have the Translator resource and both containers. Two things still
need configuring.

### 1. CORS on the storage account

The browser uploads directly to Blob Storage, so the storage account must allow
it. In the Azure portal: **storage account `pdftranslatordocuments` → Settings →
Resource sharing (CORS) → Blob service**, then add a rule:

| Field | Value |
| --- | --- |
| Allowed origins | `https://document-translator-2026.netlify.app` (add `http://localhost:8888` and `http://localhost:4200` for local dev) |
| Allowed methods | `PUT`, `GET`, `OPTIONS` |
| Allowed headers | `x-ms-blob-type, content-type` |
| Exposed headers | `*` |
| Max age | `3600` |

> If uploads fail with a network error and nothing appears in the function logs,
> this rule is the first thing to check — a missing CORS rule looks exactly like
> the storage account being unreachable.

### 2. Roles and keys

The functions authenticate with the **storage account key**, not a managed
identity — Netlify runs outside Azure, so managed identity is not available.
Copy it from **Storage account → Security + networking → Access keys**.

The Translator resource needs no extra role assignment for this flow: it reads
and writes using the SAS URLs the functions hand it.

---

## Environment variables

Copy [.env.example](.env.example) to `.env` for local development, and set the
same names in **Netlify → Site configuration → Environment variables** for the
deployed site.

| Variable | Notes |
| --- | --- |
| `AZURE_TRANSLATOR_KEY` | Translator resource → Keys and Endpoint |
| `AZURE_TRANSLATOR_ENDPOINT` | The **Document Translation** endpoint, e.g. `https://<resource>.cognitiveservices.azure.com` |
| `AZURE_TRANSLATOR_REGION` | Optional; required for multi-service or regional resources |
| `AZURE_STORAGE_ACCOUNT_NAME` | Storage account name |
| `AZURE_STORAGE_ACCOUNT_KEY` | Storage account access key |
| `AZURE_SOURCE_CONTAINER` | Container uploads land in |
| `AZURE_TARGET_CONTAINER` | Container Azure writes translations to |
| `SIGNING_SECRET` | Any long random string. Generate with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `AZURE_NOTES_CONTAINER` | Optional, defaults to `notes`. Created automatically on first save |
| `AZURE_FILES_CONTAINER` | Optional, defaults to `files`. Created automatically on first upload |
| `AZURE_PLANNER_CONTAINER` | Optional, defaults to `planner`. Created automatically on first save |

`.env` is gitignored. Do not commit real keys.

---

## Running locally

A `.env` already exists with placeholder Azure values and a freshly generated
`SIGNING_SECRET`. Fill in the real Azure credentials and you are ready:

```bash
npm install
npm start                # http://localhost:8888 — UI *and* functions
```

The scheduling rules have unit tests in
[load-plan.spec.ts](src/app/loads/load-plan.spec.ts); run them with
`npx ng test --watch=false --browsers=ChromeHeadless` (needs Chrome).

`npm start` runs `netlify dev`, which serves the Angular dev server and the
functions together so `/api/*` resolves. Plain `ng serve` (`npm run start:ui`,
port 4200) runs the UI only, and every API call will 404.

> **Node version.** `netlify dev` loads `@netlify/angular-runtime`, which
> requires Node `^22.22.0 || ^24.13.1 || >=26`. This machine is on **22.11.0**,
> so `netlify dev` will refuse to start until Node is upgraded. Until then:
>
> ```bash
> npm run serve:functions   # functions alone on :9999, no version constraint
> npm run start:ui          # Angular dev server on :4200
> ```
>
> The deployed site is unaffected — `netlify.toml` pins the build image to
> `NODE_VERSION = "22.22.0"`.

---

## Deploying

```bash
git remote add origin https://github.com/<you>/<repo>.git
git push -u origin main
```

Then in Netlify: **Add new site → Import an existing project**, pick the repo,
and accept the settings from `netlify.toml`:

- Build command: `npm run build`
- Publish directory: `dist/document-translator-2026/browser`
- Functions directory: `netlify/functions`

Set the environment variables listed above **before** the first deploy, then
add the real site URL to the storage account's CORS origins.

---

## Limits

- **40 MB** per document, enforced client- and server-side. The service limit is
  higher for some formats; raise `MAX_FILE_BYTES` in both
  [translation.models.ts](src/app/translation.models.ts) and
  [netlify/lib/azure.mts](netlify/lib/azure.mts) if you need to.
- One document per job. The batch API supports many; the UI deliberately does not.
- Polling gives up after 15 minutes.

## Housekeeping

Nothing deletes old blobs. Both containers grow with every translation. Add a
[lifecycle management rule](https://learn.microsoft.com/azure/storage/blobs/lifecycle-management-overview)
on the storage account to expire blobs after a few days.

**Scope that rule to the source and target containers** (blob prefix filters
`source/` and `target/`). A rule that covers the whole account would also
delete the notes, your stored files and the load plan after the same few days.
