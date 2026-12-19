# Breakline — Detailed Technical & Product Specification

> **Event:** ContextCon Build · Saturday, 19 Dec · Code Freeze: **5:00 PM** · Demos: **5:15 PM**
> **Deployment:** Single Cloudflare Worker (`https://breakline.<account>.workers.dev`) — TypeScript + Hono + Workers Assets + KV + Workers AI (`@cf/openai/gpt-oss-120b`) + Cron + Native Cloudflare Email
> **Core Promise:** Connect your GitHub account with a PAT → pick any repo → **Breakline** auto-discovers its dependencies, external APIs, and hardcoded AI models → checks **newly reported CVEs (OSV.dev)**, **live official API changelogs (Crustdata)**, **deprecated AI models (with cheaper replacements)**, and **stale repo docs (`README.md`, `docs/*.md`)** → **auto-raises a real GitHub Fix PR** for safe fixes (or explicitly skips auto-PR when risky) and **sends Cloudflare Email alerts**.

---

## 1. Exact Scope & Feature Matrix (Minimal, Focused v1)

| Feature | In v1 (Ship by 4:00 PM) | Out of Scope (Cut for Speed) |
|---|---|---|
| **GitHub PAT Connect** | Yes (minimal Connect screen accepting GitHub PAT + optional `GITHUB_TOKEN` Worker Secret fallback; sent via `X-GitHub-Token` HTTPS header, never logged) | GitHub OAuth App / GitHub App install |
| **Seamless Repo Picker** | Yes (lists all user repos from PAT with search + click, plus paste any public `owner/repo`, plus 1-click Demo Repo) | Multi-org workspace RBAC |
| **Auto-Detect Dependencies, APIs & AI Models** | Yes (`package.json`, `requirements.txt`, `pyproject.toml`, `Cargo.toml`, `go.mod` + source & doc line scan) | Full AST parser for 10 languages |
| **Live CVE / Vulnerability Check (OSV.dev)** | Yes (1 batch call to `api.osv.dev/v1/querybatch` + static secret scan) | Deep transitive lockfile graph |
| **Live Official Changelog Discovery & Crawl** | Yes (Crustdata Web Search + GitHub Releases API + HTML fetch + 1h KV cache) | Headless browser scraping |
| **AI Model Deprecation + Cheaper Replacements** | Yes (regex detect `gpt-*`, `claude-*`, `gemini-*`, `llama-*` → shutdown date + drop-in & cheaper swap + % saved) | Live token billing import |
| **Stale Repo Docs Detection** | Yes (`README.md` + `docs/*.md` inside the repo) | Confluence / Notion / Jira |
| **Auto-Raise Real GitHub Fix PR** | Yes (branch → commit → PR for safe CVE bumps, model swaps, secret fixes, doc updates; **explicitly skips** complex refactors) | Multi-file complex architectural rewrites |
| **Cloudflare Email Alerts** | Yes (native `env.SEND_EMAIL` binding + live alert preview fallback) | Slack / Jira / PagerDuty |
| **Scheduled Monitoring** | Yes (`wrangler.toml` Cron Trigger `0 */6 * * *`) | Custom per-repo cron UI |

---

## 2. User Flow & Dashboard (Whiteboard-Aligned 3-Step UX)

1. **Step 1 — Connect (Minimal PAT Screen):**
   - Enter your **GitHub Personal Access Token (`ghp_...`)** *(or click **Use Configured Token** if `GITHUB_TOKEN` is set in Cloudflare Secrets)*.
   - Token is kept in browser `sessionStorage` and sent over HTTPS via `X-GitHub-Token` header (never persisted in public KV or logs).
2. **Step 2 — Pick a Repo:**
   - Displays all your GitHub repos (public & private) as searchable cards with language & last-pushed timestamp, plus a quick input for any public `owner/repo` and a 1-click **Demo Repo** button.
   - Click any repo → triggers live scan with a 5-step progress bar.
3. **Step 3 — Single-Screen Dashboard:**
   - **Left Sidebar:** Connected repos with live Green (Healthy) / Red (P0/P1 Found) status dot + `+ Add Repo` + Alert Email toggle.
   - **Top KPI Strip:** `APIs & Models Found` · `CVEs / Breaking` · `Noise Skipped (%)` · `Est. Model Savings` · `PRs Raised / Emails Sent`.
   - **Filter Tabs:** `All` · `Security / CVEs` · `AI Models` · `API Changes` · `Stale Docs` · `Skipped (Noise)`.
   - **Impact Cards (`P0` → `P1` → `P2`, `SKIP` collapsed):**
     - Priority badge + Plain-English **"Why"** pill.
     - Clickable **Official Source Link** (exact CVE/GHSA advisory, vendor changelog, or deprecation page).
     - Exact `file:line` code snippet + **Before → After Fix Diff** + stale `README.md` / `docs/*.md` lines.
     - For AI Models: shutdown date, **Drop-in Replacement**, and **Cheaper Option (`~50% cheaper`)**.
     - 1-Click Actions: **`Raise Fix PR`** *(switches to `Open PR #12 ↗`, or shows `Auto-PR Skipped: Needs Human Review` for complex refactors)* · **`Send Email Alert`** *(switches to `Email Sent ✓`)* · **`Copy Diff`**.

---

## 3. Incremental Scan Engine & `BREAKLINE.md` Manifest Specification

Running a full repository scan on every check is slow and wastes GitHub API calls and AI tokens. **Breakline** solves this by maintaining a living **`BREAKLINE.md`** file directly at the root of the user's repository.

- **First Run (Bootstrap Scan — no `BREAKLINE.md` exists):** Performs a full discovery scan of the repo, verifies everything, and opens a PR (or commits) `BREAKLINE.md` at the repo root.
- **Subsequent Runs (Incremental Fast Scan — `BREAKLINE.md` exists):** Skips full repo scanning! Reads `BREAKLINE.md` in **1 GitHub API call** (plus `GET /compare/{last_scanned_sha}...HEAD` only if new commits touched code) and executes the **3 core tasks** below.

### The 3 Tasks Run on Every Scan

#### Task 1: Dependency CVE Scan (`OSV.dev`) + Usage-Aware Remediation
1. Parse dependency manifests (`package.json`, `requirements.txt`, `pyproject.toml`, `Cargo.toml`, `go.mod`).
2. Query `POST https://api.osv.dev/v1/querybatch` (1 batch request, zero auth) to find newly reported CVEs and their `fixed` versions.
3. For each vulnerable dependency, check whether it is **actually imported/used** in the repository:
   - **Not used anywhere in the repo:** Auto-raise a Fix PR to **remove/exclude** the unused dependency from the manifest (zero blast radius).
   - **Actively used in the repo:** Check whether updating to the OSV `fixed` version is **non-breaking** (same major version / compatible API usage):
     - **Safe upgrade (non-breaking):** Auto-raise a Fix PR bumping the dependency version in the manifest.
     - **Breaking / risky upgrade (major bump or API signature change):** **Skip Auto-PR** (`Needs Human Review`), show exact impacted `file:line` references, and send an email alert so engineers upgrade safely without breaking production.

#### Task 2: Dependent External APIs (Bootstrapped & Tracked in `BREAKLINE.md`)
- **First scan:** Scans the codebase to detect all external API integrations (e.g., Stripe payment gateway, Crustdata, OpenAI, Twilio), verifies endpoints/versions against their official changelogs (via Crustdata Web API), and writes every dependent API, its official changelog URL, and its file references into **`BREAKLINE.md`**.
- **Subsequent runs:** Reads the tracked APIs directly from **`BREAKLINE.md`** (skipping full codebase scanning) and re-checks their official changelogs/docs to ensure no API endpoint or version has gone stale or deprecated. Only re-scans newly modified files since `last_scanned_sha`.

#### Task 3: AI Model Deprecation & Correctness (Bootstrapped & Tracked in `BREAKLINE.md`)
- **First scan:** Scans the repo for all hardcoded AI model IDs (`gpt-*`, `claude-*`, `gemini-*`, `llama-*`, `text-embedding-*`), verifies them against provider deprecation docs, recommends drop-in & cheaper replacements, and records all tracked models in **`BREAKLINE.md`**.
- **Subsequent runs:** Reads tracked models directly from **`BREAKLINE.md`**, verifies every model ID is still active and valid, and if any model is deprecated or scheduled for shutdown, auto-raises a Fix PR updating both the source file and `BREAKLINE.md`.

---

### Exact Format of `BREAKLINE.md` (Stored in Target Repo Root)

`BREAKLINE.md` is both **human-readable documentation** for engineers and a **machine-parseable manifest** for Breakline (YAML frontmatter + deterministic Markdown tables):

```markdown
---
breakline_version: 1
repo: owner/repo
branch: master
last_scanned_sha: 84d23b2a9c1f...
last_scanned_at: 2026-12-19T13:30:00Z
---

# BREAKLINE.md — Tracked Dependencies, APIs & AI Models

> Auto-maintained by **Breakline**. Subsequent scans read this file instead of re-scanning the entire repository.

## 1. Dependent External APIs

| Vendor | Category | Endpoints / Usage | Files | Official Changelog | Status | Last Checked |
|---|---|---|---|---|---|---|
| Stripe | Payment Gateway | `/v1/charges`, `stripe@12.0.0` | `src/billing.ts:18` | https://docs.stripe.com/changelog | `BREAKING` | 2026-12-19 |
| Crustdata | Data API | `api.crustdata.com/company/enrich` | `src/crustdata.ts:12` | https://docs.crustdata.com | `WARNING` | 2026-12-19 |

## 2. Tracked AI Models

| Provider | Model ID | Files | Status | Shutdown Date | Recommended Replacement | Est. Savings |
|---|---|---|---|---|---|---|
| Anthropic | `claude-3-5-sonnet-20240620` | `src/agent.ts:14`, `README.md:9` | `DEPRECATED` | 2026-07-15 | `claude-sonnet-4-5` (or `claude-haiku-4-5`) | ~58% |
| OpenAI | `gpt-4-turbo-preview` | `src/agent.ts:29` | `DEPRECATED` | 2026-06-01 | `gpt-4o-mini` | ~65% |

## 3. Dependency Vulnerability Ledger (OSV.dev)

| Package | Ecosystem | Current Version | Used in Repo? | CVE / Advisory | Fixed Version | Action |
|---|---|---|---|---|---|---|
| `axios` | npm | `1.6.0` | Yes (`src/http.ts:4`) | `GHSA-xxxx` (High) | `1.7.9` | `AUTO_PR_UPGRADE` |
| `lodash` | npm | `4.17.15` | No (unused) | `GHSA-yyyy` (High) | — | `AUTO_PR_REMOVE` |
```

### How Subsequent Runs Stay Fast & Accurate
1. Fetch `BREAKLINE.md` via `GET /repos/{owner}/{repo}/contents/BREAKLINE.md`.
2. If found:
   - Parse YAML frontmatter (`last_scanned_sha`) + the 3 tables.
   - Run **Task 1** (manifest CVE check + usage check).
   - Run **Task 2 & Task 3** directly against the APIs & Models listed in `BREAKLINE.md` (zero full-repo tree traversal!).
   - If `HEAD !== last_scanned_sha`, fetch **only the changed files** via `GET /repos/{owner}/{repo}/compare/{last_scanned_sha}...HEAD` to pick up any newly added APIs or AI models and update `BREAKLINE.md`.
3. If not found: run full bootstrap discovery and open a PR adding `BREAKLINE.md`.

---

## 4. System Architecture (100% Cloudflare Workers)

```mermaid
flowchart TD
    USER["Developer / Judge<br/>(PAT Connect -> Repo Picker -> Dashboard)"] --> WORKER["Cloudflare Worker<br/>(Hono TypeScript API)"]
    CRON["Cloudflare Cron<br/>(Every 6 Hours)"] --> WORKER

    WORKER --> GH_READ["1. GitHub REST API via PAT<br/>(List repos, tree, manifests, 18 key files & docs)"]
    GH_READ --> DETECT["2. Deterministic Detector<br/>(Packages + versions, API calls, AI models, secrets)"]

    DETECT --> OSV["3a. OSV.dev Batch API<br/>(1 call -> real CVEs & fixed versions)"]
    DETECT --> CRUST["3b. Crustdata Web API + GitHub Releases<br/>(Auto-find & crawl official changelogs/deprecations)"]

    OSV --> ANALYZE["4. Cloudflare Workers AI Analyzer<br/>(@cf/openai/gpt-oss-120b + Llama 3.3 fallback)"]
    CRUST --> ANALYZE

    ANALYZE --> KV["5. Cloudflare KV<br/>(Save scan report, cache crawls 1h, dedupe PR/Email)"]
    ANALYZE --> PR["6a. GitHub Fix PR<br/>(Auto-PR if safe, SKIP if risky)"]
    ANALYZE --> MAIL["6b. Cloudflare Email<br/>(env.SEND_EMAIL alert)"]
```

---

## 4. Core Data Contracts (TypeScript Interfaces)

```ts
export type Severity = "P0" | "P1" | "P2" | "SKIP";
export type FindingCategory = "security_cve" | "api_breaking" | "model_deprecation" | "stale_doc";

export interface Env {
  BREAKLINE_KV: KVNamespace;
  AI: Ai;
  SEND_EMAIL?: SendEmail;
  GITHUB_TOKEN?: string;       // Optional fallback PAT in Cloudflare Secrets
  CRUSTDATA_API_KEY?: string;
  ALERT_FROM_EMAIL?: string;
  ALERT_TO_EMAIL?: string;
}

export interface DetectedDependency {
  name: string;
  version: string;
  ecosystem: "npm" | "PyPI" | "crates.io" | "Go";
  manifestFile: string;
  line: number;
}

export interface CodeMatch {
  file: string;
  line: number;
  snippet: string;
  context: string;             // surrounding +/- 10 lines for AI reasoning
}

export interface ModelReplacement {
  currentModel: string;
  status: "deprecated" | "shutdown_soon" | "legacy_expensive";
  shutdownDate: string | null;
  dropInModel: string;
  cheaperModel: string;
  estimatedCostSavingsPct: number;
  rationale: string;
}

export interface Finding {
  id: string;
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
    safeForAutoPr: boolean;    // TRUE for version bump / model swap / secret / doc fix; FALSE for complex refactor
    skipPrReason?: string;
    targetFile?: string;
    originalText?: string;
    patchedText?: string;
    diffPreview: string;
  };
  actions: {
    prUrl?: string;
    emailSentAt?: string;
  };
}

export interface ScanReport {
  scanId: string;
  repo: string;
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

## 5. Module Map & Exact Integrations

```text
crustdata-breakline/
├── wrangler.toml                 # Worker config, KV, AI, Email binding, Cron
├── package.json                  # hono, mimetext, wrangler, typescript
├── tsconfig.json
├── src/
│   ├── index.ts                  # Hono API routes + scheduled() Cron handler
│   ├── types.ts                  # Shared TypeScript interfaces
│   ├── github.ts                 # PAT auth, list repos, fetch tree/files, auto-raise PR
│   ├── detector.ts               # Parse manifests, detect APIs, hardcoded AI models & secrets
│   ├── security.ts               # OSV.dev batch CVE scanner (1 request for all deps)
│   ├── crawler.ts                # Crustdata Web Search + GitHub Releases + KV cache
│   ├── analyzer.ts               # Workers AI (@cf/openai/gpt-oss-120b) + P0/P1/P2/SKIP rubric
│   └── email.ts                  # Native Cloudflare env.SEND_EMAIL alert sender
└── public/
    └── index.html                # Seamless 3-step PAT -> Repo Picker -> Dashboard UI
```

### Key Technical Guarantees
1. **PAT Auth (`src/github.ts`):** Reads token from `X-GitHub-Token` header first, falling back to `env.GITHUB_TOKEN`. Lists user repos (`GET /user/repos?sort=pushed&per_page=30`), fetches filtered tree (manifests + up to 4 docs + up to 16 source files), and raises real PRs (`git/ref` → `git/refs` branch → `contents` commit → `pulls` PR).
2. **OSV.dev Batch CVE Check (`src/security.ts`):** `POST https://api.osv.dev/v1/querybatch` (free, zero auth, ~150 ms) + `GET /v1/vulns/:id` for exact fixed versions and GHSA/CVE links.
3. **Crustdata Official Changelog Crawl (`src/crawler.ts`):** Uses Crustdata Web API (`x-api-version: 2025-11-01`) + GitHub Releases API + HTML fallback, cached in `BREAKLINE_KV` for 1 hour.
4. **Workers AI (`src/analyzer.ts`):** Primary `@cf/openai/gpt-oss-120b` (128k context, JSON mode, low cost) with automatic fallback to `@cf/meta/llama-3.3-70b-instruct-fp8-fast`.
5. **Deterministic Auto-PR Safety Gate:**
   - **Auto-PR Allowed (`safeForAutoPr: true`):** Manifest version bump (CVE fix), hardcoded AI model ID swap, hardcoded secret → env var swap, or `README.md` doc fix.
   - **Auto-PR Skipped (`safeForAutoPr: false`):** Multi-file breaking API refactor (e.g., Stripe `/v1/charges` → PaymentIntents) → displays **`Auto-PR Skipped: Needs Human Review`** + sends P0 Email alert.
6. **Cloudflare Native Email (`src/email.ts`):** Sends clean HTML/text alert via `env.SEND_EMAIL` (deduplicated in KV).

---

## 6. Worker API Routes (`src/index.ts`)

| Method & Route | Purpose |
|---|---|
| `GET /` | Serves `public/index.html` (Workers Static Assets) |
| `POST /api/auth/verify` | Verifies PAT via `GET /user` and returns GitHub username + avatar |
| `GET /api/repos` | Lists user's GitHub repos via PAT + previously scanned repos from KV |
| `POST /api/scan` | Body: `{ repo, branch?, autoPr?, autoEmail? }` → runs full pipeline, saves `ScanReport` to KV |
| `GET /api/scans/:owner/:repo` | Loads latest saved `ScanReport` from KV |
| `POST /api/action/pr` | Body: `{ repo, findingId }` → creates branch, commits patch, opens real GitHub PR |
| `POST /api/action/email` | Body: `{ repo, findingId? }` → sends Cloudflare Email alert |
| `scheduled()` | Cloudflare Cron (`0 */6 * * *`) — re-scans connected repos, alerts only on new findings |

---

## 7. Demo Repo (`breakline-demo-app`)

1 tiny public repo with 5 files so the live stage demo hits every feature in 1 click:
1. `package.json` — `axios: "1.6.0"` *(real live OSV.dev CVE → Auto-Raises GitHub Fix PR)*, `stripe: "12.0.0"`, `openai: "4.0.0"`, `@anthropic-ai/sdk: "0.20.0"`
2. `src/agent.ts` — hardcoded `claude-3-5-sonnet-20240620` & `gpt-4-turbo-preview` *(P0/P1 Model Deprecation + cheaper swap + Auto-PR)*
3. `src/billing.ts` — legacy Stripe `/v1/charges` *(P0 Breaking API → explicitly Skips Auto-PR for human review!)*
4. `src/crustdata.ts` — `api.crustdata.com` missing `x-api-version` header
5. `README.md` — outdated references to `claude-3-5-sonnet-20240620` and `/v1/charges` *(Stale Doc Detection)*

---

## 8. Execution Schedule (1:05 PM → 5:00 PM Code Freeze)

| Time | Milestone | Done When |
|---|---|---|
| **1:05 – 1:30** | **Worker Scaffold + KV + Demo Repo** | `wrangler.toml` with KV, AI, Email, Cron; `wrangler deploy` live on `workers.dev`; `breakline-demo-app` pushed. |
| **1:30 – 2:15** | **GitHub PAT + Detector + OSV.dev** | PAT verify + repo list works; `detector.ts` extracts packages, APIs, models & secrets; `security.ts` returns live OSV.dev CVEs. |
| **2:15 – 3:00** | **Crustdata Crawler + Workers AI Analyzer** | `crawler.ts` crawls official changelogs + KV cache; `analyzer.ts` (`@cf/openai/gpt-oss-120b`) scores `P0`/`P1`/`P2`/`SKIP`, writes diffs & model swaps. |
| **3:00 – 3:30** | **GitHub Auto-PR + Cloudflare Email** | Real PR created on `breakline-demo-app`; real alert email delivered via `env.SEND_EMAIL`. |
| **3:30 – 4:15** | **Seamless 3-Step Dashboard** | `public/index.html` wired end-to-end (PAT Connect → Repo Picker → Live Dashboard) → **RING THE BELL!** |
| **4:15 – 5:00** | **Polish + Judge Repo Test + Rehearsal** | Test 1 random public repo, verify Cron, rehearse 3-minute pitch twice before **5:00 PM freeze**. |
