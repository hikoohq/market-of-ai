export type McpUpstreamOrigin = "npm" | "pypi" | "github" | "mcp-registry" | "remote";

export interface UpstreamAttribution {
  kind: "skill" | "mcp";
  /** Display author or organization name (e.g. "Vercel Labs", "Microsoft"). */
  author: string;
  /** Ecosystem origin label, invariant across locales ("GitHub", "npm", "PyPI", "MCP Registry", "Remote"). */
  originLabel: string;
  /** Style 1 primary attribution: "{author} · {originLabel}". */
  primaryLabel: string;
  /** Safe https:// direct link to the upstream repository, package page, or remote service. */
  repoUrl?: string;
  /** Compact link text (e.g. "vercel-labs/agent-browser", "microsoft/playwright-mcp"). */
  repoLabel?: string;
  /** Safe https:// link to the exact pinned commit/subtree (Skill only). */
  pinnedUrl?: string;
  /** Technical anchor coordinate for detail view ("owner/repo @ sha7" or MCP reference). */
  anchorText: string;
  /** MCP upstream origin when kind === "mcp". */
  mcpOrigin?: McpUpstreamOrigin;
  /** Skill pinned relative path when non-empty. */
  skillPath?: string;
}

export const UPSTREAM_RECIPE_NOTE_ZH = "上游开源 · 已验证 Hikoo 接入配方";
export const UPSTREAM_RECIPE_NOTE_EN = "Upstream open source · Verified Hikoo recipe";

export function upstreamRecipeNote(en: boolean): string {
  return en ? UPSTREAM_RECIPE_NOTE_EN : UPSTREAM_RECIPE_NOTE_ZH;
}

const SKILL_REPO_RE = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9_.-]{1,100}$/i;
const FULL_SHA_RE = /^[a-f0-9]{40}$/i;
const SHA256_RE = /^[a-f0-9]{64}$/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const MCP_ORIGIN_LABELS: Record<McpUpstreamOrigin, string> = {
  npm: "npm",
  pypi: "PyPI",
  github: "GitHub",
  "mcp-registry": "MCP Registry",
  remote: "Remote",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanText(value: unknown): string {
  if (typeof value !== "string" || CONTROL_CHAR_RE.test(value)) return "";
  return value.trim();
}

function isMcpOrigin(value: unknown): value is McpUpstreamOrigin {
  return typeof value === "string" && Object.hasOwn(MCP_ORIGIN_LABELS, value);
}

function safeHttpsUrl(raw: unknown): string | undefined {
  const text = cleanText(raw);
  if (!text) return undefined;
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== "https:" || !parsed.hostname) return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

function parseGitHubRepoUrl(url: string | undefined): { owner: string; slug: string } | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.hostname.toLowerCase() !== "github.com") return undefined;
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (parts.length < 2) return undefined;
    const owner = parts[0];
    const repo = parts[1].replace(/\.git$/i, "");
    if (!owner || !repo || repo === "." || repo === "..") return undefined;
    return { owner, slug: `${owner}/${repo}` };
  } catch {
    return undefined;
  }
}

function formatPrimaryLabel(author: string, originLabel: string): string {
  if (!author || author.toLowerCase() === originLabel.toLowerCase()) return originLabel;
  return `${author} · ${originLabel}`;
}

function encodeSubtreePath(path: string): string {
  return path.split("/").filter(Boolean).map(encodeURIComponent).join("/");
}

function npmPackageName(reference: string): string {
  const trimmed = reference.trim();
  if (!trimmed) return "";
  const atIndex = trimmed.startsWith("@") ? trimmed.indexOf("@", 1) : trimmed.indexOf("@");
  return atIndex > 0 ? trimmed.slice(0, atIndex) : trimmed;
}

function npmPackageScope(reference: string): string {
  const pkg = npmPackageName(reference);
  if (!pkg.startsWith("@")) return "";
  const slash = pkg.indexOf("/");
  return slash > 1 ? pkg.slice(0, slash) : "";
}

function pypiPackageName(reference: string): string {
  const trimmed = reference.trim();
  const sep = trimmed.search(/==|@/);
  return (sep > 0 ? trimmed.slice(0, sep) : trimmed).trim();
}

function githubRefRepo(reference: string): { owner: string; slug: string } | undefined {
  const base = reference.trim().split("@")[0];
  if (!SKILL_REPO_RE.test(base)) return undefined;
  const [owner, repo] = base.split("/");
  if (!owner || !repo || repo === "." || repo === "..") return undefined;
  return { owner, slug: `${owner}/${repo}` };
}

/**
 * Resolves Style 1 upstream attribution strictly for sealed Skill or MCP upstream
 * metadata. Legacy provider_preset `{ repo, commit_sha, maintainer }` objects are
 * intentionally ignored and return null.
 */
export function resolveUpstreamAttribution(upstream: unknown): UpstreamAttribution | null {
  if (!isRecord(upstream)) return null;

  // 1. MCP upstream (requires valid origin enum + non-empty reference)
  if (isMcpOrigin(upstream.origin)) {
    const reference = cleanText(upstream.reference);
    if (!reference) return null;
    const origin = upstream.origin;
    const originLabel = MCP_ORIGIN_LABELS[origin];
    const safeRepo = safeHttpsUrl(upstream.repository);
    const ghFromRepo = parseGitHubRepoUrl(safeRepo);
    const ghFromRef = origin === "github" ? githubRefRepo(reference) : undefined;

    const author =
      cleanText(upstream.author) ||
      cleanText(upstream.package_author) ||
      ghFromRepo?.owner ||
      ghFromRef?.owner ||
      cleanText(upstream.package_scope) ||
      (origin === "npm" ? npmPackageScope(reference) : "") ||
      originLabel;

    let repoUrl: string | undefined = safeRepo;
    let repoLabel: string | undefined = ghFromRepo?.slug;
    if (safeRepo && !repoLabel) {
      try {
        repoLabel = new URL(safeRepo).hostname;
      } catch {
        repoLabel = undefined;
      }
    }

    if (!repoUrl) {
      if (origin === "npm") {
        const pkg = npmPackageName(reference);
        if (pkg) {
          repoUrl = `https://www.npmjs.com/package/${pkg.split("/").map(encodeURIComponent).join("/")}`;
          repoLabel = pkg;
        }
      } else if (origin === "pypi") {
        const pkg = pypiPackageName(reference);
        if (pkg) {
          repoUrl = `https://pypi.org/project/${encodeURIComponent(pkg)}/`;
          repoLabel = pkg;
        }
      } else if (origin === "github" && ghFromRef) {
        repoUrl = `https://github.com/${ghFromRef.slug}`;
        repoLabel = ghFromRef.slug;
      } else if (origin === "remote") {
        const remoteHref = safeHttpsUrl(reference);
        if (remoteHref) {
          repoUrl = remoteHref;
          repoLabel = new URL(remoteHref).hostname;
        }
      }
    }

    return {
      kind: "mcp",
      author,
      originLabel,
      primaryLabel: formatPrimaryLabel(author, originLabel),
      repoUrl,
      repoLabel,
      anchorText: reference,
      mcpOrigin: origin,
    };
  }

  // 2. Skill upstream (requires repository + 40-char commit + 64-char subtree_sha256 + string path)
  if ("origin" in upstream) return null;
  const repository = cleanText(upstream.repository);
  const commit = cleanText(upstream.commit);
  const subtreeSha = cleanText(upstream.subtree_sha256);
  const rawPath = typeof upstream.path === "string" && !CONTROL_CHAR_RE.test(upstream.path) ? upstream.path.trim() : null;
  if (!repository || !SKILL_REPO_RE.test(repository) || !FULL_SHA_RE.test(commit) || !SHA256_RE.test(subtreeSha) || rawPath === null) {
    return null;
  }
  const [owner, repo] = repository.split("/");
  if (!owner || !repo || repo === "." || repo === "..") return null;

  const author = cleanText(upstream.author) || owner;
  const originLabel = "GitHub";
  const encodedPath = encodeSubtreePath(rawPath);
  const repoUrl = `https://github.com/${repository}`;
  const pinnedUrl = encodedPath
    ? `${repoUrl}/tree/${commit}/${encodedPath}`
    : `${repoUrl}/tree/${commit}`;

  return {
    kind: "skill",
    author,
    originLabel,
    primaryLabel: formatPrimaryLabel(author, originLabel),
    repoUrl,
    repoLabel: repository,
    pinnedUrl,
    anchorText: `${repository} @ ${commit.slice(0, 7)}`,
    skillPath: rawPath || undefined,
  };
}

/** Search tokens contributed by Style 1 upstream metadata for local catalog filtering. */
export function upstreamSearchTokens(upstream: unknown): string[] {
  const attr = resolveUpstreamAttribution(upstream);
  if (!attr) return [];
  return [attr.author, attr.originLabel, attr.repoLabel ?? "", attr.anchorText, attr.repoUrl ?? ""].filter(Boolean);
}
