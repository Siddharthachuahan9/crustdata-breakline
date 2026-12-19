import type { RepoFile } from "./types";

const GH_API = "https://api.github.com";

export interface GitHubRepoSummary {
  full_name: string;
  name: string;
  owner: string;
  private: boolean;
  default_branch: string;
  language: string | null;
  pushed_at: string;
  stargazers_count: number;
  description: string | null;
}

function ghHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "Breakline-Worker/1.0",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

function decodeBase64Utf8(b64: string): string {
  const clean = b64.replace(/\s/g, "");
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function encodeBase64Utf8(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

export async function verifyGitHubToken(token: string): Promise<{
  login: string;
  avatar_url: string;
  name: string | null;
  email: string | null;
}> {
  const res = await fetch(`${GH_API}/user`, { headers: ghHeaders(token) });
  if (!res.ok) {
    throw new Error(`Invalid GitHub PAT (${res.status})`);
  }
  const data = (await res.json()) as { login: string; avatar_url: string; name: string | null; email: string | null };
  let email = data.email || null;

  // If GitHub profile email is private, fetch primary verified email via /user/emails
  if (!email) {
    try {
      const emRes = await fetch(`${GH_API}/user/emails`, { headers: ghHeaders(token) });
      if (emRes.ok) {
        const emails = (await emRes.json()) as Array<{ email: string; primary: boolean; verified: boolean }>;
        email =
          emails.find((e) => e.primary && e.verified)?.email ||
          emails.find((e) => e.verified && !e.email.endsWith("users.noreply.github.com"))?.email ||
          emails[0]?.email ||
          null;
      }
    } catch {
      // fallback to null if token lacks user:email scope
    }
  }

  return { login: data.login, avatar_url: data.avatar_url, name: data.name, email };
}

export async function listUserRepos(token: string): Promise<GitHubRepoSummary[]> {
  const res = await fetch(`${GH_API}/user/repos?sort=pushed&per_page=30&affiliation=owner,collaborator`, {
    headers: ghHeaders(token),
  });
  if (!res.ok) {
    throw new Error(`Failed to list GitHub repos (${res.status})`);
  }
  const raw = (await res.json()) as Array<{
    full_name: string;
    name: string;
    owner: { login: string };
    private: boolean;
    default_branch: string;
    language: string | null;
    pushed_at: string;
    stargazers_count: number;
    description: string | null;
  }>;
  return raw.map((r) => ({
    full_name: r.full_name,
    name: r.name,
    owner: r.owner.login,
    private: r.private,
    default_branch: r.default_branch,
    language: r.language,
    pushed_at: r.pushed_at,
    stargazers_count: r.stargazers_count,
    description: r.description,
  }));
}

export async function getRepoMeta(repo: string, token?: string): Promise<{ default_branch: string; headSha: string }> {
  const metaRes = await fetch(`${GH_API}/repos/${repo}`, { headers: ghHeaders(token) });
  if (!metaRes.ok) {
    throw new Error(`Cannot access repo "${repo}" (${metaRes.status}). Check repo name or PAT permissions.`);
  }
  const meta = (await metaRes.json()) as { default_branch: string };
  const branch = meta.default_branch || "main";
  const refRes = await fetch(`${GH_API}/repos/${repo}/git/ref/heads/${branch}`, { headers: ghHeaders(token) });
  if (!refRes.ok) {
    throw new Error(`Cannot read branch "${branch}" for ${repo} (${refRes.status})`);
  }
  const ref = (await refRes.json()) as { object: { sha: string } };
  return { default_branch: branch, headSha: ref.object.sha };
}

export async function getSingleFile(
  repo: string,
  path: string,
  branch: string,
  token?: string
): Promise<{ content: string; sha: string } | null> {
  const res = await fetch(`${GH_API}/repos/${repo}/contents/${encodeURIComponent(path).replace(/%2F/g, "/")}?ref=${branch}`, {
    headers: ghHeaders(token),
  });
  if (res.status === 404) return null;
  if (!res.ok) return null;
  const data = (await res.json()) as { content?: string; sha?: string; type?: string };
  if (data.type !== "file" || !data.content || !data.sha) return null;
  return { content: decodeBase64Utf8(data.content), sha: data.sha };
}

export async function getChangedFilesSince(
  repo: string,
  baseSha: string,
  headSha: string,
  token?: string
): Promise<string[]> {
  if (!baseSha || baseSha === headSha) return [];
  const res = await fetch(`${GH_API}/repos/${repo}/compare/${baseSha}...${headSha}`, {
    headers: ghHeaders(token),
  });
  if (!res.ok) return [];
  const data = (await res.json()) as { files?: Array<{ filename: string; status: string }> };
  return (data.files || []).filter((f) => f.status !== "removed").map((f) => f.filename);
}

const MANIFEST_NAMES = new Set(["package.json", "requirements.txt", "pyproject.toml", "Cargo.toml", "go.mod"]);
const CODE_EXTS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".py", ".go", ".rs"];
const SKIP_DIRS = ["node_modules/", "dist/", "build/", ".next/", "vendor/", "target/", ".git/", "__pycache__/", "coverage/"];

function classifyPath(path: string): "manifest" | "code" | "doc" | null {
  if (SKIP_DIRS.some((d) => path.includes(d))) return null;
  const base = path.split("/").pop() || "";
  if (MANIFEST_NAMES.has(base)) return "manifest";
  if (base.toLowerCase() === "breakline.md" || base.toLowerCase() === "breakline_spec.md") return null;
  if (path.endsWith(".md") && (base.toLowerCase() === "readme.md" || path.startsWith("docs/"))) return "doc";
  if (CODE_EXTS.some((ext) => path.endsWith(ext)) && !path.includes(".test.") && !path.includes(".spec.") && !path.endsWith(".min.js")) {
    return "code";
  }
  return null;
}

export async function fetchRepoFiles(
  repo: string,
  branch: string,
  token?: string,
  onlyPaths?: string[]
): Promise<RepoFile[]> {
  let selected: Array<{ path: string; kind: "manifest" | "code" | "doc" }> = [];

  if (onlyPaths && onlyPaths.length > 0) {
    const seen = new Set<string>();
    for (const p of onlyPaths) {
      if (seen.has(p)) continue;
      seen.add(p);
      const kind = classifyPath(p) || "code";
      selected.push({ path: p, kind });
    }
    selected = selected.slice(0, 22);
  } else {
    const treeRes = await fetch(`${GH_API}/repos/${repo}/git/trees/${branch}?recursive=1`, {
      headers: ghHeaders(token),
    });
    if (!treeRes.ok) {
      throw new Error(`Failed to fetch repo tree for ${repo} (${treeRes.status})`);
    }
    const tree = (await treeRes.json()) as { tree: Array<{ path: string; type: string; size?: number }> };
    const manifests: Array<{ path: string; kind: "manifest" }> = [];
    const docs: Array<{ path: string; kind: "doc" }> = [];
    const code: Array<{ path: string; kind: "code" }> = [];

    for (const item of tree.tree) {
      if (item.type !== "blob" || (item.size && item.size > 180_000)) continue;
      const kind = classifyPath(item.path);
      if (kind === "manifest") manifests.push({ path: item.path, kind });
      else if (kind === "doc") docs.push({ path: item.path, kind });
      else if (kind === "code") code.push({ path: item.path, kind });
    }

    // Prioritize src/, api/, app/, lib/ files first
    code.sort((a, b) => {
      const score = (p: string) => (p.startsWith("src/") ? 0 : p.startsWith("app/") || p.startsWith("api/") || p.startsWith("lib/") ? 1 : 2);
      return score(a.path) - score(b.path);
    });

    selected = [...manifests.slice(0, 5), ...docs.slice(0, 4), ...code.slice(0, 18)];
  }

  const fetched = await Promise.all(
    selected.map(async (item) => {
      const file = await getSingleFile(repo, item.path, branch, token);
      if (!file) return null;
      return { path: item.path, sha: file.sha, content: file.content, kind: item.kind } satisfies RepoFile;
    })
  );

  return fetched.filter((f): f is RepoFile => f !== null);
}

export async function createFixPullRequest(params: {
  repo: string;
  baseBranch: string;
  token: string;
  branchName: string;
  commitMessage: string;
  prTitle: string;
  prBody: string;
  draft?: boolean;
  files: Array<{ path: string; content: string }>;
}): Promise<{ prUrl: string; prNumber: number }> {
  const { repo, baseBranch, token, branchName, commitMessage, prTitle, prBody, draft, files } = params;

  // 1. Get base branch SHA
  const refRes = await fetch(`${GH_API}/repos/${repo}/git/ref/heads/${baseBranch}`, { headers: ghHeaders(token) });
  if (!refRes.ok) throw new Error(`Failed to read base branch ${baseBranch} (${refRes.status})`);
  const refData = (await refRes.json()) as { object: { sha: string } };
  const baseSha = refData.object.sha;

  // 2. Create new branch (append short timestamp suffix if exists)
  let activeBranch = branchName;
  let createBranchRes = await fetch(`${GH_API}/repos/${repo}/git/refs`, {
    method: "POST",
    headers: { ...ghHeaders(token), "Content-Type": "application/json" },
    body: JSON.stringify({ ref: `refs/heads/${activeBranch}`, sha: baseSha }),
  });
  if (createBranchRes.status === 422) {
    activeBranch = `${branchName}-${Date.now().toString().slice(-4)}`;
    createBranchRes = await fetch(`${GH_API}/repos/${repo}/git/refs`, {
      method: "POST",
      headers: { ...ghHeaders(token), "Content-Type": "application/json" },
      body: JSON.stringify({ ref: `refs/heads/${activeBranch}`, sha: baseSha }),
    });
  }
  if (!createBranchRes.ok) {
    const errText = await createBranchRes.text();
    if (createBranchRes.status === 404 || createBranchRes.status === 403) {
      throw new Error(
        `GitHub denied branch creation on ${repo} (${createBranchRes.status}). Make sure your PAT has 'repo' write access to this repository.`
      );
    }
    throw new Error(`Failed to create branch (${createBranchRes.status}): ${errText}`);
  }

  // 3. Commit each file onto activeBranch (read existing blob SHA from baseBranch to avoid new-branch propagation 404s)
  for (const file of files) {
    const cleanPath = file.path.replace(/^\/+/, "");
    const existing =
      (await getSingleFile(repo, cleanPath, activeBranch, token)) ||
      (await getSingleFile(repo, cleanPath, baseBranch, token));
    const putRes = await fetch(`${GH_API}/repos/${repo}/contents/${encodeURIComponent(cleanPath).replace(/%2F/g, "/")}`, {
      method: "PUT",
      headers: { ...ghHeaders(token), "Content-Type": "application/json" },
      body: JSON.stringify({
        message: commitMessage,
        content: encodeBase64Utf8(file.content),
        branch: activeBranch,
        ...(existing ? { sha: existing.sha } : {}),
      }),
    });
    if (!putRes.ok) {
      const errText = await putRes.text();
      throw new Error(`Failed to commit ${cleanPath} (${putRes.status}): ${errText}`);
    }
  }

  // 4. Open Pull Request
  const prRes = await fetch(`${GH_API}/repos/${repo}/pulls`, {
    method: "POST",
    headers: { ...ghHeaders(token), "Content-Type": "application/json" },
    body: JSON.stringify({
      title: prTitle,
      head: activeBranch,
      base: baseBranch,
      body: prBody,
      draft: Boolean(draft),
    }),
  });
  if (!prRes.ok) {
    const errText = await prRes.text();
    throw new Error(`Failed to open PR (${prRes.status}): ${errText}`);
  }
  const pr = (await prRes.json()) as { html_url: string; number: number };
  return { prUrl: pr.html_url, prNumber: pr.number };
}
