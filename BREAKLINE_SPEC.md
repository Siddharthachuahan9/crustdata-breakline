# Breakline — Detailed Technical & Product Specification

> **Event:** ContextCon Build · Saturday, 19 Dec · Code Freeze: **5:00 PM** · Demos: **5:15 PM**
> **Deployment:** Single Cloudflare Worker (`https://breakline.<account>.workers.dev`) — TypeScript + Hono + Workers Assets + KV + Workers AI + Cron + Native Email
> **Core Promise:** Connect any GitHub repo once → **Breakline** auto-discovers its dependencies, external APIs, and hardcoded AI models → checks **OSV.dev CVEs**, **live official API changelogs (via Crustdata)**, **AI model deprecations (with cheaper replacements)**, and **stale internal docs (`README`/Confluence)** → **auto-raises GitHub Fix PRs** for safe fixes (or explicitly skips auto-PR when risky), **creates prioritized Jira tickets**, and **sends Cloudflare Email alerts**.

---

## 1. Exact Scope & Feature Matrix (What We Build vs. What We Cut)

| Feature | In v1 (Ship by 4:00 PM) | Cut / Stretch (Only if ahead) |
|---|---|---|
| **GitHub Repo Picker + Public Repo URL** | Yes (dropdown from `GITHUB_TOKEN` + paste any `owner/repo` + 1-click Demo Repo) | Full GitHub OAuth App install flow |
| **Auto-Detect Dependencies, APIs & AI Models** | Yes (`package.json`, `requirements.txt`, `pyproject.toml`, `Cargo.toml`, `go.mod` + source/doc line scan) | Full AST parser for 10 languages |
| **Live CVE / Vulnerability Check (OSV.dev)** | Yes (1 batch call to `api.osv.dev/v1/querybatch` + static secret scan) | Deep transitive lockfile graph |
| **Live Official Changelog Discovery & Crawl** | Yes (Crustdata Web Search + GitHub Releases API + HTML fetch + 1h KV cache) | Headless browser scraping |
| **AI Model Deprecation + Cheaper Replacements** | Yes (regex detect `gpt-*`, `claude-*`, `gemini-*`, `llama-*` → shutdown date + drop-in & cheaper swap + % saved) | Live token usage billing import |
| **Stale Docs Detection (`README.md`, `docs/*.md`, Confluence)** | Yes (`README.md` + `docs/*.md` in repo + optional Confluence Cloud REST token) | Notion / Google Docs connectors |
| **Auto-Raise Real GitHub Fix PR** | Yes (branch → commit → PR for safe CVE bumps, model swaps, doc fixes; **explicitly skips** complex refactors) | Multi-file complex AST rewrites |
| **Prioritized Jira Ticket Creation** | Yes (`POST /rest/api/3/issue` with Basic Auth + KV dedupe + preview fallback) | Bi-directional Jira status sync |
| **Cloudflare Email Alerts** | Yes (native `env.SEND_EMAIL` binding + clean alert preview fallback) | Multi-recipient team RBAC |
| **Scheduled Monitoring** | Yes (`wrangler.toml` Cron Trigger `0 */6 * * *` calling the same scan function) | Custom per-repo cron UI |

---

## 2. System Architecture & Request Flow

```mermaid
flowchart TD
    USER["Developer / Judge<br/>(Single-Page Dashboard)"] --> WORKER["Cloudflare Worker<br/>(Hono TypeScript API)"]
    CRON["Cloudflare Cron<br/>(Every 6 Hours)"] --> WORKER

    WORKER --> GH_READ["1. GitHub REST API<br/>(Repo list, tree, manifests, 18 key files & docs)"]
    WORKER --> CONF["1b. Confluence REST API<br/>(Optional internal docs)"]
    GH_READ --> DETECT["2. Deterministic Detector<br/>(Packages + versions, API calls, AI models, secrets)"]

    DETECT --> OSV["3a. OSV.dev Batch API<br/>(1 call -> real CVEs & fixed versions)"]
    DETECT --> CRUST["3b. Crustdata Web API + GitHub Releases<br/>(Auto-find & crawl official changelogs/deprecations)"]

    OSV --> ANALYZE["4. AI + Deterministic Analyzer<br/>(Workers AI Llama-3.3 / Qwen2.5-Coder)"]
    CRUST --> ANALYZE
    CONF --> ANALYZE

    ANALYZE --> KV["5. Cloudflare KV<br/>(Save scan report, cache crawls 1h, dedupe PR/Jira/Email)"]
    ANALYZE --> PR["6a. GitHub Fix PR<br/>(Auto-PR if safe, SKIP if risky)"]
    ANALYZE --> JIRA["6b. Jira Cloud REST API<br/>(P0/P1/P2 ticket with receipts)"]
    ANALYZE --> MAIL["6c. Cloudflare Email<br/>(env.SEND_EMAIL alert)"]
```

---

## 3. Core Data Contracts (TypeScript Interfaces)

```ts
export type Severity = "P0" | "P1" | "P2" | "SKIP";
export type FindingCategory = "security_cve" | "api_breaking" | "model_deprecation" | "stale_doc";

export interface Env {
  BREAKLINE_KV: KVNamespace;
  AI: Ai;
  SEND_EMAIL?: SendEmail;
  GITHUB_TOKEN?: string;
  CRUSTDATA_API_KEY?: string;
  JIRA_BASE_URL?: string;      // e.g. https://yourorg.atlassian.net
  JIRA_EMAIL?: string;
  JIRA_API_TOKEN?: string;
  JIRA_PROJECT_KEY?: string;   // e.g. ENG
  CONFLUENCE_BASE_URL?: string;
  CONFLUENCE_SPACE_KEY?: string;
  ALERT_FROM_EMAIL?: string;
  ALERT_TO_EMAIL?: string;
}

export interface DetectedDependency {
  name: string;
  version: string;             // cleaned semver, e.g. "1.6.0"
  ecosystem: "npm" | "PyPI" | "crates.io" | "Go";
  manifestFile: string;
  line: number;
}

export interface CodeMatch {
  source: "github" | "confluence";
  file: string;
  line: number;
  snippet: string;             // exact offending line
  context: string;             // surrounding +/- 10 lines for AI reasoning
}

export interface ModelReplacement {
  currentModel: string;
  status: "deprecated" | "shutdown_soon" | "legacy_expensive";
  shutdownDate: string | null; // e.g. "2026-07-15"
  dropInModel: string;         // e.g. "claude-sonnet-4-5"
  cheaperModel: string;        // e.g. "claude-haiku-4-5"
  estimatedCostSavingsPct: number; // e.g. 58
  rationale: string;
}

export interface Finding {
  id: string;                  // deterministic hash(repo + category + title + file)
  category: FindingCategory;
  severity: Severity;
  title: string;
  vendor: string;
  reason: string;              // plain-English "Why P0 / P1 / SKIP"
  officialUrl: string;         // clickable CVE / changelog / deprecation URL
  deadline: string | null;
  codeMatches: CodeMatch[];
  staleDocMatches: CodeMatch[];
  modelReplacement?: ModelReplacement;
  fixPlan: {
    safeForAutoPr: boolean;    // TRUE for version bump / model swap / doc fix; FALSE for complex refactor
    skipPrReason?: string;     // shown when safeForAutoPr === false
    targetFile?: string;
    originalText?: string;
    patchedText?: string;
    diffPreview: string;
  };
  actions: {
    prUrl?: string;
    jiraKey?: string;
    jiraUrl?: string;
    emailSentAt?: string;
  };
}

export interface ScanReport {
  scanId: string;
  repo: string;                // "owner/repo"
  branch: string;
  scannedAt: string;
  durationMs: number;
  summary: {
    dependenciesDetected: number;
    modelsDetected: number;
    totalChangesEvaluated: number;
    noiseSkipped: number;
    noiseSkippedPct: number;
    p0Count: number;
    p1Count: number;
    p2Count: number;
    estimatedModelSavingsPct: number;
    prsCreated: number;
    jiraTicketsCreated: number;
    emailsSent: number;
  };
  detectedStack: Array<{
    name: string;
    kind: "api" | "package" | "ai_model";
    version?: string;
    status: "healthy" | "warning" | "critical";
    officialUrl?: string;
  }>;
  findings: Finding[];
}
```

---

## 4. External API Integrations (Exact Calls & Edge-Case Guards)

### A. GitHub REST API (`src/github.ts`)
- **Headers:** `Authorization: Bearer ${token}`, `User-Agent: Breakline-Worker`, `Accept: application/vnd.github+json`
- **1. List Repos (for Seamless Picker):**
  `GET https://api.github.com/user/repos?sort=pushed&per_page=30`
- **2. Fetch Repo Tree (1 call):**
  `GET https://api.github.com/repos/${owner}/${repo}/git/trees/${branch}?recursive=1`
  - Filter strictly to stay under Cloudflare Worker subrequest limits:
    - All manifests (`package.json`, `requirements.txt`, `pyproject.toml`, `Cargo.toml`, `go.mod`)
    - Up to 4 docs (`README.md`, `docs/*.md`)
    - Up to 16 code files (`.ts`, `.js`, `.py`, `.go`, `.rs` — skip `node_modules`, `dist`, `build`, `test`, `*.min.js`, `*.lock`)
- **3. Auto-Raise Fix PR (3 calls):**
  1. Get base branch SHA: `GET /repos/${owner}/${repo}/git/ref/heads/${branch}`
  2. Create branch `breakline/fix-${shortId}`: `POST /repos/${owner}/${repo}/git/refs`
  3. Commit patched file: `PUT /repos/${owner}/${repo}/contents/${targetFile}` (base64 content + current file `sha`)
  4. Open Pull Request: `POST /repos/${owner}/${repo}/pulls` with rich markdown body (CVE/changelog link, exact `file:line`, rationale, Jira key).

### B. OSV.dev Live CVE Batch Scanner (`src/security.ts`)
- **Endpoint:** `POST https://api.osv.dev/v1/querybatch` (**Free, zero auth, 1 subrequest for all dependencies!**)
- **Request:**
  ```json
  {
    "queries": [
      { "package": { "name": "axios", "ecosystem": "npm" }, "version": "1.6.0" },
      { "package": { "name": "urllib3", "ecosystem": "PyPI" }, "version": "1.26.15" }
    ]
  }
  ```
- **Follow-up:** For matched vuln IDs (top 5 max), `GET https://api.osv.dev/v1/vulns/${id}` returns summary, severity, `references[]` (official GHSA/CVE link), and the exact **fixed version** (`affected[].ranges[].events[].fixed`) → feeds directly into **Auto-Raise Fix PR** to bump `package.json` / `requirements.txt`!
- **Static Secret Check (in `detector.ts`, 0 subrequests):** Regex catches hardcoded `sk-...`, `sk-ant-...`, `ghp_...`, `AKIA...`, `sk_live_...` → flags `P0` + safe auto-PR replacing literal secret with `process.env.<VAR>` / `os.environ["<VAR>"]`!

### C. Crustdata Web Search + Official Changelog Discovery (`src/crawler.ts`)
- **KV Cache First:** Key `crawl:${vendor}` with `expirationTtl: 3600` (instant on repeat scans, saves credits).
- **Discovery & Crawl:**
  - Calls **Crustdata Web API** (`https://api.crustdata.com`, with `Authorization: Bearer ${env.CRUSTDATA_API_KEY}` and `x-api-version: 2025-11-01`) to search/scrape official breaking changelogs & deprecation pages for detected vendors (`stripe`, `openai`, `anthropic`, `google-gemini`, `crustdata`, `nextjs`, etc.).
  - Also checks **GitHub Releases API** (`GET https://api.github.com/repos/${org}/${repo}/releases?per_page=5`) for open-source SDKs.
  - Fallback direct `fetch` + HTML tag stripper (trimmed to 6,000 chars) so demos never fail even if a vendor blocks bots.

### D. AI Analyzer & Model Deprecation Engine (`src/analyzer.ts`)
- **Cloudflare Workers AI:** `env.AI.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast", { messages, response_format: { type: "json_object" } })`
- **Deterministic Priority Rubric (Never Left to AI Guesswork):**
  - **`P0 Critical`:** High/Critical CVE OR leaked secret OR breaking API/model shutdown ≤ 30 days OR hits critical path (`billing`, `auth`, `payment`, `checkout`, `agent`) OR ≥ 3 files hit.
  - **`P1 High`:** Moderate CVE OR breaking API/model hitting 1–2 code files OR breaks public docs.
  - **`P2 Medium`:** Non-breaking deprecation, legacy expensive model (e.g., `gpt-4-turbo` → `gpt-4o-mini` saving 85%), or doc-only drift.
  - **`SKIP`:** Changelog item not referenced anywhere in repo or docs.
- **Deterministic Auto-PR Safety Gate (The "Know When to Skip" Rule):**
  - `safeForAutoPr = true` ONLY when:
    - Single-file dependency version bump in manifest (CVE fix), OR
    - Single-line hardcoded AI model string swap, OR
    - Hardcoded secret → env var swap, OR
    - Markdown doc line update.
  - `safeForAutoPr = false` when:
    - Breaking API signature change spanning multiple files or business logic (e.g., Stripe `/v1/charges` → PaymentIntents refactor) → shows **`Auto-PR Skipped: Multi-file billing refactor requires human review`** and creates a **P0 Jira ticket** instead!

### E. Jira Cloud REST API (`src/jira.ts`)
- **Endpoint:** `POST ${JIRA_BASE_URL}/rest/api/3/issue`
- **Auth:** `Authorization: Basic ${btoa(email + ":" + apiToken)}`
- **Deduplication:** Check KV `jira:${repo}:${finding.id}` before creating.
- **Payload:** Maps `P0 → Highest`, `P1 → High`, `P2 → Medium`, includes ADF description with exact `file:line`, official URL, model replacement/CVE info, and PR link if raised.
- **Fallback:** If Jira env vars aren't set, returns a clean `preview: true` Jira ticket object so UI stays functional.

### F. Cloudflare Native Email (`src/email.ts`)
- **Binding in `wrangler.toml`:**
  ```toml
  [[send_email]]
  name = "SEND_EMAIL"
  destination_address = "your-verified-email@example.com"
  ```
- Uses `mimetext` (tiny zero-dep email formatter) + `new EmailMessage(from, to, rawMime)` → `await env.SEND_EMAIL.send(msg)`.
- Deduplicated via KV `email:${repo}:${finding.id}`.

---

## 5. Worker HTTP API Routes (`src/index.ts`)

| Method & Route | Purpose |
|---|---|
| `GET /` | Serves `public/index.html` via Cloudflare Workers Static Assets |
| `GET /api/repos` | Lists user's GitHub repos (for the seamless dropdown picker) + previously scanned repos from KV |
| `POST /api/scan` | Body: `{ repo, branch?, confluenceSpace?, autoPr?, autoJira?, autoEmail? }` → runs full pipeline, saves `ScanReport` to KV, returns JSON |
| `GET /api/scans/:owner/:repo` | Loads latest saved `ScanReport` from KV (instant dashboard load on repo switch!) |
| `POST /api/action/pr` | Body: `{ repo, findingId }` → creates branch, commits patch, opens real GitHub PR, updates KV report |
| `POST /api/action/jira` | Body: `{ repo, findingId }` → creates real Jira ticket, updates KV report |
| `POST /api/action/email` | Body: `{ repo, findingId? }` → sends Cloudflare Email alert for finding or full P0/P1 digest |
| `POST /api/config` | Saves optional runtime Confluence / Jira / Alert Email settings in KV (for the Integrations drawer) |
| `scheduled()` | Cloudflare Cron (`0 */6 * * *`) — re-scans all connected repos in KV, fires Email/Jira/PR only for *new* unalerted findings |

---

## 6. KV Storage Schema (`BREAKLINE_KV`)

- `repos:connected` → `string[]` (list of `"owner/repo"` shown in left sidebar + scanned by Cron)
- `scan:<owner>/<repo>` → latest `ScanReport` JSON
- `crawl:<vendor>` → cached official changelog text + URL (TTL: `3600s`)
- `dedupe:pr:<owner>/<repo>:<findingId>` → PR URL (prevents duplicate PRs)
- `dedupe:jira:<owner>/<repo>:<findingId>` → Jira key + URL (prevents duplicate tickets)
- `dedupe:email:<owner>/<repo>:<findingId>` → timestamp (prevents duplicate emails)
- `config:integrations` → optional user-entered Jira/Confluence/Email overrides

---

## 7. Demo Repo Design (`breakline-demo-app` on Your GitHub)

Create **1 tiny public repo** (~5 files) so your stage demo is 100% deterministic, fast, and hits EVERY feature in one click:

1. **`package.json`** — Includes:
   - `axios: "1.6.0"` *(triggers a **real live OSV.dev CVE** with known fixed version → **Auto-Raises Real GitHub Fix PR!**)*
   - `stripe: "12.0.0"`, `openai: "4.0.0"`, `@anthropic-ai/sdk: "0.20.0"`
2. **`src/agent.ts`** — Hardcodes deprecated AI models:
   - `model: "claude-3-5-sonnet-20240620"` *(triggers **P0 Model Deprecation** + drop-in & cheaper swap + **Auto-PR!**)*
   - `model: "gpt-4-turbo-preview"` *(triggers **P1 Model Deprecation** + cheaper replacement showing **~60% savings**)*
3. **`src/billing.ts`** — Calls legacy Stripe `/v1/charges` API *(triggers **P0 Breaking API Change** — complex billing refactor → **Explicitly Skips Auto-PR** & creates **P0 Jira Ticket**!)*
4. **`src/crustdata.ts`** — Calls `https://api.crustdata.com` missing `x-api-version` header *(meta nod to the hosts!)*
5. **`README.md`** — References old model `claude-3-5-sonnet-20240620` and `/v1/charges` *(triggers **Stale Doc Detection**!)*

---

## 8. Execution Schedule (12:30 PM → 5:00 PM Code Freeze)

> **4.5 hours left — target working end-to-end Bell Ring by 3:30 PM, leaving 1.5 hours for polish & demo rehearsal!**

| Time | Milestone | Done When |
|---|---|---|
| **12:30 – 1:00** | **Scaffold + Demo Repo + KV** | `breakline/` Worker created, KV namespace bound, `wrangler deploy` live on `workers.dev`, `breakline-demo-app` pushed to GitHub. |
| **1:00 – 1:45** | **GitHub Scanner + Detector + OSV.dev** | `GET /api/repos` lists repos; `detector.ts` extracts packages, APIs & AI models with exact `file:line`; `security.ts` returns real live CVEs from OSV.dev in 1 batch call. |
| **1:45 – 2:30** | **Crustdata Crawler + AI Analyzer** | `crawler.ts` finds & crawls official changelogs + KV cache; `analyzer.ts` scores `P0`/`P1`/`P2`/`SKIP`, generates diffs, model replacements, and `safeForAutoPr` flags. |
| **2:30 – 3:15** | **GitHub Auto-PR + Jira + Cloudflare Email** | Clicking/calling PR opens a **real PR** on `breakline-demo-app`; Jira creates a **real ticket**; Cloudflare Email lands in your **real inbox**. |
| **3:15 – 4:00** | **Seamless 1-Screen Dashboard** | `public/index.html` wired with Repo Picker, 5-step progress bar, KPI strip, filter tabs, diff cards, 1-click PR/Jira/Email buttons, and Integrations drawer → **RING THE BELL!** |
| **4:00 – 5:00** | **Polish + Confluence + Rehearsal** | Add Confluence connector, verify Cron handler, test 1 random public repo (judge test), rehearse 3-minute demo twice before **5:00 PM code freeze**. |

---

## 9. 3-Minute Stage Demo Script (5:15 PM)

1. **0:00 – 0:30 (The Hook):** *"Production apps break silently from 3 things nobody tracks well: newly reported CVEs, breaking vendor API changelogs, and AI model shutdowns — while internal docs rot. We built **Breakline** on Cloudflare Workers."*
2. **0:30 – 1:15 (1-Click Seamless Scan):**
   - Open `https://breakline.<account>.workers.dev` → pick `breakline-demo-app` from the GitHub dropdown.
   - Watch the live stepper: detects packages, APIs, and AI models → queries OSV.dev + crawls official changelogs via Crustdata → filters out **~90% irrelevant changelog noise (`SKIP`)**.
3. **1:15 – 2:30 (Real Work End-to-End):**
   - **Security CVE (`axios@1.6.0`):** Click **Raise Fix PR** → open the **real GitHub PR** live on stage!
   - **Deprecated AI Model (`claude-3-5-sonnet-20240620`):** Show shutdown date, drop-in + **~55% cheaper replacement**, exact `src/agent.ts` + stale `README.md` diff.
   - **Complex Breaking API (`src/billing.ts`):** Highlight **`Auto-PR Skipped — Multi-file billing refactor needs human review`** → click **Create Jira Ticket** → show the **real P0 ticket** on Jira + **live Cloudflare Email alert** in your inbox!
4. **2:30 – 3:00 (Live Judge Test):** *"Give me any public GitHub repo URL — let's scan it live right now."*
