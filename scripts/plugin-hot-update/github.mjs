import { execFileSync } from "node:child_process";
import { check, checkedUrl, isLoopback, LIVE_REF, REPO, SHA40 } from "./contract.mjs";

const liveBranch = LIVE_REF.slice("refs/heads/".length);
const liveRefPath = "/git/ref/heads/" + liveBranch;

export function runGh(args, input) {
  try {
    return execFileSync("gh", args, { encoding: "utf8", stdio: [input ? "pipe" : "ignore", "pipe", "pipe"], input }).trim();
  } catch (error) {
    throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${String(error.stderr || error.message).trim()}`);
  }
}

export function githubApi(apiBase) {
  const base = checkedUrl(apiBase ?? "https://api.github.com", "GitHub API", apiBase !== undefined);
  check(!apiBase || isLoopback(base), "--api-base is restricted to a loopback GitHub API");
  check(!base.search, "GitHub API base must not contain a query");
  const token = apiBase ? "" : process.env.GH_TOKEN || process.env.GITHUB_TOKEN || runGh(["auth", "token", "--hostname", "github.com"]);
  const endpoint = base.href.replace(/\/$/, "") + "/repos/" + REPO;

  return async (path, { method = "GET", body, missing = false } = {}) => {
    if (!apiBase && method !== "GET") {
      return JSON.parse(runGh(["api", "--hostname", "github.com", "--method", method,
        "repos/" + REPO + path, "--input", "-"], JSON.stringify(body)));
    }
    const response = await fetch(endpoint + path, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        ...(token ? { Authorization: "Bearer " + token } : {}),
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (missing && response.status === 404) return null;
    check(response.ok, `GitHub ${method} ${path} failed: HTTP ${response.status}`);
    return response.json();
  };
}

export async function liveSnapshot(api, create = false) {
  let ref = await api(liveRefPath, { missing: true });
  if (!ref && create) {
    const repo = await api("");
    const defaultBranch = repo.default_branch.split("/").map(encodeURIComponent).join("/");
    const base = await api("/git/ref/heads/" + defaultBranch);
    ref = await api("/git/refs", { method: "POST", body: { ref: LIVE_REF, sha: base.object.sha } });
  }
  if (!ref) return undefined;
  const head = ref.object.sha;
  check(SHA40.test(head), `Invalid GitHub ref: ${LIVE_REF}`);
  return head;
}

export async function readLiveFile(api, head, path) {
  if (!head) return undefined;
  const file = await api(`/contents/${path}?ref=${head}`, { missing: true });
  if (!file) return undefined;
  check(file.type === "file" && SHA40.test(file.sha) && file.encoding === "base64", `Invalid GitHub contents: ${path}`);
  return { sha: file.sha, bytes: Buffer.from(file.content, "base64") };
}

export async function writeLiveFile(api, path, bytes, previous, message) {
  // GitHub checks this file's observed blob SHA before creating the next branch commit.
  const result = await api("/contents/" + path, {
    method: "PUT",
    body: {
      message, branch: liveBranch, content: bytes.toString("base64"),
      ...(previous ? { sha: previous.sha } : {}),
    },
  });
  check(SHA40.test(result.commit?.sha), `Missing GitHub commit SHA: ${path}`);
  return result.commit.sha;
}
