import type { BreaklineManifest, DetectedApiUsage, DetectedModelUsage, Finding } from "./types";

export function parseBreaklineMd(content: string): BreaklineManifest | null {
  const fmMatch = content.match(/^---\n([\s\S]*?)\n---/);
  if (!fmMatch) return null;

  const getField = (key: string): string => {
    const m = fmMatch[1].match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
    return m ? m[1].trim() : "";
  };

  const parseTable = (sectionHeading: string): string[][] => {
    const idx = content.indexOf(sectionHeading);
    if (idx === -1) return [];
    const rest = content.slice(idx + sectionHeading.length);
    const nextSection = rest.search(/\n##\s+/);
    const block = nextSection === -1 ? rest : rest.slice(0, nextSection);
    const rows = block
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.startsWith("|") && l.endsWith("|"));
    // Skip header row and separator row
    return rows.slice(2).map((r) =>
      r
        .slice(1, -1)
        .split("|")
        .map((c) => c.trim().replace(/^`|`$/g, ""))
    );
  };

  const apis = parseTable("## 1. Dependent External APIs").map((c) => ({
    vendor: c[0] || "",
    category: c[1] || "",
    endpoints: c[2] || "",
    files: c[3] || "",
    officialUrl: c[4] || "",
    status: c[5] || "HEALTHY",
    lastChecked: c[6] || "",
  }));

  const models = parseTable("## 2. Tracked AI Models").map((c) => ({
    provider: c[0] || "",
    modelId: c[1] || "",
    files: c[2] || "",
    status: c[3] || "ACTIVE",
    shutdownDate: c[4] || "—",
    replacement: c[5] || "—",
    savings: c[6] || "—",
  }));

  const vulns = parseTable("## 3. Dependency Vulnerability Ledger (OSV.dev)").map((c) => ({
    pkg: c[0] || "",
    ecosystem: c[1] || "",
    currentVersion: c[2] || "",
    used: c[3] || "",
    advisory: c[4] || "",
    fixedVersion: c[5] || "—",
    action: c[6] || "",
  }));

  return {
    repo: getField("repo"),
    branch: getField("branch"),
    lastScannedSha: getField("last_scanned_sha"),
    lastScannedAt: getField("last_scanned_at"),
    apis: apis.filter((a) => a.vendor && a.vendor !== "None detected"),
    models: models.filter((m) => m.modelId && m.modelId !== "None detected"),
    vulns: vulns.filter((v) => v.pkg && v.pkg !== "None detected"),
  };
}

export function extractTrackedPaths(manifest: BreaklineManifest): string[] {
  const paths = new Set<string>();
  const addFromField = (field: string) => {
    for (const part of field.split(",")) {
      const clean = part.trim().replace(/^`|`$/g, "").split(":")[0].trim();
      if (clean && clean.includes(".") && !clean.startsWith("http")) paths.add(clean);
    }
  };
  for (const a of manifest.apis) addFromField(a.files);
  for (const m of manifest.models) addFromField(m.files);
  paths.add("package.json");
  paths.add("requirements.txt");
  paths.add("README.md");
  return Array.from(paths);
}

export function generateBreaklineMd(params: {
  repo: string;
  branch: string;
  headSha: string;
  apis: DetectedApiUsage[];
  models: DetectedModelUsage[];
  findings: Finding[];
}): string {
  const { repo, branch, headSha, apis, models, findings } = params;
  const now = new Date().toISOString();
  const today = now.slice(0, 10);

  const apiRows =
    apis.length === 0
      ? `| None detected | — | — | — | — | \`HEALTHY\` | ${today} |`
      : apis
          .map((api) => {
            const hit = findings.find((f) => f.category === "api_breaking" && f.vendor.toLowerCase() === api.vendor.toLowerCase() && f.severity !== "SKIP");
            const status = hit ? (hit.severity === "P0" ? "BREAKING" : "WARNING") : "HEALTHY";
            const files = Array.from(new Set(api.matches.map((m) => `\`${m.file}:${m.line}\``))).slice(0, 3).join(", ") || "—";
            const eps = api.endpoints.slice(0, 2).map((e) => `\`${e}\``).join(", ") || "SDK usage";
            return `| ${api.vendor} | ${api.category} | ${eps} | ${files} | ${api.officialUrl} | \`${status}\` | ${today} |`;
          })
          .join("\n");

  const modelRows =
    models.length === 0
      ? `| None detected | — | — | \`ACTIVE\` | — | — | — |`
      : models
          .map((mod) => {
            const hit = findings.find((f) => f.category === "model_deprecation" && f.modelReplacement?.currentModel === mod.modelId);
            const files = Array.from(new Set(mod.matches.map((m) => `\`${m.file}:${m.line}\``))).slice(0, 3).join(", ") || "—";
            const status = hit?.modelReplacement?.status.toUpperCase() || "ACTIVE";
            const shutdown = hit?.modelReplacement?.shutdownDate || "—";
            const replacement = hit?.modelReplacement ? `\`${hit.modelReplacement.dropInModel}\` / \`${hit.modelReplacement.cheaperModel}\`` : "—";
            const savings = hit?.modelReplacement?.estimatedCostSavingsPct ? `~${hit.modelReplacement.estimatedCostSavingsPct}%` : "—";
            return `| ${mod.provider} | \`${mod.modelId}\` | ${files} | \`${status}\` | ${shutdown} | ${replacement} | ${savings} |`;
          })
          .join("\n");

  const cveFindings = findings.filter((f) => f.category === "security_cve" && f.cveDetails);
  const vulnRows =
    cveFindings.length === 0
      ? `| None detected | — | — | — | — | — | \`CLEAN\` |`
      : cveFindings
          .map((f) => {
            const c = f.cveDetails!;
            const used = c.usedInRepo ? "Yes" : "No (unused)";
            const action =
              f.fixPlan.actionType === "remove_unused_dep"
                ? "AUTO_PR_REMOVE"
                : f.fixPlan.safeForAutoPr
                  ? "AUTO_PR_UPGRADE"
                  : "MANUAL_REVIEW";
            return `| \`${c.packageName}\` | ${c.ecosystem} | \`${c.currentVersion}\` | ${used} | \`${c.id}\` (${f.severity}) | \`${c.fixedVersion || "—"}\` | \`${action}\` |`;
          })
          .join("\n");

  return `---
breakline_version: 1
repo: ${repo}
branch: ${branch}
last_scanned_sha: ${headSha}
last_scanned_at: ${now}
---

# BREAKLINE.md — Tracked Dependencies, APIs & AI Models

> Auto-maintained by **Breakline**. Subsequent scans read this file instead of re-scanning the entire repository.

## 1. Dependent External APIs

| Vendor | Category | Endpoints / Usage | Files | Official Changelog | Status | Last Checked |
|---|---|---|---|---|---|---|
${apiRows}

## 2. Tracked AI Models

| Provider | Model ID | Files | Status | Shutdown Date | Recommended Replacement | Est. Savings |
|---|---|---|---|---|---|---|
${modelRows}

## 3. Dependency Vulnerability Ledger (OSV.dev)

| Package | Ecosystem | Current Version | Used in Repo? | CVE / Advisory | Fixed Version | Action |
|---|---|---|---|---|---|---|
${vulnRows}
`;
}
