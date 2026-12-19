import type { DetectedApiUsage, Env } from "./types";

export interface CrawledSource {
  vendor: string;
  officialUrl: string;
  sourceMethod: "crustdata_web" | "github_releases" | "direct_fetch" | "kv_cache" | "builtin_fallback";
  content: string;
}

const GITHUB_RELEASE_REPOS: Record<string, string> = {
  Stripe: "stripe/stripe-node",
  OpenAI: "openai/openai-node",
  Anthropic: "anthropics/anthropic-sdk-typescript",
  "Google Gemini": "googleapis/js-genai",
  Twilio: "twilio/twilio-node",
};

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 5500);
}

async function tryCrustdataWebSearch(vendor: string, env: Env): Promise<{ url: string; text: string } | null> {
  if (!env.CRUSTDATA_API_KEY) return null;
  try {
    const res = await fetch("https://api.crustdata.com/screener/web-search", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.CRUSTDATA_API_KEY}`,
        "x-api-version": "2025-11-01",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query: `${vendor} official API changelog breaking changes deprecations 2025 2026`,
        fetch_content: true,
        limit: 2,
      }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      results?: Array<{ url?: string; title?: string; snippet?: string; content?: string }>;
    };
    const first = data.results?.[0];
    if (!first) return null;
    const text = (data.results || [])
      .map((r) => `${r.title || ""}\n${r.content || r.snippet || ""}`)
      .join("\n---\n")
      .slice(0, 5500);
    if (!text.trim()) return null;
    return { url: first.url || "", text };
  } catch {
    return null;
  }
}

async function tryGitHubReleases(vendor: string, token?: string): Promise<{ url: string; text: string } | null> {
  const repo = GITHUB_RELEASE_REPOS[vendor];
  if (!repo) return null;
  try {
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "Breakline-Worker/1.0",
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=5`, { headers });
    if (!res.ok) return null;
    const releases = (await res.json()) as Array<{ tag_name: string; name: string; body: string; html_url: string; published_at: string }>;
    if (!releases.length) return null;
    const text = releases
      .map((r) => `Release ${r.tag_name} (${r.published_at?.slice(0, 10) || ""}): ${r.name || ""}\n${(r.body || "").slice(0, 900)}`)
      .join("\n---\n")
      .slice(0, 5500);
    return { url: releases[0].html_url || `https://github.com/${repo}/releases`, text };
  } catch {
    return null;
  }
}

async function tryDirectFetch(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; BreaklineBot/1.0)" },
      redirect: "follow",
    });
    if (!res.ok) return null;
    const html = await res.text();
    const cleaned = stripHtml(html);
    return cleaned.length > 120 ? cleaned : null;
  } catch {
    return null;
  }
}

export async function crawlOfficialChangelogs(
  apis: DetectedApiUsage[],
  env: Env,
  ghToken?: string
): Promise<CrawledSource[]> {
  const uniqueVendors = apis.slice(0, 15);

  return Promise.all(
    uniqueVendors.map(async (api): Promise<CrawledSource> => {
      const cacheKey = `crawl:${api.vendor.toLowerCase().replace(/\s+/g, "-")}`;
      try {
        const cached = await env.BREAKLINE_KV.get(cacheKey, "json");
        if (cached && typeof cached === "object" && "content" in cached) {
          const c = cached as { officialUrl: string; content: string };
          return {
            vendor: api.vendor,
            officialUrl: c.officialUrl || api.officialUrl,
            sourceMethod: "kv_cache",
            content: c.content,
          };
        }
      } catch {
        // ignore KV read miss
      }

      // 1. Try Crustdata Web Search API first
      const crust = await tryCrustdataWebSearch(api.vendor, env);
      if (crust) {
        const record = { officialUrl: crust.url || api.officialUrl, content: crust.text };
        await env.BREAKLINE_KV.put(cacheKey, JSON.stringify(record), { expirationTtl: 3600 }).catch(() => {});
        return { vendor: api.vendor, officialUrl: record.officialUrl, sourceMethod: "crustdata_web", content: crust.text };
      }

      // 2. Try GitHub Releases for official SDKs
      const ghRel = await tryGitHubReleases(api.vendor, ghToken);
      if (ghRel) {
        const record = { officialUrl: ghRel.url || api.officialUrl, content: ghRel.text };
        await env.BREAKLINE_KV.put(cacheKey, JSON.stringify(record), { expirationTtl: 3600 }).catch(() => {});
        return { vendor: api.vendor, officialUrl: record.officialUrl, sourceMethod: "github_releases", content: ghRel.text };
      }

      // 3. Fallback to direct official changelog URL fetch
      const direct = await tryDirectFetch(api.officialUrl);
      if (direct) {
        const record = { officialUrl: api.officialUrl, content: direct };
        await env.BREAKLINE_KV.put(cacheKey, JSON.stringify(record), { expirationTtl: 3600 }).catch(() => {});
        return { vendor: api.vendor, officialUrl: api.officialUrl, sourceMethod: "direct_fetch", content: direct };
      }

      return {
        vendor: api.vendor,
        officialUrl: api.officialUrl,
        sourceMethod: "builtin_fallback",
        content: `Official changelog reference for ${api.vendor}: ${api.officialUrl}`,
      };
    })
  );
}
