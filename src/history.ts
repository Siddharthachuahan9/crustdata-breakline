import type { Env, Finding, ScanReport } from "./types";

/** What started a job. */
export type JobTrigger = "manual" | "schedule" | "autopilot";

/** What the job did. */
export type JobKind = "scan" | "fix_pr" | "manifest_pr" | "email";

export interface JobRun {
  id: string;
  repo: string;
  kind: JobKind;
  trigger: JobTrigger;
  status: "success" | "failed";
  startedAt: string;
  durationMs?: number;
  /** One-line, human-readable outcome shown in the Job history tab. */
  summary: string;
  scan?: {
    headSha: string;
    branch: string;
    scanMode: string;
    p0: number;
    p1: number;
    p2: number;
    total: number;
    newFindings: string[];
    resolvedFindings: string[];
  };
  prs?: Array<{ prUrl: string; prNumber: number; title: string }>;
  email?: { to?: string; delivered?: boolean; findingTitle?: string };
  error?: string;
}

const MAX_JOBS = 50;
/** Same per-user namespace as scans/schedules in index.ts (`u:<login>:...`). */
const key = (userScope: string, repo: string) => `u:${userScope}:history:${repo.toLowerCase()}`;

/**
 * Finding IDs from some detectors include line numbers, so a moved line would look like
 * "1 resolved + 1 new". For history we match on category + title, which stay stable.
 */
const findingKey = (f: Pick<Finding, "category" | "title">) => `${f.category}:${f.title}`;

export function diffFindings(prev: ScanReport | null, next: ScanReport): { added: string[]; resolved: string[] } {
  const before = new Map((prev?.findings || []).map((f) => [findingKey(f), f.title]));
  const after = new Map(next.findings.map((f) => [findingKey(f), f.title]));
  const added = [...after.entries()].filter(([k]) => !before.has(k)).map(([, t]) => t);
  const resolved = [...before.entries()].filter(([k]) => !after.has(k)).map(([, t]) => t);
  return { added, resolved };
}

export function scanJobFromReport(params: {
  repo: string;
  trigger: JobTrigger;
  startedAt: number;
  prev: ScanReport | null;
  report: ScanReport;
  prs?: JobRun["prs"];
}): JobRun {
  const { repo, trigger, startedAt, prev, report } = params;
  const { added, resolved } = diffFindings(prev, report);
  // Scans now raise fix PRs themselves: anything with a PR that didn't have one before was opened by this run.
  const hadPr = new Set((prev?.findings || []).filter((f) => f.actions.prUrl).map((f) => findingKey(f)));
  const prs =
    params.prs ??
    report.findings
      .filter((f) => f.actions.prUrl && f.actions.prNumber && !hadPr.has(findingKey(f)))
      .map((f) => ({ prUrl: f.actions.prUrl!, prNumber: f.actions.prNumber!, title: f.title }));
  const emailed = (report.autoEmailLogs || []).filter((e) => e.delivered);
  const s = report.summary;
  const parts: string[] = [];
  if (!prev) parts.push(`First scan found ${report.findings.length} issue${report.findings.length === 1 ? "" : "s"}`);
  else if (!added.length && !resolved.length) parts.push("No changes since last run");
  else {
    if (added.length) parts.push(`${added.length} new issue${added.length === 1 ? "" : "s"}`);
    if (resolved.length) parts.push(`${resolved.length} resolved`);
  }
  if (prs.length) parts.push(`opened ${prs.length} fix PR${prs.length === 1 ? "" : "s"}`);
  if (emailed.length) parts.push(`emailed ${emailed.length} report${emailed.length === 1 ? "" : "s"}`);

  return {
    id: `job-${startedAt.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    repo,
    kind: "scan",
    trigger,
    status: "success",
    startedAt: new Date(startedAt).toISOString(),
    durationMs: Date.now() - startedAt,
    summary: parts.join(" · "),
    scan: {
      headSha: report.headSha,
      branch: report.branch,
      scanMode: report.scanMode,
      p0: s.p0Count,
      p1: s.p1Count,
      p2: s.p2Count,
      total: report.findings.length,
      newFindings: added.slice(0, 20),
      resolvedFindings: resolved.slice(0, 20),
    },
    prs: prs.length ? prs : undefined,
    email: emailed.length ? { to: emailed[0].to, delivered: true, findingTitle: emailed.map((e) => e.label).join(", ") } : undefined,
  };
}

export function failedJob(params: { repo: string; kind: JobKind; trigger: JobTrigger; startedAt: number; error: unknown }): JobRun {
  const message = params.error instanceof Error ? params.error.message : String(params.error || "Unknown error");
  return {
    id: `job-${params.startedAt.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    repo: params.repo,
    kind: params.kind,
    trigger: params.trigger,
    status: "failed",
    startedAt: new Date(params.startedAt).toISOString(),
    durationMs: Date.now() - params.startedAt,
    summary: message.slice(0, 200),
    error: message.slice(0, 500),
  };
}

export function newJobId(startedAt = Date.now()): string {
  return `job-${startedAt.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

/** Prepend a job to the repo's history (newest first, capped). Never throws. */
export async function recordJob(env: Env, userScope: string, job: JobRun): Promise<void> {
  try {
    const existing = ((await env.BREAKLINE_KV.get(key(userScope, job.repo), "json").catch(() => null)) as JobRun[] | null) || [];
    await env.BREAKLINE_KV.put(key(userScope, job.repo), JSON.stringify([job, ...existing].slice(0, MAX_JOBS)));
  } catch {
    // History is best-effort; it must never break a scan or an action.
  }
}

export async function listJobs(env: Env, userScope: string, repo: string): Promise<JobRun[]> {
  return ((await env.BREAKLINE_KV.get(key(userScope, repo), "json").catch(() => null)) as JobRun[] | null) || [];
}

export async function deleteJobs(env: Env, userScope: string, repo: string): Promise<void> {
  await env.BREAKLINE_KV.delete(key(userScope, repo)).catch(() => {});
}
