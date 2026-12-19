import type { DetectedDependency, DetectedSecret, Finding, RepoFile, Severity } from "./types";

interface OsvBatchResponse {
  results?: Array<{
    vulns?: Array<{ id: string; modified?: string }>;
  }>;
}

interface OsvVulnDetail {
  id: string;
  summary?: string;
  details?: string;
  aliases?: string[];
  severity?: Array<{ type: string; score: string }>;
  database_specific?: { severity?: string };
  references?: Array<{ type: string; url: string }>;
  affected?: Array<{
    package?: { name: string; ecosystem: string };
    ranges?: Array<{
      events?: Array<{ introduced?: string; fixed?: string }>;
    }>;
  }>;
}

function majorVersion(ver: string): number | null {
  const m = ver.match(/^(\d+)/);
  return m ? Number(m[1]) : null;
}

function mapSeverity(detail: OsvVulnDetail): Severity {
  const dbSev = (detail.database_specific?.severity || "").toUpperCase();
  if (dbSev === "CRITICAL" || dbSev === "HIGH") return "P0";
  if (dbSev === "MODERATE" || dbSev === "MEDIUM") return "P1";
  return "P1";
}

function extractFixedVersion(detail: OsvVulnDetail, pkgName: string): string | null {
  for (const aff of detail.affected || []) {
    if (aff.package && aff.package.name.toLowerCase() !== pkgName.toLowerCase()) continue;
    for (const range of aff.ranges || []) {
      for (const ev of range.events || []) {
        if (ev.fixed) return ev.fixed;
      }
    }
  }
  return null;
}

function shortHash(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

export async function scanDependenciesWithOsv(
  deps: DetectedDependency[],
  files: RepoFile[]
): Promise<Finding[]> {
  if (deps.length === 0) return [];

  const limited = deps.slice(0, 40);
  const queryBody = {
    queries: limited.map((d) => ({
      package: { name: d.name, ecosystem: d.ecosystem },
      version: d.version,
    })),
  };

  let batch: OsvBatchResponse;
  try {
    const res = await fetch("https://api.osv.dev/v1/querybatch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(queryBody),
    });
    if (!res.ok) return [];
    batch = (await res.json()) as OsvBatchResponse;
  } catch {
    return [];
  }

  const hits: Array<{ dep: DetectedDependency; vulnId: string }> = [];
  (batch.results || []).forEach((r, idx) => {
    const firstVuln = r.vulns?.[0];
    if (firstVuln && limited[idx]) {
      hits.push({ dep: limited[idx], vulnId: firstVuln.id });
    }
  });

  const findings: Finding[] = [];
  const manifestMap = new Map(files.filter((f) => f.kind === "manifest").map((f) => [f.path, f]));

  const detailed = await Promise.all(
    hits.slice(0, 8).map(async ({ dep, vulnId }) => {
      try {
        const res = await fetch(`https://api.osv.dev/v1/vulns/${encodeURIComponent(vulnId)}`);
        if (!res.ok) return null;
        const detail = (await res.json()) as OsvVulnDetail;
        return { dep, detail };
      } catch {
        return null;
      }
    })
  );

  for (const item of detailed) {
    if (!item) continue;
    const { dep, detail } = item;
    const cveAlias = detail.aliases?.find((a) => a.startsWith("CVE-")) || detail.id;
    const fixedVersion = extractFixedVersion(detail, dep.name);
    const usedInRepo = dep.usedInFiles.length > 0;
    const curMaj = majorVersion(dep.version);
    const fixMaj = fixedVersion ? majorVersion(fixedVersion) : null;
    const isMajorBump = curMaj !== null && fixMaj !== null && fixMaj > curMaj;

    const officialUrl =
      detail.references?.find((r) => r.type === "ADVISORY")?.url ||
      detail.references?.[0]?.url ||
      `https://osv.dev/vulnerability/${detail.id}`;

    const manifestFile = manifestMap.get(dep.manifestFile);
    const manifestLines = manifestFile ? manifestFile.content.split("\n") : [];
    const origManifestLine = manifestLines[dep.line - 1] || `"${dep.name}": "${dep.rawSpec}"`;

    let fixPlan: Finding["fixPlan"];
    let reason: string;

    if (!usedInRepo) {
      reason = `Vulnerable (${cveAlias}) and UNUSED anywhere in the codebase — safe to remove from ${dep.manifestFile} with zero breaking risk.`;
      fixPlan = {
        safeForAutoPr: true,
        actionType: "remove_unused_dep",
        targetFile: dep.manifestFile,
        originalLine: origManifestLine,
        replacementLine: "",
        diffPreview: `- ${origManifestLine.trim()}\n+ (removed unused vulnerable dependency "${dep.name}")`,
      };
    } else if (fixedVersion && !isMajorBump) {
      const updatedLine = origManifestLine.replace(dep.version, fixedVersion);
      reason = `Actively used in ${dep.usedInFiles.length} file(s). Non-breaking upgrade (${dep.version} -> ${fixedVersion}) patches ${cveAlias} safely.`;
      fixPlan = {
        safeForAutoPr: true,
        actionType: "upgrade_dep",
        targetFile: dep.manifestFile,
        originalLine: origManifestLine,
        replacementLine: updatedLine,
        diffPreview: `- ${origManifestLine.trim()}\n+ ${updatedLine.trim()}`,
      };
    } else {
      reason = fixedVersion
        ? `Actively used in ${dep.usedInFiles.length} file(s) and fix requires a major version jump (${dep.version} -> ${fixedVersion}). Skipped auto-PR to avoid breaking code.`
        : `Actively used in ${dep.usedInFiles.length} file(s) with no patched version published yet for ${cveAlias}.`;
      fixPlan = {
        safeForAutoPr: false,
        actionType: "manual_refactor",
        skipPrReason: fixedVersion
          ? `Major bump (${dep.version} -> ${fixedVersion}) on actively used package may introduce breaking changes.`
          : "No upstream patched version available yet.",
        targetFile: dep.manifestFile,
        diffPreview: fixedVersion
          ? `- ${origManifestLine.trim()}\n+ (manual upgrade to ${fixedVersion} required — review breaking changes)`
          : `# No fixed version available yet for ${dep.name}@${dep.version}`,
      };
    }

    findings.push({
      id: `cve-${shortHash(`${dep.name}:${dep.version}:${detail.id}`)}`,
      category: "security_cve",
      severity: mapSeverity(detail),
      title: `${cveAlias}: ${dep.name}@${dep.version}${detail.summary ? ` — ${detail.summary.slice(0, 75)}` : ""}`,
      vendor: dep.name,
      reason,
      officialUrl,
      deadline: null,
      codeMatches:
        dep.usedInFiles.length > 0
          ? dep.usedInFiles.slice(0, 4).map((u) => ({
              file: u.file,
              line: u.line,
              snippet: u.snippet,
              context: u.snippet,
            }))
          : [
              {
                file: dep.manifestFile,
                line: dep.line,
                snippet: origManifestLine.trim(),
                context: origManifestLine.trim(),
              },
            ],
      staleDocMatches: [],
      cveDetails: {
        id: cveAlias,
        packageName: dep.name,
        ecosystem: dep.ecosystem,
        currentVersion: dep.version,
        fixedVersion,
        usedInRepo,
        isMajorBump,
      },
      fixPlan,
      actions: {},
    });
  }

  return findings;
}

export function buildSecretFindings(secrets: DetectedSecret[]): Finding[] {
  return secrets.map((s) => {
    const isPy = s.file.endsWith(".py");
    const envRef = isPy ? `os.environ["${s.envVarSuggestion}"]` : `process.env.${s.envVarSuggestion}`;
    return {
      id: `sec-${shortHash(`${s.file}:${s.line}:${s.kind}`)}`,
      category: "security_cve",
      severity: "P0",
      title: `Hardcoded ${s.kind} detected in ${s.file}:${s.line}`,
      vendor: "Security",
      reason: `Plaintext credential committed in source code — rotate immediately and load from ${envRef}.`,
      officialUrl: "https://docs.github.com/en/code-security/secret-scanning/about-secret-scanning",
      deadline: "Immediate",
      codeMatches: [
        {
          file: s.file,
          line: s.line,
          snippet: s.redactedSnippet,
          context: s.redactedSnippet,
        },
      ],
      staleDocMatches: [],
      fixPlan: {
        safeForAutoPr: true,
        actionType: "replace_secret",
        targetFile: s.file,
        diffPreview: `- ${s.redactedSnippet}\n+ // Load via ${envRef}`,
      },
      actions: {},
    };
  });
}
