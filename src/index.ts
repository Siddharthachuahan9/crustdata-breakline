import { Hono } from "hono";
import { cors } from "hono/cors";
import {
  analyzeAiModels,
  analyzeApiChanges,
  detectStandaloneStaleDocs,
  generateAiFileRewrite,
  reviewPatchRippleImpact,
} from "./analyzer";
import { crawlOfficialChangelogs } from "./crawler";
import { detectAiModels, detectDependencies, detectExternalApis, detectHardcodedSecrets } from "./detector";
import { sendBreaklineEmailAlert } from "./email";
import {
  createFixPullRequest,
  fetchRepoFiles,
  getChangedFilesSince,
  getRepoMeta,
  getSingleFile,
  listUserRepos,
  verifyGitHubToken,
} from "./github";
import { extractTrackedPaths, generateBreaklineMd, parseBreaklineMd } from "./manifest";
import { buildSecretFindings, scanDependenciesWithOsv } from "./security";
import type { Env, Finding, ScanReport } from "./types";

const app = new Hono<{ Bindings: Env }>();

app.use("/api/*", cors());

function resolveGitHubToken(c: { req: { header: (name: string) => string | undefined }; env: Env }): string | undefined {
  return c.req.header("X-GitHub-Token")?.trim() || c.env.GITHUB_TOKEN?.trim() || undefined;
}

function normalizeRepo(input: string): string {
  const cleaned = input.trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/, "").replace(/\/+$/, "");
  const parts = cleaned.split("/");
  if (parts.length < 2) throw new Error('Invalid repo format. Use "owner/repo" or a full GitHub URL.');
  return `${parts[0]}/${parts[1]}`;
}

function applyFilePatch(content: string, finding: Finding): string {
  const { actionType, originalLine, replacementLine } = finding.fixPlan;

  if (actionType === "remove_unused_dep" && finding.cveDetails) {
    const pkg = finding.cveDetails.packageName;
    if (finding.fixPlan.targetFile?.endsWith("package.json")) {
      try {
        const parsed = JSON.parse(content) as {
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
        };
        if (parsed.dependencies && pkg in parsed.dependencies) delete parsed.dependencies[pkg];
        if (parsed.devDependencies && pkg in parsed.devDependencies) delete parsed.devDependencies[pkg];
        return JSON.stringify(parsed, null, 2) + "\n";
      } catch {
        // fallback line removal
      }
    }
    return content
      .split("\n")
      .filter((l) => !l.includes(pkg))
      .join("\n");
  }

  if (actionType === "upgrade_dep" && finding.cveDetails?.fixedVersion) {
    const pkg = finding.cveDetails.packageName;
    const cur = finding.cveDetails.currentVersion;
    const fix = finding.cveDetails.fixedVersion;
    return content
      .split("\n")
      .map((l) => (l.includes(pkg) && l.includes(cur) ? l.replace(cur, fix) : l))
      .join("\n");
  }

  if (actionType === "swap_model" && finding.modelReplacement) {
    return content.replaceAll(finding.modelReplacement.currentModel, finding.modelReplacement.dropInModel);
  }

  if (actionType === "replace_secret") {
    return content.replace(/(["'])(sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}|sk_live_[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\1/g, "process.env.API_KEY");
  }

  if (originalLine && replacementLine !== undefined && content.includes(originalLine)) {
    return content.replace(originalLine, replacementLine);
  }

  return content;
}

async function runRepositoryScan(params: {
  repo: string;
  env: Env;
  ghToken?: string;
  forceFullScan?: boolean;
}): Promise<ScanReport> {
  const start = Date.now();
  const { repo, env, ghToken, forceFullScan } = params;
  const steps: string[] = [];

  const meta = await getRepoMeta(repo, ghToken);
  const branch = meta.default_branch;
  const headSha = meta.headSha;
  steps.push(`Connected to ${repo}@${branch} (${headSha.slice(0, 7)})`);

  // Check if BREAKLINE.md already exists for incremental scanning
  const existingManifestFile = forceFullScan ? null : await getSingleFile(repo, "BREAKLINE.md", branch, ghToken);
  const parsedManifest = existingManifestFile ? parseBreaklineMd(existingManifestFile.content) : null;

  let scanMode: ScanReport["scanMode"] = "bootstrap_full";
  let files;

  if (parsedManifest && parsedManifest.lastScannedSha) {
    scanMode = "incremental_manifest";
    const trackedPaths = extractTrackedPaths(parsedManifest);
    const changedSince = await getChangedFilesSince(repo, parsedManifest.lastScannedSha, headSha, ghToken);
    const combinedPaths = Array.from(new Set([...trackedPaths, ...changedSince]));
    files = await fetchRepoFiles(repo, branch, ghToken, combinedPaths);
    steps.push(
      `Found BREAKLINE.md — incremental fast scan on ${files.length} tracked/changed file(s) (skipped full repo traversal)`
    );
  } else {
    files = await fetchRepoFiles(repo, branch, ghToken);
    steps.push(`No BREAKLINE.md found — bootstrap full scan across ${files.length} repo file(s)`);
  }

  // Task 1: Dependencies + OSV.dev CVEs + Hardcoded Secrets
  const deps = detectDependencies(files);
  const secrets = detectHardcodedSecrets(files);
  const apis = detectExternalApis(files);
  const models = detectAiModels(files);
  steps.push(`Detected ${deps.length} dependencies, ${apis.length} external APIs, ${models.length} AI models`);

  const [cveFindings, crawled] = await Promise.all([
    scanDependenciesWithOsv(deps, files),
    crawlOfficialChangelogs(apis, env, ghToken),
  ]);
  const secretFindings = buildSecretFindings(secrets);
  steps.push(`OSV.dev scanned ${deps.length} packages -> ${cveFindings.length} CVE(s); crawled ${crawled.length} official changelog source(s)`);

  // Task 2 & Task 3: Breaking APIs (Workers AI + deterministic) + AI Models + Stale Docs
  const modelFindings = analyzeAiModels(models, files);
  const apiResult = await analyzeApiChanges({ apis, crawled, files, env });
  const coreFindings: Finding[] = [...secretFindings, ...cveFindings, ...modelFindings, ...apiResult.findings];
  const staleDocFindings = detectStandaloneStaleDocs(coreFindings, files);

  const allFindings = [...coreFindings, ...staleDocFindings];
  const severityOrder: Record<Finding["severity"], number> = { P0: 0, P1: 1, P2: 2, SKIP: 3 };
  allFindings.sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity]);

  // Restore any previously created PR / Email state from KV
  for (const f of allFindings) {
    const prRecord = await env.BREAKLINE_KV.get(`dedupe:pr:${repo}:${f.id}`, "json").catch(() => null);
    if (prRecord && typeof prRecord === "object" && "prUrl" in prRecord) {
      const pr = prRecord as { prUrl: string; prNumber?: number };
      f.actions.prUrl = pr.prUrl;
      f.actions.prNumber = pr.prNumber;
    }
    const emailSent = await env.BREAKLINE_KV.get(`dedupe:email:${repo}:${f.id}`).catch(() => null);
    if (emailSent) f.actions.emailSentAt = emailSent;
  }

  const breaklineMdPreview = generateBreaklineMd({
    repo,
    branch,
    headSha,
    apis,
    models,
    findings: allFindings,
  });

  const breaklineMdPrUrl = (await env.BREAKLINE_KV.get(`dedupe:manifest-pr:${repo}`).catch(() => null)) || undefined;

  const p0Count = allFindings.filter((f) => f.severity === "P0").length;
  const p1Count = allFindings.filter((f) => f.severity === "P1").length;
  const p2Count = allFindings.filter((f) => f.severity === "P2").length;
  const totalEval = apiResult.totalChangesEvaluated + allFindings.length;
  const noisePct = totalEval > 0 ? Math.round((apiResult.noiseSkipped / totalEval) * 100) : 0;

  const modelSavings = modelFindings
    .map((f) => f.modelReplacement?.estimatedCostSavingsPct || 0)
    .filter((n) => n > 0);
  const avgModelSavings = modelSavings.length ? Math.round(modelSavings.reduce((a, b) => a + b, 0) / modelSavings.length) : 0;

  const detectedStack: ScanReport["detectedStack"] = [
    ...apis.map((a) => {
      const hit = allFindings.find((f) => f.category === "api_breaking" && f.vendor === a.vendor);
      return {
        name: a.vendor,
        kind: "api" as const,
        status: (hit ? (hit.severity === "P0" ? "critical" : "warning") : "healthy") as "healthy" | "warning" | "critical",
        officialUrl: a.officialUrl,
      };
    }),
    ...models.map((m) => {
      const hit = modelFindings.find((f) => f.modelReplacement?.currentModel === m.modelId);
      return {
        name: m.modelId,
        kind: "ai_model" as const,
        status: (hit ? (hit.severity === "P0" ? "critical" : "warning") : "healthy") as "healthy" | "warning" | "critical",
        officialUrl: hit?.officialUrl,
      };
    }),
    ...deps.slice(0, 12).map((d) => {
      const hit = cveFindings.find((f) => f.cveDetails?.packageName === d.name);
      return {
        name: d.name,
        kind: "package" as const,
        version: d.version,
        status: (hit ? (hit.severity === "P0" ? "critical" : "warning") : "healthy") as "healthy" | "warning" | "critical",
        officialUrl: hit?.officialUrl,
      };
    }),
  ];

  steps.push(`Prioritized ${p0Count} P0, ${p1Count} P1, ${p2Count} P2 issues (${noisePct}% changelog noise filtered) via ${apiResult.aiModelUsed}`);

  const savedSched = (await env.BREAKLINE_KV.get(`schedule:${repo}`, "json").catch(() => null)) as {
    intervalHours?: number;
    autoPrOnCron?: boolean;
  } | null;
  const scheduleHours = savedSched?.intervalHours ?? 6;
  const autoPrOnCron = savedSched?.autoPrOnCron ?? true;

  const report: ScanReport = {
    scanId: `scan-${Date.now().toString(36)}`,
    repo,
    branch,
    headSha,
    scanMode,
    hasBreaklineMd: Boolean(parsedManifest),
    breaklineMdPreview,
    breaklineMdPrUrl,
    aiModelUsed: apiResult.aiModelUsed,
    crawlSources: crawled.map((c) => ({ vendor: c.vendor, method: c.sourceMethod, url: c.officialUrl })),
    scheduleHours,
    autoPrOnCron,
    scannedAt: new Date().toISOString(),
    durationMs: Date.now() - start,
    steps,
    summary: {
      dependenciesDetected: deps.length,
      apisDetected: apis.length,
      modelsDetected: models.length,
      totalChangesEvaluated: totalEval,
      noiseSkipped: apiResult.noiseSkipped,
      noiseSkippedPct: noisePct,
      p0Count,
      p1Count,
      p2Count,
      cveCount: cveFindings.length,
      estimatedModelSavingsPct: avgModelSavings,
      prsCreated: allFindings.filter((f) => Boolean(f.actions.prUrl)).length,
      emailsSent: allFindings.filter((f) => Boolean(f.actions.emailSentAt)).length,
    },
    detectedStack,
    findings: allFindings,
  };

  // Persist scan + connected repo in KV (both exact & lowercase keys to prevent case-mismatch 404s)
  const reportJson = JSON.stringify(report);
  await env.BREAKLINE_KV.put(`scan:${repo}`, reportJson);
  await env.BREAKLINE_KV.put(`scan:${repo.toLowerCase()}`, reportJson);
  const connected = ((await env.BREAKLINE_KV.get("repos:connected", "json").catch(() => null)) as string[] | null) || [];
  if (!connected.includes(repo)) {
    connected.unshift(repo);
    await env.BREAKLINE_KV.put("repos:connected", JSON.stringify(connected.slice(0, 20)));
  }

  return report;
}

// 1. Verify GitHub PAT
app.post("/api/auth/verify", async (c) => {
  const token = resolveGitHubToken(c);
  if (!token) {
    return c.json({ ok: false, error: "No GitHub PAT provided and no GITHUB_TOKEN secret configured." }, 401);
  }
  try {
    const user = await verifyGitHubToken(token);
    return c.json({ ok: true, user, usingServerSecret: !c.req.header("X-GitHub-Token") });
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : "Auth failed" }, 401);
  }
});

// 2. Check if server has a default GITHUB_TOKEN configured
app.get("/api/auth/status", async (c) => {
  return c.json({
    hasServerToken: Boolean(c.env.GITHUB_TOKEN),
    hasCrustdataKey: Boolean(c.env.CRUSTDATA_API_KEY),
    hasEmailBinding: Boolean(c.env.SEND_EMAIL || c.env.RESEND_API_KEY),
    aiModel: "@cf/openai/gpt-oss-120b",
  });
});

// 3. List user repos + connected repos
app.get("/api/repos", async (c) => {
  const token = resolveGitHubToken(c);
  const connected = ((await c.env.BREAKLINE_KV.get("repos:connected", "json").catch(() => null)) as string[] | null) || [];

  const connectedSummaries = await Promise.all(
    connected.map(async (repo) => {
      const scan = (await c.env.BREAKLINE_KV.get(`scan:${repo}`, "json").catch(() => null)) as ScanReport | null;
      return {
        repo,
        p0Count: scan?.summary.p0Count || 0,
        p1Count: scan?.summary.p1Count || 0,
        hasBreaklineMd: scan?.hasBreaklineMd || false,
        scannedAt: scan?.scannedAt || null,
      };
    })
  );

  if (!token) {
    return c.json({ repos: [], connected: connectedSummaries });
  }

  try {
    const repos = await listUserRepos(token);
    return c.json({ repos, connected: connectedSummaries });
  } catch (err) {
    return c.json({ repos: [], connected: connectedSummaries, error: err instanceof Error ? err.message : "Failed" });
  }
});

// 3b. Configure selected repos & per-repo cron interval + auto-PR toggle
app.post("/api/repos/configure", async (c) => {
  try {
    const body = (await c.req.json()) as {
      repos?: string[];
      repo?: string;
      intervalHours?: number;
      autoPrOnCron?: boolean;
      alertEmail?: string;
    };
    const interval = typeof body.intervalHours === "number" ? body.intervalHours : 6;
    const autoPrOnCron = typeof body.autoPrOnCron === "boolean" ? body.autoPrOnCron : true;
    const alertEmail = body.alertEmail?.trim() || undefined;
    const connected = ((await c.env.BREAKLINE_KV.get("repos:connected", "json").catch(() => null)) as string[] | null) || [];

    if (body.repos && Array.isArray(body.repos)) {
      const normalized = body.repos.map((r) => normalizeRepo(r));
      const merged = Array.from(new Set([...normalized, ...connected])).slice(0, 25);
      await c.env.BREAKLINE_KV.put("repos:connected", JSON.stringify(merged));
      for (const r of normalized) {
        await c.env.BREAKLINE_KV.put(`schedule:${r}`, JSON.stringify({ repo: r, intervalHours: interval, autoPrOnCron, alertEmail }));
      }
      return c.json({ ok: true, connected: merged, intervalHours: interval, autoPrOnCron, alertEmail });
    }

    if (body.repo) {
      const r = normalizeRepo(body.repo);
      const prev = (await c.env.BREAKLINE_KV.get(`schedule:${r}`, "json").catch(() => null)) as {
        intervalHours?: number;
        autoPrOnCron?: boolean;
        alertEmail?: string;
        lastRunAt?: string;
      } | null;
      const next = {
        repo: r,
        intervalHours: typeof body.intervalHours === "number" ? body.intervalHours : (prev?.intervalHours ?? 6),
        autoPrOnCron: typeof body.autoPrOnCron === "boolean" ? body.autoPrOnCron : (prev?.autoPrOnCron ?? true),
        alertEmail: alertEmail !== undefined ? alertEmail : prev?.alertEmail,
        lastRunAt: prev?.lastRunAt,
      };
      await c.env.BREAKLINE_KV.put(`schedule:${r}`, JSON.stringify(next));
      const report = (await c.env.BREAKLINE_KV.get(`scan:${r}`, "json").catch(() => null)) as ScanReport | null;
      if (report) {
        report.scheduleHours = next.intervalHours;
        report.autoPrOnCron = next.autoPrOnCron;
        await c.env.BREAKLINE_KV.put(`scan:${r}`, JSON.stringify(report));
      }
      return c.json({ ok: true, ...next });
    }

    return c.json({ error: "Provide repos[] or repo" }, 400);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : "Failed to configure repos" }, 400);
  }
});

// 3c. Remove a monitored repo cleanly
app.delete("/api/repos/:owner/:name", async (c) => {
  const repo = `${c.req.param("owner")}/${c.req.param("name")}`;
  const connected = ((await c.env.BREAKLINE_KV.get("repos:connected", "json").catch(() => null)) as string[] | null) || [];
  const next = connected.filter((r) => r.toLowerCase() !== repo.toLowerCase());
  await c.env.BREAKLINE_KV.put("repos:connected", JSON.stringify(next));
  await c.env.BREAKLINE_KV.delete(`schedule:${repo}`).catch(() => {});
  await c.env.BREAKLINE_KV.delete(`scan:${repo}`).catch(() => {});
  return c.json({ ok: true, removed: repo, connected: next });
});

// 4. Run 3-task scan (with BREAKLINE.md incremental optimization)
app.post("/api/scan", async (c) => {
  try {
    const body = (await c.req.json()) as { repo?: string; forceFullScan?: boolean };
    if (!body.repo) return c.json({ error: "Missing repo" }, 400);
    const repo = normalizeRepo(body.repo);
    const ghToken = resolveGitHubToken(c);
    const report = await runRepositoryScan({ repo, env: c.env, ghToken, forceFullScan: body.forceFullScan });
    return c.json(report);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : "Scan failed" }, 400);
  }
});

// 5. Load saved scan report from KV
app.get("/api/scans/:owner/:name", async (c) => {
  const repo = `${c.req.param("owner")}/${c.req.param("name")}`;
  const scan = await c.env.BREAKLINE_KV.get(`scan:${repo}`, "json");
  if (!scan) return c.json({ error: "No scan found" }, 404);
  return c.json(scan);
});

// 6. Raise real GitHub Fix PR for a specific finding
app.post("/api/action/pr", async (c) => {
  try {
    const token = resolveGitHubToken(c);
    if (!token) return c.json({ error: "GitHub PAT with 'repo' scope is required to raise a PR." }, 401);

    const body = (await c.req.json()) as { repo?: string; findingId?: string; allowAiRewrite?: boolean };
    if (!body.repo || !body.findingId) return c.json({ error: "Missing repo or findingId" }, 400);

    const repo = normalizeRepo(body.repo);
    const report =
      ((await c.env.BREAKLINE_KV.get(`scan:${repo}`, "json")) as ScanReport | null) ||
      ((await c.env.BREAKLINE_KV.get(`scan:${repo.toLowerCase()}`, "json")) as ScanReport | null);
    if (!report) return c.json({ error: `No saved scan found for ${repo}. Click Re-scan first.` }, 404);

    const finding = report.findings.find((f) => f.id === body.findingId);
    if (!finding) return c.json({ error: `Finding ${body.findingId} not found in latest scan. Click Re-scan and retry.` }, 404);
    const targetFile = (finding.fixPlan.targetFile || finding.codeMatches[0]?.file || finding.staleDocMatches[0]?.file || "").replace(/^\/+/, "");
    if (!targetFile) {
      return c.json({ error: "No target file identified for this finding." }, 400);
    }

    const isDraftRewrite = !finding.fixPlan.safeForAutoPr;
    if (isDraftRewrite && !body.allowAiRewrite) {
      return c.json({ error: finding.fixPlan.skipPrReason || "Finding marked unsafe for automatic PR." }, 400);
    }

    const currentFile = await getSingleFile(repo, targetFile, report.branch, token);
    if (!currentFile) return c.json({ error: `Could not read ${targetFile} from ${repo}` }, 404);

    let patchedContent: string;
    let rewriteModel: string | null = null;

    if (isDraftRewrite) {
      const rw = await generateAiFileRewrite({
        env: c.env,
        finding,
        targetFile,
        currentContent: currentFile.content,
      });
      patchedContent = rw.patchedContent;
      rewriteModel = rw.modelUsed;
    } else {
      patchedContent = applyFilePatch(currentFile.content, finding);
      if (patchedContent === currentFile.content) {
        const rw = await generateAiFileRewrite({
          env: c.env,
          finding,
          targetFile,
          currentContent: currentFile.content,
        });
        patchedContent = rw.patchedContent;
        rewriteModel = rw.modelUsed;
      }
    }

    // AI Pre-PR Cross-File Ripple-Effect Audit across the repo codebase
    const repoFiles = await fetchRepoFiles(repo, report.branch, token);
    const audit = await reviewPatchRippleImpact({ env: c.env, finding, repoFiles });
    finding.actions.aiImpactAudit = audit;

    let openAsDraft = isDraftRewrite;
    if (audit.verdict === "BLOCK_AUTO_PR") {
      // Instead of failing, automatically pivot to AI-rewritten fix + Draft PR for human review
      openAsDraft = true;
      const fallbackFinding: Finding = {
        ...finding,
        reason: `${finding.reason} Note: AI Cross-File Audit warned: ${audit.summary} — upgrade/fix safely instead of breaking dependent scripts/code.`,
        fixPlan:
          finding.fixPlan.actionType === "remove_unused_dep" && finding.cveDetails?.fixedVersion
            ? {
                ...finding.fixPlan,
                actionType: "upgrade_dep",
                diffPreview: `- ${finding.cveDetails.packageName}@${finding.cveDetails.currentVersion}\n+ ${finding.cveDetails.packageName}@${finding.cveDetails.fixedVersion} (upgraded instead of removed — ${audit.summary})`,
              }
            : finding.fixPlan,
      };
      const upgraded =
        fallbackFinding.fixPlan.actionType === "upgrade_dep"
          ? applyFilePatch(currentFile.content, fallbackFinding)
          : currentFile.content;
      if (upgraded !== currentFile.content) {
        patchedContent = upgraded;
        rewriteModel = "safe-upgrade-fallback";
      } else {
        const rw = await generateAiFileRewrite({
          env: c.env,
          finding: fallbackFinding,
          targetFile,
          currentContent: currentFile.content,
        });
        patchedContent = rw.patchedContent;
        rewriteModel = rw.modelUsed;
      }
    }

    // Always include BREAKLINE.md at the target repo root so subsequent scans are incremental
    const prFiles: Array<{ path: string; content: string }> = [{ path: targetFile, content: patchedContent }];
    if (report.breaklineMdPreview) {
      prFiles.push({ path: "BREAKLINE.md", content: report.breaklineMdPreview });
    }

    const pr = await createFixPullRequest({
      repo,
      baseBranch: report.branch,
      token,
      branchName: `breakline/${finding.id}`,
      commitMessage: `fix(breakline): ${finding.title.slice(0, 68)}`,
      prTitle: `${openAsDraft ? "[Breakline Draft] " : `[Breakline ${finding.severity}] `}${finding.title}`,
      draft: openAsDraft,
      prBody: [
        `## ${openAsDraft ? "AI-Reviewed Draft PR by Breakline (Needs Human Review)" : "Automated Fix by Breakline"}`,
        "",
        `- **Severity:** \`${finding.severity}\``,
        `- **Category:** \`${finding.category}\``,
        `- **Reason:** ${finding.reason}`,
        `- **Official Reference:** ${finding.officialUrl}`,
        ...(rewriteModel ? [`- **Code Rewrite Model:** \`${rewriteModel}\``] : []),
        "",
        "### AI Cross-File Ripple-Effect Audit",
        `- **Verdict:** \`${audit.verdict}\` (via \`${audit.modelUsed}\`)`,
        `- **Files Checked:** ${audit.checkedFiles.map((f) => `\`${f}\``).join(", ")}`,
        `- **Other Impacted Files:** ${audit.affectedOtherFiles.length ? audit.affectedOtherFiles.map((f) => `\`${f}\``).join(", ") : "None detected"}`,
        `- **Analysis:** ${audit.summary}`,
        "",
        "### Diff Preview",
        "```diff",
        finding.fixPlan.diffPreview,
        "```",
      ].join("\n"),
      files: prFiles,
    });

    finding.actions.prUrl = pr.prUrl;
    finding.actions.prNumber = pr.prNumber;
    report.summary.prsCreated = report.findings.filter((f) => Boolean(f.actions.prUrl)).length;

    await c.env.BREAKLINE_KV.put(`dedupe:pr:${repo}:${finding.id}`, JSON.stringify(pr));
    await c.env.BREAKLINE_KV.put(`scan:${repo}`, JSON.stringify(report));

    return c.json({ ok: true, prUrl: pr.prUrl, prNumber: pr.prNumber, audit });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : "Failed to raise PR" }, 400);
  }
});

// 7. Raise real GitHub PR to add/update BREAKLINE.md manifest in repo
app.post("/api/action/breakline-md", async (c) => {
  try {
    const token = resolveGitHubToken(c);
    if (!token) return c.json({ error: "GitHub PAT with 'repo' scope is required." }, 401);

    const body = (await c.req.json()) as { repo?: string };
    if (!body.repo) return c.json({ error: "Missing repo" }, 400);

    const repo = normalizeRepo(body.repo);
    const report = (await c.env.BREAKLINE_KV.get(`scan:${repo}`, "json")) as ScanReport | null;
    if (!report) return c.json({ error: "Run a scan first." }, 404);

    const pr = await createFixPullRequest({
      repo,
      baseBranch: report.branch,
      token,
      branchName: `breakline/manifest-${Date.now().toString().slice(-4)}`,
      commitMessage: "chore(breakline): add/update BREAKLINE.md dependency & model manifest",
      prTitle: "[Breakline] Add/Update BREAKLINE.md for incremental scanning",
      prBody:
        "Adds `BREAKLINE.md` at the repository root tracking all dependent external APIs, AI models, and OSV.dev CVE status. Subsequent Breakline runs read this file directly instead of scanning the entire codebase.",
      files: [{ path: "BREAKLINE.md", content: report.breaklineMdPreview }],
    });

    report.breaklineMdPrUrl = pr.prUrl;
    await c.env.BREAKLINE_KV.put(`dedupe:manifest-pr:${repo}`, pr.prUrl);
    await c.env.BREAKLINE_KV.put(`scan:${repo}`, JSON.stringify(report));

    return c.json({ ok: true, prUrl: pr.prUrl, prNumber: pr.prNumber });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : "Failed to raise BREAKLINE.md PR" }, 400);
  }
});

// 8. Send Cloudflare Email Alert
app.post("/api/action/email", async (c) => {
  try {
    const body = (await c.req.json()) as { repo?: string; findingId?: string; toEmail?: string };
    if (!body.repo) return c.json({ error: "Missing repo" }, 400);

    const repo = normalizeRepo(body.repo);
    const report = (await c.env.BREAKLINE_KV.get(`scan:${repo}`, "json")) as ScanReport | null;
    if (!report) return c.json({ error: "Run a scan first." }, 404);

    const finding = body.findingId ? report.findings.find((f) => f.id === body.findingId) : undefined;
    const result = await sendBreaklineEmailAlert({ env: c.env, report, finding, toEmail: body.toEmail });

    const now = new Date().toISOString();
    if (finding) {
      finding.actions.emailSentAt = now;
      await c.env.BREAKLINE_KV.put(`dedupe:email:${repo}:${finding.id}`, now);
    }
    report.summary.emailsSent = report.findings.filter((f) => Boolean(f.actions.emailSentAt)).length + (finding ? 0 : 1);
    await c.env.BREAKLINE_KV.put(`scan:${repo}`, JSON.stringify(report));

    return c.json({ ok: true, ...result });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : "Email failed" }, 400);
  }
});

async function runCronAutopilotForRepo(params: {
  repo: string;
  env: Env;
  token?: string;
  autoPrOnCron: boolean;
}): Promise<{ report: ScanReport; autoPrsCreated: Array<{ findingId: string; prUrl: string; prNumber: number }> }> {
  const { repo, env, token, autoPrOnCron } = params;
  const report = await runRepositoryScan({ repo, env, ghToken: token });
  const autoPrsCreated: Array<{ findingId: string; prUrl: string; prNumber: number }> = [];

  if (autoPrOnCron && token) {
    // Auto-raise deduplicated Fix PRs for up to 2 safe P0/P1 findings per cron tick
    const candidates = report.findings
      .filter((f) => (f.severity === "P0" || f.severity === "P1") && f.fixPlan.safeForAutoPr && !f.actions.prUrl && f.fixPlan.targetFile)
      .slice(0, 2);

    if (candidates.length > 0) {
      const repoFiles = await fetchRepoFiles(repo, report.branch, token);
      for (const finding of candidates) {
        try {
          const targetFile = finding.fixPlan.targetFile!;
          const currentFile = await getSingleFile(repo, targetFile, report.branch, token);
          if (!currentFile) continue;
          const patchedContent = applyFilePatch(currentFile.content, finding);
          if (patchedContent === currentFile.content) continue;

          const audit = await reviewPatchRippleImpact({ env, finding, repoFiles });
          finding.actions.aiImpactAudit = audit;
          if (audit.verdict === "BLOCK_AUTO_PR") continue;

          const prFiles: Array<{ path: string; content: string }> = [{ path: targetFile, content: patchedContent }];
          if (report.hasBreaklineMd && report.breaklineMdPreview) {
            prFiles.push({ path: "BREAKLINE.md", content: report.breaklineMdPreview });
          }

          const pr = await createFixPullRequest({
            repo,
            baseBranch: report.branch,
            token,
            branchName: `breakline/cron-${finding.id}`,
            commitMessage: `fix(breakline-cron): ${finding.title.slice(0, 62)}`,
            prTitle: `[Breakline Auto-PR ${finding.severity}] ${finding.title}`,
            prBody: `## Scheduled Autopilot Fix by Breakline\n\n- **Reason:** ${finding.reason}\n- **Official Source:** ${finding.officialUrl}\n- **AI Cross-File Audit (${audit.modelUsed}):** \`${audit.verdict}\` — ${audit.summary}\n\n\`\`\`diff\n${finding.fixPlan.diffPreview}\n\`\`\``,
            files: prFiles,
          });

          finding.actions.prUrl = pr.prUrl;
          finding.actions.prNumber = pr.prNumber;
          autoPrsCreated.push({ findingId: finding.id, prUrl: pr.prUrl, prNumber: pr.prNumber });
          await env.BREAKLINE_KV.put(`dedupe:pr:${repo}:${finding.id}`, JSON.stringify(pr));
        } catch {
          // continue to next candidate
        }
      }
      report.summary.prsCreated = report.findings.filter((f) => Boolean(f.actions.prUrl)).length;
      await env.BREAKLINE_KV.put(`scan:${repo}`, JSON.stringify(report));
    }
  }

  return { report, autoPrsCreated };
}

// 9. Trigger Cron Autopilot on demand (for live testing/demo)
app.post("/api/cron/run-now", async (c) => {
  try {
    const token = resolveGitHubToken(c);
    const body = (await c.req.json()) as { repo?: string };
    if (!body.repo) return c.json({ error: "Missing repo" }, 400);
    const repo = normalizeRepo(body.repo);
    const sched = (await c.env.BREAKLINE_KV.get(`schedule:${repo}`, "json").catch(() => null)) as {
      autoPrOnCron?: boolean;
    } | null;
    const { report, autoPrsCreated } = await runCronAutopilotForRepo({
      repo,
      env: c.env,
      token,
      autoPrOnCron: sched?.autoPrOnCron ?? true,
    });
    return c.json({ ok: true, report, autoPrsCreated });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : "Cron run failed" }, 400);
  }
});

// Static assets fallback
app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledEvent, env: Env): Promise<void> {
    const connected = ((await env.BREAKLINE_KV.get("repos:connected", "json").catch(() => null)) as string[] | null) || [];
    const now = Date.now();
    for (const repo of connected.slice(0, 8)) {
      try {
        const sched = (await env.BREAKLINE_KV.get(`schedule:${repo}`, "json").catch(() => null)) as {
          intervalHours?: number;
          autoPrOnCron?: boolean;
          alertEmail?: string;
          lastRunAt?: string;
        } | null;
        const intervalHours = sched?.intervalHours ?? 6;
        if (intervalHours <= 0) continue; // Cron disabled for this repo
        const lastMs = sched?.lastRunAt ? Date.parse(sched.lastRunAt) : 0;
        if (now - lastMs < intervalHours * 3600_000) continue;

        const { report } = await runCronAutopilotForRepo({
          repo,
          env,
          token: env.GITHUB_TOKEN,
          autoPrOnCron: sched?.autoPrOnCron ?? true,
        });
        await env.BREAKLINE_KV.put(
          `schedule:${repo}`,
          JSON.stringify({
            repo,
            intervalHours,
            autoPrOnCron: sched?.autoPrOnCron ?? true,
            alertEmail: sched?.alertEmail,
            lastRunAt: new Date(now).toISOString(),
          })
        );
        if (report.summary.p0Count > 0) {
          await sendBreaklineEmailAlert({ env, report, toEmail: sched?.alertEmail });
        }
      } catch {
        // continue to next repo
      }
    }
  },
};
