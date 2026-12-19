import { createMimeMessage } from "mimetext";
import type { Env, Finding, ScanReport } from "./types";

export interface EmailSendResult {
  delivered: boolean;
  mode: "cloudflare_email" | "resend" | "preview";
  to: string;
  subject: string;
  previewText: string;
  error?: string;
}

async function deliverRawEmail(params: {
  env: Env;
  from: string;
  to: string;
  subject: string;
  bodyText: string;
}): Promise<EmailSendResult> {
  const { env, from, to, subject, bodyText } = params;
  let lastError = "No email provider configured.";

  // 1. Native Cloudflare Email Routing binding (env.SEND_EMAIL)
  if (env.SEND_EMAIL) {
    try {
      const msg = createMimeMessage();
      msg.setSender({ name: "Breakline Alerts", addr: from });
      msg.setRecipient(to);
      msg.setSubject(subject);
      msg.addMessage({ contentType: "text/plain", data: bodyText });

      const { EmailMessage } = await import("cloudflare:email");
      const cfMsg = new EmailMessage(from, to, msg.asRaw());
      await env.SEND_EMAIL.send(cfMsg);
      return { delivered: true, mode: "cloudflare_email", to, subject, previewText: bodyText };
    } catch (err) {
      // If user's GitHub email isn't verified in Cloudflare Email Routing, fall back to verified account email so live demo always delivers
      if (env.ALERT_TO_EMAIL && env.ALERT_TO_EMAIL.toLowerCase() !== to.toLowerCase() && !env.RESEND_API_KEY) {
        try {
          const fbMsg = createMimeMessage();
          fbMsg.setSender({ name: "Breakline Alerts", addr: from });
          fbMsg.setRecipient(env.ALERT_TO_EMAIL);
          fbMsg.setSubject(subject);
          fbMsg.addMessage({ contentType: "text/plain", data: `[Intended GitHub recipient: ${to}]\n\n${bodyText}` });
          const { EmailMessage } = await import("cloudflare:email");
          await env.SEND_EMAIL.send(new EmailMessage(from, env.ALERT_TO_EMAIL, fbMsg.asRaw()));
          return { delivered: true, mode: "cloudflare_email", to: env.ALERT_TO_EMAIL, subject, previewText: bodyText };
        } catch {
          // keep original error
        }
      }
      lastError = `Cloudflare SEND_EMAIL: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  // 2. Resend fallback (can deliver to ANY email address once RESEND_API_KEY is set)
  if (env.RESEND_API_KEY) {
    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: env.ALERT_FROM_EMAIL || "Breakline <onboarding@resend.dev>",
          to: [to],
          subject,
          text: bodyText,
        }),
      });
      if (res.ok) {
        return { delivered: true, mode: "resend", to, subject, previewText: bodyText };
      }
      lastError = `Resend HTTP ${res.status}: ${await res.text()}`;
    } catch (err) {
      lastError = `Resend: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  return {
    delivered: false,
    mode: "preview",
    to,
    subject,
    previewText: `[Email Preview — ${lastError}]\n\n${bodyText}`,
    error: lastError,
  };
}

function formatFindingsBody(params: {
  repo: string;
  branch: string;
  scanMode: ScanReport["scanMode"];
  scannedAt: string;
  categoryTitle: string;
  items: Finding[];
}): string {
  const { repo, branch, scanMode, scannedAt, categoryTitle, items } = params;
  return [
    `Breakline ${categoryTitle} Report for ${repo} (${branch})`,
    `Scan Mode: ${scanMode === "incremental_manifest" ? "Incremental (Agent Memory)" : "Bootstrap Full Scan"}`,
    `Scanned At: ${scannedAt}`,
    `Total ${categoryTitle} Issues: ${items.length}`,
    "",
    ...items.map((f, i) =>
      [
        `${i + 1}. [${f.severity}] ${f.title}`,
        `   Why: ${f.reason}`,
        `   File: ${
          f.codeMatches[0]
            ? `${f.codeMatches[0].file}:${f.codeMatches[0].line}`
            : f.staleDocMatches[0]
              ? `${f.staleDocMatches[0].file}:${f.staleDocMatches[0].line}`
              : f.fixPlan.targetFile || "Manifest"
        }`,
        `   Official Source: ${f.officialUrl}`,
        f.modelReplacement
          ? `   Recommended Model: ${f.modelReplacement.dropInModel} (or cheaper: ${f.modelReplacement.cheaperModel})`
          : "",
        f.actions.prUrl
          ? `   Fix PR: ${f.actions.prUrl}`
          : `   Fix Action: ${f.fixPlan.safeForAutoPr ? "Safe Fix PR ready in Breakline" : `Draft PR / Review (${f.fixPlan.skipPrReason || "Needs review"})`}`,
        "",
      ]
        .filter(Boolean)
        .join("\n")
    ),
    "---",
    "Sent automatically by Breakline on Cloudflare Workers.",
  ].join("\n");
}

/**
 * Automatically sends ONE separate email per issue category that has findings:
 * 1. Security / CVEs (security_cve)
 * 2. Breaking API Changes (api_breaking)
 * 3. Deprecated AI Models (model_deprecation)
 */
export async function sendAutomaticCategoryEmails(params: {
  env: Env;
  report: ScanReport;
  toEmail?: string;
}): Promise<ScanReport["autoEmailLogs"]> {
  const { env, report, toEmail } = params;
  const target = toEmail?.trim() || env.ALERT_TO_EMAIL || "siddharthachauhan304@gmail.com";
  const from = env.ALERT_FROM_EMAIL || "alerts@tracelens.site";

  const categories: Array<{
    key: "security_cve" | "api_breaking" | "model_deprecation";
    label: string;
    subjectPrefix: string;
  }> = [
    { key: "security_cve", label: "Security & CVEs", subjectPrefix: "[Breakline Security]" },
    { key: "api_breaking", label: "API Breaking Changes", subjectPrefix: "[Breakline API Changes]" },
    { key: "model_deprecation", label: "AI Model Deprecations", subjectPrefix: "[Breakline AI Models]" },
  ];

  const logs: ScanReport["autoEmailLogs"] = [];

  for (const cat of categories) {
    const items = report.findings.filter((f) => f.category === cat.key);
    if (items.length === 0) continue;

    const subject = `${cat.subjectPrefix} ${items.length} ${cat.label} issue${items.length > 1 ? "s" : ""} in ${report.repo}`;
    const bodyText = formatFindingsBody({
      repo: report.repo,
      branch: report.branch,
      scanMode: report.scanMode,
      scannedAt: report.scannedAt,
      categoryTitle: cat.label,
      items,
    });

    const res = await deliverRawEmail({ env, from, to: target, subject, bodyText });
    logs.push({
      category: cat.key,
      label: cat.label,
      count: items.length,
      to: target,
      delivered: res.delivered,
      mode: res.mode,
      subject,
      error: res.error,
    });
  }

  return logs;
}

export async function sendBreaklineEmailAlert(params: {
  env: Env;
  report: ScanReport;
  finding?: Finding;
  toEmail?: string;
}): Promise<EmailSendResult> {
  const { env, report, finding, toEmail } = params;
  const target = toEmail?.trim() || env.ALERT_TO_EMAIL || "siddharthachauhan304@gmail.com";
  const from = env.ALERT_FROM_EMAIL || "alerts@tracelens.site";

  const items = finding ? [finding] : report.findings.filter((f) => f.severity === "P0" || f.severity === "P1");
  const subject = finding
    ? `[Breakline ${finding.severity}] ${finding.title} (${report.repo})`
    : `[Breakline Alert] ${report.summary.p0Count} P0 & ${report.summary.p1Count} P1 issues in ${report.repo}`;

  const bodyText = formatFindingsBody({
    repo: report.repo,
    branch: report.branch,
    scanMode: report.scanMode,
    scannedAt: report.scannedAt,
    categoryTitle: finding ? finding.category : "Priority",
    items,
  });

  return deliverRawEmail({ env, from, to: target, subject, bodyText });
}
