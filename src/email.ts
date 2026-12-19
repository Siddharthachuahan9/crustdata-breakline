import { createMimeMessage } from "mimetext";
import type { Env, Finding, ScanReport } from "./types";

export async function sendBreaklineEmailAlert(params: {
  env: Env;
  report: ScanReport;
  finding?: Finding;
  toEmail?: string;
}): Promise<{ delivered: boolean; mode: "cloudflare_email" | "resend" | "preview"; to: string; subject: string; previewText: string }> {
  const { env, report, finding, toEmail } = params;
  const target = toEmail || env.ALERT_TO_EMAIL || "siddharthachauhan304@gmail.com";
  const from = env.ALERT_FROM_EMAIL || "alerts@breakline.dev";

  const items = finding ? [finding] : report.findings.filter((f) => f.severity === "P0" || f.severity === "P1");
  const subject = finding
    ? `[Breakline ${finding.severity}] ${finding.title} (${report.repo})`
    : `[Breakline Alert] ${report.summary.p0Count} P0 & ${report.summary.p1Count} P1 issues in ${report.repo}`;

  const bodyLines = [
    `Breakline Scan Alert for ${report.repo} (${report.branch})`,
    `Scan Mode: ${report.scanMode === "incremental_manifest" ? "Incremental (BREAKLINE.md)" : "Bootstrap Full Scan"}`,
    `Scanned At: ${report.scannedAt}`,
    "",
    ...items.map((f, i) =>
      [
        `${i + 1}. [${f.severity}] ${f.title}`,
        `   Why: ${f.reason}`,
        `   File: ${f.codeMatches[0] ? `${f.codeMatches[0].file}:${f.codeMatches[0].line}` : f.staleDocMatches[0] ? `${f.staleDocMatches[0].file}:${f.staleDocMatches[0].line}` : "Manifest"}`,
        `   Official Source: ${f.officialUrl}`,
        f.actions.prUrl ? `   Fix PR: ${f.actions.prUrl}` : `   Auto-PR: ${f.fixPlan.safeForAutoPr ? "Ready (1-click in Dashboard)" : `Skipped (${f.fixPlan.skipPrReason || "Needs human review"})`}`,
        "",
      ].join("\n")
    ),
    "---",
    "Sent automatically by Breakline on Cloudflare Workers.",
  ];
  const previewText = bodyLines.join("\n");

  let lastError = "No SEND_EMAIL binding or RESEND_API_KEY configured yet.";

  // 1. Native Cloudflare Email Routing binding (env.SEND_EMAIL)
  if (env.SEND_EMAIL) {
    try {
      const msg = createMimeMessage();
      msg.setSender({ name: "Breakline Alerts", addr: from });
      msg.setRecipient(target);
      msg.setSubject(subject);
      msg.addMessage({ contentType: "text/plain", data: previewText });

      // Dynamic import of cloudflare:email EmailMessage
      const { EmailMessage } = await import("cloudflare:email");
      const cfMsg = new EmailMessage(from, target, msg.asRaw());
      await env.SEND_EMAIL.send(cfMsg);
      return { delivered: true, mode: "cloudflare_email", to: target, subject, previewText };
    } catch (err) {
      lastError = `Cloudflare SEND_EMAIL error: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  // 2. Optional Resend fallback if RESEND_API_KEY is configured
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
          to: [target],
          subject,
          text: previewText,
        }),
      });
      if (res.ok) {
        return { delivered: true, mode: "resend", to: target, subject, previewText };
      }
      lastError = `Resend HTTP ${res.status}: ${await res.text()}`;
    } catch (err) {
      lastError = `Resend error: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  // 3. Clean preview mode so UI always succeeds cleanly even before email DNS is bound
  return { delivered: false, mode: "preview", to: target, subject, previewText: `[Email Preview — ${lastError}]\n\n${previewText}` };
}
