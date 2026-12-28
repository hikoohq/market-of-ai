import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { isSubscriptionTimestamp, type HarnessEnvironmentSpec, type QuotaMetadata } from "@hikoo-core/ai-law-contracts";
import { asRecord } from "./app-server.js";
import { codexHistoryHome } from "./history.js";

const maxAuthBytes = 256 * 1024;
type FileVersion = { mtimeMs: number; ctimeMs: number; ino: number; size: number };
type Subscription = Pick<QuotaMetadata, "planLabel" | "subscriptionExpiresAt">;
type AuthFingerprint = FileVersion & { realPath: string; fingerprint: string; switchedAtMs: number; subscription?: Subscription };
const cached = new Map<string, AuthFingerprint>();
const plans = new Map(["Free", "Go", "Plus", "Pro", "Pro Lite", "Team", "Business", "Enterprise", "Edu"]
  .map(label => [label.toLowerCase(), label]));

// Display hints only. Never use these claims for authentication or return the decoded payload.
function subscriptionClaims(token: unknown): Subscription | undefined {
  if (typeof token !== "string" || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return;
  try {
    const payload = asRecord(JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")));
    const claims = asRecord(payload?.["https://api.openai.com/auth"]);
    const plan = claims?.chatgpt_plan_type, expires = claims?.chatgpt_subscription_active_until;
    const planLabel = typeof plan === "string" && plans.get(plan.trim().toLowerCase().replace(/[-_ ]+/g, " "));
    return { ...(planLabel && { planLabel }),
      ...(isSubscriptionTimestamp(expires) && { subscriptionExpiresAt: new Date(expires).toISOString() }) };
  } catch { return; }
}

function sameVersion(a: FileVersion, b: FileVersion): boolean {
  return a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.ino === b.ino && a.size === b.size;
}

export async function codexAuthFingerprint(home: string): Promise<AuthFingerprint | null> {
  if (!isAbsolute(home)) return null;
  const authPath = join(home, "auth.json");
  try {
    const realPath = await realpath(authPath);
    const info = await stat(realPath);
    if (!info.isFile() || info.size > maxAuthBytes) return null;
    const previous = cached.get(authPath);
    if (previous?.realPath === realPath && sameVersion(previous, info)) return previous;
    const file = await open(realPath, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const before = await file.stat();
      if (!before.isFile() || !sameVersion(info, before)) return null;
      const bytes = Buffer.alloc(before.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== before.size || !sameVersion(before, await file.stat()) || await realpath(authPath) !== realPath ||
          !sameVersion(before, await stat(realPath))) return null;
      const auth = asRecord(JSON.parse(bytes.subarray(0, offset).toString("utf8")));
      const tokens = asRecord(auth?.tokens);
      const id = [tokens?.account_id, tokens?.accountId, auth?.account_id]
        .find(value => typeof value === "string" && value.trim()) as string | undefined;
      if (!id) return null;
      const fingerprint = createHash("sha256").update("hikoo:codex-account:v1:" + id.trim()).digest("hex").slice(0, 16);
      const observation = { realPath, fingerprint, mtimeMs: before.mtimeMs, ctimeMs: before.ctimeMs, ino: before.ino, size: before.size,
        subscription: subscriptionClaims(tokens?.id_token),
        // On first sight, earlier rollouts have no known account provenance.
        switchedAtMs: previous?.fingerprint === fingerprint ? previous.switchedAtMs
          : previous ? Date.now() : Math.floor(before.mtimeMs) };
      cached.set(authPath, observation);
      return observation;
    } finally { await file.close(); }
  } catch { return null; }
}

export async function readCodexAccountFingerprint({ environment, expectedSubscriptionExpiresAt }: {
  environment?: HarnessEnvironmentSpec; expectedSubscriptionExpiresAt?: string;
} = {}): Promise<string | null> {
  const home = environment ? codexHistoryHome(environment) : process.env.CODEX_HOME || codexHistoryHome();
  const auth = await codexAuthFingerprint(home);
  if (expectedSubscriptionExpiresAt !== undefined && auth?.subscription?.subscriptionExpiresAt !== expectedSubscriptionExpiresAt) return null;
  return auth?.fingerprint ?? null;
}
