# Breakline: Sequence Diagrams

> Flows for the design in [BREAKLINE_HLD.md](./BREAKLINE_HLD.md). Contracts are in [BREAKLINE_SPEC.md](./BREAKLINE_SPEC.md).

## 1. Scan a repo

One request. The Worker streams a JSON line as each step ends, so the stepper is live. A failed source adds a warning and the scan goes on.

```mermaid
sequenceDiagram
    autonumber
    actor Dev as Developer
    participant UI as Dashboard
    participant W as Worker API
    participant GH as GitHub API
    participant OSV as OSV.dev
    participant CD as Crustdata Web API
    participant AI as Workers AI
    participant KV as KV

    Dev->>UI: Pick a repo, click Scan
    UI->>W: POST /api/scan (repo) with access key
    W-->>UI: line 1, reading repo
    W->>GH: GET repo, GET tree, GET up to 26 files
    GH-->>W: default branch, push permission, file text
    W-->>UI: line 2, detecting packages, models, API symbols
    par Dependency scanner
        W->>OSV: POST /v1/querybatch (all packages)
        OSV-->>W: advisory ids per package
        W->>OSV: POST /v1/query (each vulnerable package, max 5)
        OSV-->>W: full advisories with fixed versions
        W->>OSV: POST /v1/query (target version)
        OSV-->>W: zero advisories expected
    and Model and API scanners
        W->>KV: get lifecycle and vendor cache
        alt cache miss
            W->>CD: POST /web/search/live (site is the official domain)
            CD-->>W: result urls
            W->>CD: POST /web/enrich/live (up to 10 urls)
            CD-->>W: page html
            W->>AI: turn changelog text into JSON items
            AI-->>W: items, each with a quote
            W->>W: drop items whose quote is not in the text
            W->>KV: put cache
        end
    end
    W-->>UI: line 3, scanners done
    W->>W: match, severity, confidence, safety gate
    W-->>UI: line 4, findings decided
    W->>KV: put scan report
    W-->>UI: line 5, done with the ScanReport
    UI-->>Dev: KPI strip and finding cards
```

## 2. Raise a fix PR

Only for findings whose decision is `auto_pr`, or `needs_approval` after a click. Five GitHub calls.

```mermaid
sequenceDiagram
    autonumber
    actor Dev as Developer
    participant UI as Dashboard
    participant W as Worker API
    participant KV as KV
    participant GH as GitHub API

    Dev->>UI: Click Raise Fix PR
    UI->>W: POST /api/action/pr (repo, findingId)
    W->>KV: get report and dedupe key
    alt PR already exists
        W-->>UI: existing PR url
    else decision is manual_only
        W-->>UI: 409 with the reasons
    else allowed
        W->>GH: GET git ref of the base branch
        GH-->>W: base sha
        W->>GH: POST git refs (new branch breakline/fix-id)
        W->>GH: GET contents of the file on the new branch
        GH-->>W: text and file sha
        W->>W: check the original text is still there, replace it
        W->>GH: PUT contents (new text, file sha, branch)
        W->>GH: POST pulls (title, body with evidence links)
        GH-->>W: PR url
        W->>KV: put dedupe key, update report
        W-->>UI: PR url
    end
```

## 3. Manual review: Jira ticket and email

For `manual_only` findings such as the Stripe invoice migration or a leaked secret.

```mermaid
sequenceDiagram
    autonumber
    actor Dev as Developer
    participant UI as Dashboard
    participant W as Worker API
    participant KV as KV
    participant J as Jira Cloud
    participant M as Cloudflare Email

    Note over UI: Card shows Auto-PR skipped and the reasons
    Dev->>UI: Click Create Jira ticket
    UI->>W: POST /api/action/jira (repo, findingId)
    W->>KV: get report and dedupe key
    alt ticket already exists
        W-->>UI: existing ticket key and url
    else Jira is not configured
        W-->>UI: ticket preview, preview is true
    else create
        W->>J: POST /rest/api/3/issue (project, summary, priority, description)
        opt Jira answers 400 for priority
            W->>J: POST again without priority, label p0 stays
        end
        J-->>W: issue key
        W->>KV: put dedupe key, update report
        W-->>UI: ticket key and url
    end
    Dev->>UI: Click Send alert
    UI->>W: POST /api/action/email (repo, findingId)
    W->>M: send (to, from, subject, text, html)
    M-->>W: message id or error code
    W->>KV: put dedupe key
    W-->>UI: sent time, or a preview when email is not set up
```

## 4. Scheduled re-scan

Same `runScan` function as the dashboard. Only findings that were not alerted before create a ticket or an email.

```mermaid
sequenceDiagram
    autonumber
    participant C as Cron trigger
    participant W as Worker scheduled handler
    participant KV as KV
    participant P as runScan
    participant A as Jira and Email

    C->>W: fire every 6 hours
    W->>KV: get the connected repos list
    loop each repo, max 5 per run
        W->>P: runScan(repo)
        P-->>W: ScanReport
        W->>KV: put scan report
        loop each P0 or P1 finding
            W->>KV: get dedupe keys
            alt not alerted before
                W->>A: create ticket, send email
                W->>KV: put dedupe keys
            else already alerted
                Note over W: skip
            end
        end
    end
```

## 5. AI model scanner: lifecycle and cheaper model

Lifecycle rows come from the providers' own deprecation pages. A cheaper model is only ever a suggestion that a human approves.

```mermaid
sequenceDiagram
    autonumber
    participant S as AI model scanner
    participant KV as KV
    participant CD as Crustdata Web Fetch
    participant LLM as Provider API

    S->>KV: get lifecycle cache
    alt cache miss
        S->>CD: POST /web/enrich/live (official deprecation pages)
        CD-->>S: page html
        S->>S: parse table rows into model, date, replacement
        S->>KV: put lifecycle cache for 6 hours
    end
    S->>S: look up each detected model
    alt model retired or retiring
        S->>S: finding with the official replacement, decision auto_pr
    else model active and a cheaper model fits the call site
        S->>S: compute savings from the price table
        opt evals file in the repo and provider key set
            loop each eval case, max 10
                S->>LLM: run the case on the cheaper model
                LLM-->>S: output and token usage
            end
            S->>S: count passed cases
        end
        S->>S: finding with decision needs_approval
    end
```
