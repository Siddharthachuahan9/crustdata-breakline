# Breakline: High-Level Design

> Read with [BREAKLINE_SPEC.md](./BREAKLINE_SPEC.md) (scope, exact contracts, schedule) and [BREAKLINE_SEQUENCE_DIAGRAMS.md](./BREAKLINE_SEQUENCE_DIAGRAMS.md) (step-by-step flows).
> External facts in this file were checked against live docs or live API calls on 19 Dec 2026, and each links to its source. What we could not check is listed in section 11.

## 1. What we are building

Breakline scans one GitHub repo and tells the team three things: what is about to break (vulnerable packages, removed vendor APIs, retired AI models), what could cost less (AI models), and which of those it can fix right now with a real pull request.

Five rules keep the design small:

1. **Evidence first.** Every finding points to an official source (advisory, changelog, deprecation page) and to an exact `file:line` in the repo. No source or no match means no finding.
2. **Code decides, the model explains.** Severity, matching, patches and the PR decision are plain code. The LLM only turns changelog text into structured items and writes the one-paragraph reason.
3. **Fix only what is safe.** Three fix types can become a PR. Everything else becomes a ticket, with the reason shown on the card.
4. **One Worker, few parts.** One Worker, one KV namespace, one cron trigger. No queue and no database today.
5. **A failed source never kills the scan.** If Crustdata, OSV or Workers AI fails, the report still ships with a warning.

## 2. Architecture

```mermaid
flowchart TD
    UI["Dashboard<br/>public/index.html"] -->|"POST /api/scan, progress streamed back"| API["Worker<br/>Hono API + access key check"]
    CRON["Cron trigger<br/>every 6 hours"] --> API
    API --> R

    subgraph PIPE["runScan: one function, five steps"]
        direction TB
        R["1. Repo reader"] --> D["2. Detector<br/>packages, models, API symbols, secrets"]
        D --> S1["3a. Dependency scanner"]
        D --> S2["3b. AI model scanner"]
        D --> S3["3c. API change scanner"]
        D --> S4["3d. Docs scanner"]
        S1 --> F["4. Finding engine<br/>severity, confidence, safety gate"]
        S2 --> F
        S3 --> F
        S4 --> F
        F --> SAVE["5. Save report"]
    end

    R --> GH["GitHub REST API"]
    S1 --> OSV["OSV.dev"]
    S2 --> CD["Crustdata<br/>Web Search + Web Fetch"]
    S3 --> CD
    S3 --> AI["Workers AI<br/>JSON mode"]
    SAVE --> KV[("KV<br/>reports, cache, dedupe")]

    API -->|"POST /api/action/pr"| PRC["PR creator"]
    PRC --> GH
    API -->|"POST /api/action/jira"| JIRA["Jira Cloud"]
    API -->|"POST /api/action/email"| MAIL["Cloudflare Email"]
```

### How a scan runs: one streamed request

The old spec returned the whole report at the end of `POST /api/scan`, so the 5-step progress bar had nothing to show. We compared four ways to run a scan:

| Option | How it works | Verified limit | Verdict |
|---|---|---|---|
| A. One blocking request (old spec) | Report returned at the end | No time limit while the client stays connected | No progress for the stepper |
| B. Respond, then finish in `waitUntil` | Background work after the response | Stops 30 seconds after the response | Too short for crawl plus LLM |
| **C. Streamed request (chosen)** | Same request, one JSON line streamed as each step ends | No time limit while the client stays connected. 10,000 subrequests and 30 s CPU on Workers Paid | Live stepper, no extra services |
| D. Queue consumer plus D1 | Job row, queue message, UI polls | Consumer runs up to 15 minutes | Right for many users at once. More setup than today needs |

Source: [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [Queues limits](https://developers.cloudflare.com/queues/platform/limits/).

With C we accept that closing the tab cancels the scan and nothing retries it. For a demo and a small team that is fine. Section 10 says when to move to D.

**We need the Workers Paid plan (5 USD a month minimum).** The Free plan allows 10 ms of CPU per invocation and 50 subrequests. One scan reads and parses up to 26 files, which does not fit in 10 ms. The same 10 ms applies to cron runs and queue consumers on Free, so a queue would not avoid it. Source: [limits](https://developers.cloudflare.com/workers/platform/limits/), [pricing](https://developers.cloudflare.com/workers/platform/pricing/).

Streaming takes a few lines on each side:

```ts
// Worker (Hono)
import { stream } from "hono/streaming";
app.post("/api/scan", (c) =>
  stream(c, async (s) => {
    const emit = (e: ScanEvent) => s.write(JSON.stringify(e) + "\n");
    await runScan(c.env, await c.req.json(), emit); // emits progress, then { type: "done", report }
  })
);

// Browser
const reader = res.body.getReader();
const dec = new TextDecoder();
let buf = "";
for (;;) {
  const { value, done } = await reader.read();
  if (done) break;
  buf += dec.decode(value, { stream: true });
  const lines = buf.split("\n");
  buf = lines.pop();
  lines.filter(Boolean).forEach((l) => onEvent(JSON.parse(l)));
}
```

## 3. The scan pipeline

| Step | Module | What it does | External calls (worst case) |
|---|---|---|---|
| 1. Read repo | `github.ts` | Repo info, file tree, pick and fetch the files that matter | 2 + up to 26 to GitHub |
| 2. Detect | `detector.ts` | Packages, model IDs, API symbols, secrets, each with `file:line` and a match kind | none |
| 3. Scan | `security.ts`, `models.ts`, `crawler.ts`, `docs.ts` | Four scanners in parallel (`Promise.all`) | OSV up to 11, npm up to 5, Crustdata up to 9 on a cold cache (4 vendors), Workers AI 1 per vendor |
| 4. Decide | `analyzer.ts` | Match, severity, confidence, safety gate, patch text | 1 Workers AI call to write reasons (optional) |
| 5. Save | `index.ts` | Write the report to KV, stream the final line | 1 KV write |

A cold-cache scan makes about 50 outbound calls. That is far under the Paid limit of 10,000 and right at the Free limit of 50. A Worker can have 6 connections waiting for headers at once; extra ones queue by themselves, so plain `Promise.all` is fine.

## 4. The scanners: how to build each one

### 4.1 Repo reader (`src/github.ts`)

Goal: get the few files that matter.

1. `GET /repos/{owner}/{repo}` gives `default_branch` and `permissions.push`. Save `permissions.push` as `canOpenPr`. The PR button is enabled only when it is true, because a pasted public repo is usually not ours to push to.
2. `GET /repos/{owner}/{repo}/git/trees/{branch}?recursive=1` gives the file list. If the answer has `truncated: true`, add a warning to the report.
3. Pick files:
   - every manifest (`package.json`, `requirements.txt`, `pyproject.toml`, `Cargo.toml`, `go.mod`) and `package-lock.json`
   - `README.md` plus up to 3 `docs/*.md`
   - up to 16 code files (`.ts`, `.js`, `.py`, `.go`, `.rs`), ranked by path keywords: `agent`, `llm`, `ai`, `model`, `billing`, `payment`, `stripe`, `api`, `client`, `config`. Skip `node_modules`, `dist`, `build`, tests, `*.min.js` and files over 100 KB.
4. Fetch each file with `GET /repos/{owner}/{repo}/contents/{path}?ref={branch}` and the header `Accept: application/vnd.github.raw+json`. That returns the raw text, so there is no base64 step.

Always send the token. Without it GitHub allows 60 requests an hour per IP, and Worker IPs are shared.

### 4.2 Dependency scanner (`src/security.ts`)

Goal: one finding per vulnerable package, with a version that fixes every advisory.

1. **Get the real version.** Read `package-lock.json` first (`packages["node_modules/<name>"].version`). `"axios": "^1.6.0"` in `package.json` does not say what is installed. With no lockfile, strip the range prefix and mark the dependency `versionSource: "manifest"`.
2. **One batch call for all packages:**

   ```json
   POST https://api.osv.dev/v1/querybatch
   { "queries": [ { "package": { "name": "axios", "ecosystem": "npm" }, "version": "1.6.0" } ] }
   ```

   The answer keeps the order of the queries and holds only `id` and `modified` per advisory. It has no severity and no fixed version.
3. **One call per vulnerable package (cap 5 packages):** `POST https://api.osv.dev/v1/query` with `{ "package": {...}, "version": "1.6.0" }` returns the full records. If the answer has `next_page_token`, call again with `page_token`.
4. **Read two things from the records:** severity is the highest `database_specific.severity` (`LOW`, `MODERATE`, `HIGH`, `CRITICAL`). Fixed versions are in `affected[].ranges[].events[].fixed` for this package.
5. **Pick the target version:** the highest `fixed` value that shares the installed major. Then check it: one more `/v1/query` for the target must return zero advisories, and `GET https://registry.npmjs.org/<name>/<target>` must return 200.
6. **Emit one finding per package** that lists every advisory ID.

Verified today with live calls: `axios@1.6.0` has 31 advisories (13 high, 17 moderate, 1 low). Their fixes range from 1.7.4 to 1.20.0. `axios@1.20.0` has zero advisories and is published on npm. `stripe@12.0.0`, `openai@4.0.0` and `@anthropic-ai/sdk@0.20.0` have none.

This is why the old plan of "details for the top 5 advisory IDs" does not work: 5 of 31 could give 1.7.4 as the fix and leave 30 advisories open, and one finding per CVE would put 31 cards on the dashboard for one package.

PR rule: `auto_pr` when the target is in the same major. If the repo has a lockfile, open the PR as a draft and say "run `npm install` to refresh the lockfile". A major bump is `needs_approval`.

### 4.3 AI model scanner (`src/models.ts`)

Goal: flag retired or retiring models with the provider's own replacement, and suggest a cheaper model only when it fits.

1. **Detect.** Find model IDs inside string literals in code, config and docs:

   ```ts
   /["'`](gpt-[\w.-]+|claude-[\w.-]+|gemini-[\w.-]+|llama-[\w.-]+)["'`]/g
   ```

   For each hit, note what the call site uses in the 15 lines around it: `tools` or `functions`, `response_format` or `json_schema`, image input, `stream`.
2. **Lifecycle table.** Keep a small seed file `data/model-lifecycle.json` with rows `{ model, status, shutdownDate, replacement, sourceUrl, verifiedAt }`. Refresh it from the official pages: one Crustdata Web Fetch call with both URLs, cached in KV for 6 hours. The pages are tables, so plain code can parse them: in each table row, the first code-formatted token is the model, the second is the replacement, and the first date is the shutdown date. No LLM is needed. If parsing returns nothing, keep the seed rows and add a warning.
   - Anthropic: [model deprecations](https://platform.claude.com/docs/en/about-claude/model-deprecations)
   - OpenAI: [deprecations](https://developers.openai.com/api/docs/deprecations)
3. **Lifecycle finding.** The model is retired or has a shutdown date. Severity comes from the date (section 5). The fix is the provider's listed replacement. Evidence is the page URL plus the row text.
4. **Cost finding.** The model is active and `data/model-prices.json` has a cheaper model from the same provider. Savings = 1 − (cheaper price / current price), where price = (3 × input + 1 × output) / 4 per million tokens. Show that assumption on the card, with the price page URL and the date we read it.
5. **Fit check for a cheaper model.** The candidate must support everything seen at the call site (tools, JSON schema, vision). If the repo has `breakline.evals.json` and the provider key is set, run up to 10 cases on the candidate and show `passed / cases`. Otherwise the card says "not evaluated".

Verified today on the official pages: `claude-3-5-sonnet-20240620` was retired on 28 Oct 2025 and the listed replacement is `claude-sonnet-5-5`. `gpt-4-turbo-preview` points to `gpt-4-0125-preview`, which was shut down on 26 Mar 2026; the listed replacement is `gpt-5`, or `gpt-4.1` for latency-sensitive tasks. The old spec's examples (`claude-sonnet-4-5`, shutdown `2026-07-15`) do not match those pages, which is why replacements must be read from the page and never typed from memory.

PR rule: retired or retiring model to the official replacement is `auto_pr` (a one-line swap). A cheaper model is always `needs_approval`: one click after a human has looked at the evidence.

### 4.4 API change scanner (`src/crawler.ts`, `src/analyzer.ts`)

Goal: report a vendor change only when the repo really calls the thing that changed.

1. **Detect usage.** Vendors come from the manifests (`stripe`, `openai`, `@anthropic-ai/sdk`). Symbols come from code: REST paths (`/v1/...`), SDK calls (`stripe.invoices.x(`), headers, pinned API versions.
2. **Vendor registry.** A seed file `data/vendors.json`: `{ vendor, officialDomain, changelogUrl }`. The official domain is the trust anchor. A page on any other domain is never evidence.
3. **Get the changes, in two layers.**
   - **Seed rules first** (works with no crawl, build this in 20 minutes): `data/change-rules.json` with rows `{ vendor, symbol, kind, effective, sourceUrl, fixHint }`, each one checked by hand. Two rules verified today are in the table below.
   - **Live discovery on top:** Crustdata Web Search limited to the official domain, then Crustdata Web Fetch for the top 3 URLs, then Workers AI turns the text into items. Cache per vendor in KV for 1 hour.
4. **Match.** Compare change symbols with repo symbols. Give every hit a kind: `call_site`, `import`, `config`, `test`, `doc`, `comment`.
5. **Emit.** A finding needs at least one hit in real code (`call_site`, `import`, `config`). Hits only in docs or comments go to the docs scanner. A change with no hit is `SKIP` and counts as filtered noise.

Seed rules verified today:

| Vendor | Symbol | Change | Source |
|---|---|---|---|
| Stripe | `/v1/invoices/upcoming`, `/v1/invoices/upcoming/lines` | Removed in API version `2025-03-31.basil`. Replaced by the Create Preview Invoice API, which needs different parameters | [Stripe changelog](https://docs.stripe.com/changelog/basil/2025-03-31/invoice-preview-api-deprecations.md) |
| Crustdata | Call to `api.crustdata.com` with no `x-api-version` header | The header is required on every request. Web endpoints answer 400 without it | [API introduction](https://docs.crustdata.com/openapi-specs/2025-11-01/introduction.md), [Web Search reference](https://docs.crustdata.com/web-docs/search/reference.md) |

Crustdata calls, exactly as documented:

```
POST https://api.crustdata.com/web/search/live
authorization: Bearer <CRUSTDATA_API_KEY>
x-api-version: 2025-11-01
content-type: application/json

{ "query": "breaking changes deprecation changelog", "site": "docs.stripe.com", "sources": ["web"] }
-> { "success": true, "results": [ { "source": "web", "title": "...", "url": "...", "snippet": "...", "position": 1 } ], "metadata": {...} }

POST https://api.crustdata.com/web/enrich/live
{ "urls": ["https://docs.stripe.com/changelog"] }          // 1 to 10 URLs
-> [ { "success": true, "url": "...", "title": "...", "content": "<html>...", "http_status": 200 } ]
```

- Set `site` in the body or put `site:` in `query`, never both.
- The fetch answer is an array and its order can differ from the request. Match by `url`, and check `success` on every entry.
- Cost: 1 credit per started 10 search results, 1 credit per fetched page, failed URLs are free. Fetch allows 10 requests a minute, so send all URLs in one request.
- `402` means out of credits. `429` and `503` carry `Retry-After`. On any of them, skip live discovery, keep the seed rules and add a warning.
- The content is server-side HTML. Pages that render with JavaScript can come back nearly empty.

Sources: [Web Search reference](https://docs.crustdata.com/web-docs/search/reference.md), [Web Fetch](https://docs.crustdata.com/web-docs/fetch/introduction.md), [pricing](https://docs.crustdata.com/general/pricing.md).

LLM extraction, kept on a short leash:

1. Strip `<script>`, `<style>` and tags. Keep only text around the words `breaking`, `removed`, `deprecat` and `sunset` (500 characters each side), up to 6,000 characters.
2. Call `env.AI.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast", { messages, response_format: { type: "json_schema", json_schema } })` and ask for `{ items: [{ title, kind, symbols[], effectiveDate, quote }] }`.
3. Keep an item only if `quote` appears word for word in the text we sent and `symbols` is not empty. This is how we stop the model from inventing a change.
4. JSON mode can fail with `JSON Mode couldn't be met`, and it does not stream. On failure, skip that vendor with a warning. Source: [Workers AI JSON mode](https://developers.cloudflare.com/workers-ai/features/json-mode/).

PR rule: `manual_only`. An API migration changes parameters and business logic, so it becomes a Jira ticket.

### 4.5 Docs scanner (`src/docs.ts`)

Goal: catch docs that still mention something retired or removed. It makes no calls of its own.

1. Take the retired models from 4.3 and the removed or deprecated symbols from 4.4.
2. Search `README.md` and `docs/*.md` for them.
3. If the same symbol also has a code finding, attach the doc lines to that finding as `staleDocMatches`, so one PR fixes code and docs together.
4. If only the docs are stale, emit a `stale_doc` finding (P2).

PR rule: a doc line change is `auto_pr` only when the code is already fixed or is fixed in the same PR. We never update docs to describe a model the code does not use yet. Confluence comes later.

### 4.6 Secret scanner (inside `detector.ts`): detect and alert only

```
sk-ant-[A-Za-z0-9_-]{20,}     Anthropic (test before the next line)
sk-[A-Za-z0-9_-]{20,}         OpenAI
ghp_[A-Za-z0-9]{36}           GitHub token
AKIA[0-9A-Z]{16}              AWS access key id
sk_live_[A-Za-z0-9]{24,}      Stripe live key
```

- Skip placeholders (`xxxx`, `your-api-key`, `example`) and `.env.example`.
- Mask at once. Keep only the type, the first 4 characters, the length and a SHA-256 fingerprint. The raw value must never reach KV, logs, an LLM prompt, a PR, a ticket or an email.
- The finding is P0 and `manual_only`. The card shows a checklist: revoke the key, issue a new one, move it to a secret store.
- No auto-PR. Moving a committed key into an env var does not make the leaked key safe, and a PR would suggest the problem is solved.
- Do not put a real-looking key in the demo repo. GitHub push protection may reject the push.

## 5. Finding engine

### Severity (one table, no model involved)

| Severity | When |
|---|---|
| **P0** | Leaked secret. High or critical advisory in a runtime dependency. API or model already removed, or removed within 30 days, and the repo has a real call site |
| **P1** | Moderate advisory. Removal in 31 to 90 days. Breaking change with a real call site but no forced date |
| **P2** | Low advisory or dev-only dependency. Deprecation more than 90 days away or with no date. Cheaper model available. Stale docs only |
| **SKIP** | The change is not referenced anywhere in the repo |

One modifier: a P1 whose call site is under `billing`, `auth`, `payment` or `checkout` becomes P0. The old rubric also listed `agent` as a critical path and let any rule fire on its own, so a cheaper-model hint in `src/agent.ts` could come out P0. This table removes that conflict.

### Confidence

`confidence = sourceWeight × bestMatchWeight`. Show it as High (0.8 and up), Medium or Low.

| Source | Weight | | Match kind | Weight |
|---|---|---|---|---|
| Advisory or official docs | 1.0 | | `lockfile`, `call_site` | 1.0 |
| Seed rule | 0.9 | | `manifest`, `import` | 0.8 |
| | | | `config` | 0.7 |
| | | | `test` | 0.4 |
| | | | `doc` | 0.3 |
| | | | `comment` | 0.1 |

A simple way to set the match kind without a parser: files under `docs/` or ending in `.md` are `doc`; paths with `test` or `spec` are `test`; lines starting with `//`, `#` or `*` are `comment`; lines with `import` or `require(` are `import`; `.json`, `.yaml`, `.toml` and `.env` files are `config`; the rest is `call_site`.

### Safety gate: who may open a PR

```mermaid
flowchart TD
    A["Finding with a proposed fix"] --> B{"Leaked secret or API migration?"}
    B -- yes --> M["manual_only<br/>ticket, no PR"]
    B -- no --> C{"One file, text replaced by code rules,<br/>original text still in the file?"}
    C -- no --> M
    C -- yes --> D{"Which fix?"}
    D -- "dependency bump" --> E{"Same major and target has no advisories?"}
    E -- yes --> AUTO["auto_pr"]
    E -- no --> N["needs_approval"]
    D -- "retired model to official replacement" --> AUTO
    D -- "cheaper model" --> N
    D -- "doc line" --> G{"Code already fixed, or fixed in this PR?"}
    G -- yes --> AUTO
    G -- no --> N
```

The decision is one of three values and replaces the old `safeForAutoPr` boolean. The card always lists the reasons, for example "Auto-PR skipped: API migration changes request parameters".

| Decision | Meaning |
|---|---|
| `auto_pr` | PR opens on one click, or by itself when `autoPr` is on. Never merged by Breakline |
| `needs_approval` | Draft PR opens only after an explicit click, with the warning in the body |
| `manual_only` | No PR. Jira ticket and alert |

## 6. Actions

**Fix PR, 5 GitHub calls** (the old spec said 3 and listed 4):

1. `GET /repos/{o}/{r}/git/ref/heads/{base}` for the base SHA
2. `POST /repos/{o}/{r}/git/refs` with `{ "ref": "refs/heads/breakline/fix-<id>", "sha": "<base sha>" }`. A 422 means the branch exists: reuse it.
3. `GET /repos/{o}/{r}/contents/{file}?ref=breakline/fix-<id>` for the text and the file `sha`
4. Check that `originalText` is still in the file, replace it, then `PUT /repos/{o}/{r}/contents/{file}` with `{ message, content (base64), sha, branch }`
5. `POST /repos/{o}/{r}/pulls` with `{ title, head, base, body, draft }`

The PR body holds the evidence links, each `file:line`, the reason, and "to roll back, revert this commit". Token: a fine-grained personal access token limited to the demo repos, with Contents read/write, Pull requests read/write and Metadata read.

**Jira:** `POST {JIRA_BASE_URL}/rest/api/3/issue` with `Authorization: Basic base64(email:api_token)`. Map P0 to Highest, P1 to High, P2 to Medium, and add labels `breakline` and `p0`. If Jira answers 400 for `priority`, retry once without it. With no Jira settings, return `{ preview: true, ... }` so the UI still works.

**Email:** the current Cloudflare API is a builder call, so `mimetext` and `EmailMessage` are not needed:

```ts
await env.SEND_EMAIL.send({ to: env.ALERT_TO_EMAIL, from: env.ALERT_FROM_EMAIL, subject, text, html });
```

The sender domain must be set up for email on the Cloudflare account (`E_SENDER_DOMAIN_NOT_AVAILABLE` otherwise). On Workers Free only verified destination addresses can receive. Paid includes 3,000 emails a month. If the team has no domain on Cloudflare, skip email and show the preview. Source: [Email Sending Workers API](https://developers.cloudflare.com/email-routing/email-workers/send-email-workers/), [pricing](https://developers.cloudflare.com/email-service/platform/pricing/).

## 7. API contract review: what was wrong in the old spec

| Contract in the old spec | What we found | Fix |
|---|---|---|
| `POST /api/scan` returns the report at the end | The stepper has nothing to show | Stream one JSON line per step |
| All routes open on a public `workers.dev` URL | The Worker holds a GitHub token that can write. Anyone with the URL could list repos, read code snippets and open PRs | `ACCESS_KEY` on every `/api/*` route |
| `POST /api/config` saves Jira and Confluence settings | A caller could set the Jira base URL to their own server, and the Worker would send it the Jira token | Config accepts only on/off toggles. URLs and tokens come from Worker secrets |
| OSV details for the top 5 advisory IDs | `axios@1.6.0` alone has 31 advisories, fixed between 1.7.4 and 1.20.0 | `/v1/query` per package, one finding per package |
| `version` is "cleaned semver" from the manifest | A range is not the installed version | Lockfile first, `versionSource` recorded |
| Secret found, then auto-PR to an env var | Does not revoke the leaked key | Detect, mask, alert. No PR |
| "Crustdata Web API" with no endpoints | Real endpoints are `/web/search/live` and `/web/enrich/live` | Section 4.4 |
| Email with `mimetext` and `EmailMessage` | Current API is `send({ to, from, subject, text, html })` | Section 6 |
| GitHub fix PR in "3 calls" | It takes 5 | Section 6 |
| Model examples typed by hand | Both demo models are already retired, and the listed replacements differ | Read lifecycle from the official pages |
| Stripe `/v1/charges` as a P0 breaking change | Stripe says the Charges API is unsupported but "not going away" ([older APIs](https://docs.stripe.com/payments/older-apis.md)) | Use `/v1/invoices/upcoming`, which was removed |
| `Finding.id = hash(repo + category + title + file)` | The title can change between scans, which would create duplicate PRs, tickets and emails | Hash a stable `ruleKey` instead |
| `safeForAutoPr: boolean` | There are three outcomes | `fixPlan.decision` plus `reasons[]` |
| Dedupe keys named `jira:...` in one section and `dedupe:jira:...` in another | Two names for one key | `dedupe:<kind>:<repo>:<findingId>` everywhere |
| `CodeMatch.context`, 10 lines each side for the LLM | The LLM no longer reads repo code. Storing it adds size and leak risk | Keep `snippet` only |

## 8. Storage: KV only

| Key | Value | TTL |
|---|---|---|
| `repos:connected` | `string[]` of `owner/repo` | none |
| `scan:<owner>/<repo>` | latest `ScanReport` | none |
| `crawl:<vendor>` | change items plus source URLs | 1 hour |
| `lifecycle:<provider>` | parsed model lifecycle rows | 6 hours |
| `dedupe:pr:<owner>/<repo>:<findingId>` | PR URL | none |
| `dedupe:jira:<owner>/<repo>:<findingId>` | ticket key and URL | none |
| `dedupe:email:<owner>/<repo>:<findingId>` | sent time | none |
| `config:toggles` | `{ autoPr, autoJira, autoEmail }` | none |

What KV is good for here: caches, the latest report per repo, and dedupe when one person clicks. What it is not good for: KV is eventually consistent (a write can take 60 seconds or more to show in other locations) and allows one write a second per key. So two people clicking "Raise Fix PR" at the same moment could both pass the dedupe check. The GitHub 422 on an existing branch catches the PR case. Sources: [How KV works](https://developers.cloudflare.com/kv/concepts/how-kv-works/), [KV limits](https://developers.cloudflare.com/kv/platform/limits/).

## 9. Security

1. **Access key.** Every `/api/*` route needs `Authorization: Bearer <ACCESS_KEY>`. The UI asks once and keeps it in `sessionStorage`. Turning on Cloudflare Access for the `workers.dev` URL is the no-code alternative.
2. **Small GitHub token.** Fine-grained, limited to the demo repos. Not a classic token with the `repo` scope.
3. **Secrets only in Worker secrets.** Nothing sensitive in KV, and no user-supplied URL is ever combined with a stored token.
4. **Repo text is untrusted.** Render snippets with `textContent`, never `innerHTML`. Repo text and web pages never go to the LLM as instructions, and LLM output never chooses an action.
5. **Leaked secrets stay masked** from the moment they are detected (section 4.6).

## 10. Limits we checked, and what comes after the hackathon

| Limit | Value | Source |
|---|---|---|
| CPU per invocation | Free 10 ms. Paid 30 s by default, up to 5 min | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) |
| Subrequests per invocation | Free 50. Paid 10,000 | same |
| Request duration | No limit while the client is connected. `waitUntil` adds 30 s | same |
| Cron and queue consumer duration | 15 minutes | same |
| KV | 1 write a second per key. Free 1,000 writes a day | [KV limits](https://developers.cloudflare.com/kv/platform/limits/) |
| Workers AI JSON mode | Works on `@cf/meta/llama-3.3-70b-instruct-fp8-fast`. Can fail. No streaming | [JSON mode](https://developers.cloudflare.com/workers-ai/features/json-mode/) |
| Crustdata Web Fetch | 10 requests a minute, 10 URLs per request | [Web Fetch](https://docs.crustdata.com/web-docs/fetch/introduction.md) |

| Today | Later, and what triggers it |
|---|---|
| Streamed request | Queue consumer when scans must survive a closed tab or retry by themselves |
| KV for everything | D1 tables for scans, findings and actions when several people use it at once (a unique key gives real dedupe) |
| One GitHub token | GitHub App with per-install tokens when a second team wants in |
| Seed rules plus live discovery for 4 vendors | More vendors, with the official domain looked up through the Crustdata Company Identify API |
| Up to 10 eval cases, optional | A real benchmark: more cases, cost per successful task, latency |
| README and `docs/*.md` | Confluence and Notion |

## 11. Not verified today

- Jira Cloud create-issue behaviour (section 6) is from the public API as we know it. We did not call it today.
- Model prices. `data/model-prices.json` must be filled from the provider pricing pages, with the URL and date on each row. No savings figure in any doc is real until then.
- The Gemini deprecation page is not in the lifecycle list yet. Add it the same way as the other two.
- GitHub push protection behaviour for fake keys in a demo repo.
- The Hono streaming snippet in section 2 follows the `hono/streaming` helper as we know it from Hono v4. Check it against the installed version.
