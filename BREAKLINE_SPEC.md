# Breakline: Technical and Product Specification (v2)

> **Event:** ContextCon Build · Saturday, 19 Dec · Code freeze **5:00 PM** · Demos **5:15 PM**
> **Deployment:** one Cloudflare Worker (`https://breakline.<account>.workers.dev`): TypeScript, Hono, Workers Static Assets, KV, Workers AI, Cron, Email. It needs the Workers Paid plan ([why](./BREAKLINE_HLD.md#2-architecture)).
> **Design docs:** [BREAKLINE_HLD.md](./BREAKLINE_HLD.md) (architecture, how to build each scanner, API contract review) and [BREAKLINE_SEQUENCE_DIAGRAMS.md](./BREAKLINE_SEQUENCE_DIAGRAMS.md) (flows).
> **Core promise:** connect a GitHub repo once. Breakline finds its dependencies, vendor API calls and hard-coded AI models, checks them against OSV advisories, official changelogs (through Crustdata) and official model deprecation pages, opens a real fix PR when the fix is safe, and says why when it is not.

Breakline does three things: **prevent** (find what will break), **optimize** (find a cheaper AI model that fits), **remediate** (open a safe fix PR, or explain why a human must do it).

---

## 0. What changed from v1, and why

We reviewed v1 and an outside design review against live docs and live API calls on 19 Dec 2026. Sources are linked in the HLD.

| Topic | v1 | v2 | Why |
|---|---|---|---|
| Scan execution | One blocking request | One streamed request, a JSON line per step | The stepper needs real progress |
| Queue and D1 (review suggestion) | Not in v1 | Not today | On Workers Paid a streamed request has no time limit and 10,000 subrequests. A queue adds setup and fixes nothing we hit today |
| Model benchmark engine (review suggestion) | Static mapping | Lifecycle read from the official pages, price basis shown, optional 10-case eval | A full benchmark needs provider keys, prompts and time we do not have |
| Leaked secrets | Auto-PR to an env var | Detect, mask, alert | A PR does not revoke a leaked key |
| Evidence | LLM classifies | Every finding carries a source URL, a match kind and a confidence | Stops findings from comments and invented changes |
| PR decision | `safeForAutoPr` boolean | `auto_pr`, `needs_approval`, `manual_only`, with reasons | There are three outcomes |
| CVE findings | One per CVE, details for top 5 | One per package | `axios@1.6.0` has 31 advisories today |
| Demo models | "Deprecated soon" | Both are already shut down | Checked on the providers' pages |
| Stripe demo | `/v1/charges` as P0 | `/v1/invoices/upcoming` | Stripe says Charges is "not going away". The upcoming-invoice API was removed |
| Access | Open URL | Access key on `/api/*` | The Worker holds a GitHub token that can write |
| Confluence, runtime credentials in KV | In v1 | Cut | Time, and a credential leak path |

---

## 1. Scope and build order

Build top to bottom. Stop wherever the clock says.

| # | Feature | Today | Later |
|---|---|---|---|
| 1 | Repo picker, paste `owner/repo`, demo repo button | **Must.** PR button only when the token can push | GitHub App install |
| 2 | Detect packages, API calls, AI models | **Must.** Regex plus path ranking, lockfile first | AST parsing |
| 3 | CVE check (OSV.dev) | **Must.** One finding per package | Transitive graph |
| 4 | AI model lifecycle (Crustdata Web Fetch on official pages) | **Must.** Retired or retiring model, official replacement | More providers |
| 5 | Fix PR | **Must.** Dependency bump and model swap | Multi-file fixes |
| 6 | Dashboard with live stepper | **Must.** | |
| 7 | API change detection (Crustdata Web Search) | **Should.** Seed rules first, live discovery on top | More vendors |
| 8 | Stale docs | **Should.** `README.md`, `docs/*.md` | Confluence, Notion |
| 9 | Jira ticket | **Should.** Preview when not configured | Status sync |
| 10 | Cheaper model suggestion | If time. Needs a filled price table | Full benchmark |
| 11 | Email alert | If time. Needs a domain on Cloudflare | |
| 12 | Cron re-scan | If time. One handler once scan works | Per-repo schedule |
| - | Secret detection | Detect and alert only | Git history check |

Feature 4 puts Crustdata on the must-ship path, so the host's API is in the demo even if 7 slips.

---

## 2. Architecture in one paragraph

One Worker serves the dashboard and the API. `POST /api/scan` runs `runScan()`: read the repo, detect, run four scanners in parallel, decide severity and the PR decision, save the report to KV. Progress is streamed back one JSON line per step. Cron calls the same function. PR, Jira and email are separate routes the user clicks. The diagram, the comparison of execution options and the limits are in the [HLD](./BREAKLINE_HLD.md).

---

## 3. Data contracts (TypeScript)

```ts
export type Severity = "P0" | "P1" | "P2" | "SKIP";
export type FindingCategory =
  | "security_cve" | "leaked_secret" | "api_breaking" | "model_deprecation" | "stale_doc";
export type MatchKind =
  | "call_site" | "import" | "config" | "manifest" | "lockfile" | "test" | "doc" | "comment";
export type FixDecision = "auto_pr" | "needs_approval" | "manual_only";

export interface Env {
  BREAKLINE_KV: KVNamespace;
  AI: Ai;
  SEND_EMAIL?: SendEmail;
  ACCESS_KEY: string;            // required on every /api/* call
  GITHUB_TOKEN?: string;         // fine-grained token limited to the demo repos
  CRUSTDATA_API_KEY?: string;
  OPENAI_API_KEY?: string;       // optional, only for model evals
  ANTHROPIC_API_KEY?: string;    // optional, only for model evals
  JIRA_BASE_URL?: string;        // e.g. https://yourorg.atlassian.net
  JIRA_EMAIL?: string;
  JIRA_API_TOKEN?: string;
  JIRA_PROJECT_KEY?: string;     // e.g. ENG
  ALERT_FROM_EMAIL?: string;
  ALERT_TO_EMAIL?: string;
}

export interface DetectedDependency {
  name: string;
  version: string;                         // exact version sent to OSV
  versionSource: "lockfile" | "manifest";  // manifest = lowest version of the declared range
  ecosystem: "npm" | "PyPI" | "crates.io" | "Go";
  dev: boolean;                            // devDependencies and the like
  manifestFile: string;
  line: number;
}

export interface CodeMatch {
  file: string;
  line: number;
  kind: MatchKind;
  snippet: string;               // the matching line, with any secret masked
}

export interface Evidence {
  sourceUrl: string;             // advisory, changelog or deprecation page
  sourceType: "advisory" | "official_docs" | "seed_rule";
  verifiedAt: string;            // ISO time we last read the source
  quote?: string;                // exact text from the source that states the change
  advisoryIds?: string[];        // GHSA or CVE ids, for dependency findings
}

export interface ModelReplacement {
  currentModel: string;
  status: "retired" | "retiring" | "active";
  shutdownDate: string | null;
  officialReplacement: string | null;      // from the provider's deprecation page
  cheaperModel?: string;
  estimatedCostSavingsPct?: number;
  priceBasis?: string;                     // e.g. "list prices, 3 input tokens per output token"
  evaluation?: { cases: number; passed: number } | null;  // null = not evaluated
}

export interface Finding {
  id: string;                    // hash(repo + category + ruleKey + file). Never built from generated text
  ruleKey: string;               // "npm:axios", "model:claude-3-5-sonnet-20240620", "stripe:/v1/invoices/upcoming"
  category: FindingCategory;
  severity: Severity;
  confidence: number;            // 0 to 1, see HLD section 5
  title: string;
  vendor: string;
  reason: string;                // plain English, written from the evidence
  deadline: string | null;
  evidence: Evidence;
  codeMatches: CodeMatch[];
  staleDocMatches: CodeMatch[];
  modelReplacement?: ModelReplacement;
  fixPlan: {
    decision: FixDecision;
    reasons: string[];           // shown on the card, e.g. "API migration changes request parameters"
    targetFile?: string;
    originalText?: string;
    patchedText?: string;
    diffPreview?: string;
  };
  actions: { prUrl?: string; jiraKey?: string; jiraUrl?: string; emailSentAt?: string };
}

export interface ScanReport {
  scanId: string;
  repo: string;                  // "owner/repo"
  branch: string;
  canOpenPr: boolean;            // the token can push to this repo
  scannedAt: string;
  durationMs: number;
  warnings: string[];            // e.g. "Crustdata unavailable, used seed rules only"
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

// One JSON object per line on the POST /api/scan response
export type ScanEvent =
  | { type: "progress"; step: 1 | 2 | 3 | 4 | 5; label: string }
  | { type: "warning"; message: string }
  | { type: "done"; report: ScanReport }
  | { type: "error"; message: string };
```

---

## 4. External APIs: quick reference

How to use each one, with pitfalls, is in [HLD section 4](./BREAKLINE_HLD.md#4-the-scanners-how-to-build-each-one). Send `User-Agent: Breakline-Worker` on GitHub calls.

| API | Calls | Notes |
|---|---|---|
| GitHub REST | `GET /repos/{o}/{r}`, `GET /repos/{o}/{r}/git/trees/{branch}?recursive=1`, `GET /repos/{o}/{r}/contents/{path}` with `Accept: application/vnd.github.raw+json`, `GET /user/repos?sort=pushed&per_page=30` | `permissions.push` decides `canOpenPr`. Check `truncated` on the tree |
| GitHub fix PR | get ref, create ref, get file, put file, create pull | 5 calls. A 422 on create ref means the branch exists |
| OSV.dev | `POST /v1/querybatch`, then `POST /v1/query` per vulnerable package | Batch returns IDs only. No auth |
| npm registry | `GET https://registry.npmjs.org/<name>/<version>` | Confirms the target version exists |
| Crustdata | `POST /web/search/live`, `POST /web/enrich/live` | `authorization: Bearer`, `x-api-version: 2025-11-01`. 1 credit per 10 results, 1 per page |
| Workers AI | `env.AI.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast", { messages, response_format })` | JSON mode can fail and does not stream |
| Jira Cloud | `POST /rest/api/3/issue` | Basic auth with email and API token |
| Cloudflare Email | `env.SEND_EMAIL.send({ to, from, subject, text, html })` | Sender domain must be set up on the account |

`wrangler.toml` bindings:

```toml
[[kv_namespaces]]
binding = "BREAKLINE_KV"
id = "<kv id>"

[ai]
binding = "AI"

[assets]
directory = "./public"

[triggers]
crons = ["0 */6 * * *"]

[[send_email]]
name = "SEND_EMAIL"
```

Secrets go in with `wrangler secret put` (`ACCESS_KEY`, `GITHUB_TOKEN`, `CRUSTDATA_API_KEY`, the Jira values) and in `.dev.vars` for local runs. Add `.dev.vars` and `.wrangler/` to `.gitignore`.

---

## 5. Worker HTTP API

Every `/api/*` route needs `Authorization: Bearer <ACCESS_KEY>` and answers `401` without it. Errors are `{ "error": { "code": "...", "message": "..." } }`.

| Method and route | Body | Answer |
|---|---|---|
| `GET /` | | `public/index.html` from Static Assets |
| `GET /api/repos` | | `{ repos: [{ fullName, defaultBranch, canOpenPr, lastScannedAt? }] }`: the token's repos plus repos scanned before |
| `POST /api/scan` | `{ repo, branch?, autoPr?, autoJira?, autoEmail? }` | `application/x-ndjson` stream of `ScanEvent` lines. The last line is `done` or `error` |
| `GET /api/scans/:owner/:repo` | | Latest `ScanReport`, or `404` |
| `POST /api/action/pr` | `{ repo, findingId }` | `{ prUrl, draft }`. `409` with the reasons when the decision is `manual_only` or `canOpenPr` is false |
| `POST /api/action/jira` | `{ repo, findingId }` | `{ jiraKey, jiraUrl }`, or `{ preview: true, ticket }` when Jira is not configured |
| `POST /api/action/email` | `{ repo, findingId? }` | `{ emailSentAt }`, or `{ preview: true, message }`. Without `findingId` it sends a P0/P1 digest |
| `GET /api/config` | | `{ integrations: { github, crustdata, jira, email }, toggles }`: booleans only, never values |
| `POST /api/config` | `{ autoPr?, autoJira?, autoEmail? }` | Saved toggles. It accepts no URLs and no credentials |
| `scheduled()` | | Cron `0 */6 * * *`: re-scan connected repos, alert only on findings not alerted before |

---

## 6. KV schema (`BREAKLINE_KV`)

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

No credentials and no raw secret values are ever written to KV.

---

## 7. Demo repo (`breakline-demo-app`)

One small public repo, about 6 files, no lockfile (so the dependency bump is a one-file change).

1. **`package.json`**: `axios: "1.6.0"`, `stripe: "12.0.0"`, `openai: "4.0.0"`, `@anthropic-ai/sdk: "0.20.0"`.
   - Checked today: `axios@1.6.0` has 31 OSV advisories (13 high). The PR bumps it to `1.20.0`, the lowest 1.x version that fixes all of them (checked: zero advisories). The other three have no advisories.
2. **`src/agent.ts`**: hard-codes `"claude-3-5-sonnet-20240620"` and `"gpt-4-turbo-preview"`.
   - Checked today: the first was retired on 28 Oct 2025 (replacement `claude-sonnet-5-5`). The second was shut down on 26 Mar 2026 (replacement `gpt-5`). Both are **P0, calls to them already fail**, and both get an `auto_pr` one-line swap.
   - For the cheaper-model card, add one model that is still active and has a cheaper sibling. Pick it from the provider's pricing page and put both prices in `data/model-prices.json`.
3. **`src/billing.ts`**: calls `GET https://api.stripe.com/v1/invoices/upcoming`.
   - Checked today: removed in Stripe API version `2025-03-31.basil` in favour of Create Preview Invoice, which needs different parameters. A breaking change with a call site in billing code is **P0** and **`manual_only`**: "Auto-PR skipped: API migration changes request parameters".
4. **`src/crustdata.ts`**: calls `https://api.crustdata.com` without the `x-api-version` header. The docs require it on every request.
5. **`README.md`**: mentions `claude-3-5-sonnet-20240620` and `/v1/invoices/upcoming`, which gives the stale-docs hits.
6. **`breakline.evals.json`** (optional): up to 10 cases for the cheaper-model eval.

Do not commit a real-looking API key to this repo.

---

## 8. Schedule, re-planned at 2:00 PM

Three tracks in parallel. Each row ends with something that runs.

| Time | Track A: scan | Track B: actions and demo repo | Track C: dashboard |
|---|---|---|---|
| 2:15 – 2:45 | Worker scaffold, KV, access key, first deploy | Push `breakline-demo-app`, create the GitHub token, Jira project | Page shell, repo picker, access key prompt |
| 2:45 – 3:30 | Repo reader, detector, dependency scanner. `POST /api/scan` streams a real axios finding | PR creator against the demo repo: axios bump opens a real PR | Read the stream, live stepper, KPI strip |
| 3:30 – 4:00 | AI model scanner: lifecycle from the official pages through Crustdata | Model swap PR. Jira ticket | Finding cards, diff preview, PR and Jira buttons |
| 4:00 – 4:30 | API change scanner (seed rules, then live discovery), docs scanner | Email if a domain exists, cron handler | Filter tabs, reasons on skipped PRs, warnings |
| 4:30 – 5:00 | Freeze. Scan one unknown public repo. Rehearse the demo twice | | |

If a row slips, drop from the bottom of the table in section 1. Never drop the real PR.

---

## 9. Three-minute demo script

1. **0:00 – 0:30, the hook.** "Apps break quietly from three things nobody tracks well: new CVEs, vendor API changes and AI model shutdowns. Breakline finds them in your repo and fixes the safe ones."
2. **0:30 – 1:15, one-click scan.** Open the dashboard, pick `breakline-demo-app`, watch the stepper: packages, models and API calls detected, OSV checked, official pages read through Crustdata, changes that touch nothing in the repo filtered out.
3. **1:15 – 2:30, real work.**
   - **`axios@1.6.0`**: 31 advisories in one card. Click **Raise Fix PR** and open the real PR that bumps it to 1.20.0.
   - **`claude-3-5-sonnet-20240620`**: "This model was retired on 28 Oct 2025, so this call already fails." Show the official page link, the listed replacement, the `src/agent.ts` diff and the stale `README.md` line.
   - **`src/billing.ts`**: "Auto-PR skipped: API migration changes request parameters." Click **Create Jira ticket** and show the real P0 ticket.
4. **2:30 – 3:00, live test.** "Give me any public GitHub repo." Scan it. The PR button is off because the repo is not ours, and the card says so.

Every number said on stage must come from that day's scan. Savings figures stay off the script until the price table is filled from the pricing pages.
