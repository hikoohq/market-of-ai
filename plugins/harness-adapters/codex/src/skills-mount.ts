import { lstat, mkdir, readFile, readlink, realpath, rmdir, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { conflict, failedPrecondition, invalidArgument, type HarnessSkillMaterial } from "@hikoo-core/ai-law-contracts";
import { readSkill } from "@hikoo-core/ai-scroll-spec";
import { ensureDir, SerialQueue } from "@hikoo-core/ai-tide-core";
import { mountSkillDirectory, removeMountedSkillDirectory } from "@hikoo-core/ai-tide-core/adapter";

const skillMountQueue = new SerialQueue();
const missing = (error: NodeJS.ErrnoException): undefined => {
  if (error.code !== "ENOENT") throw error;
  return undefined;
};
const mountInfo = (path: string) => lstat(path, { bigint: true }).catch(missing);
const mountId = ({ dev, ino, birthtimeNs }: NonNullable<Awaited<ReturnType<typeof mountInfo>>>) => `${dev}:${ino}:${birthtimeNs}`;
const copyMarker = (path: string) => join(dirname(dirname(path)), ".hikoo-skill-mounts", basename(path) + ".id");

type SkillMount = Awaited<ReturnType<typeof placeSkillMount>> & {
  path: string;
  replaceLinks: boolean;
  original?: string;
  sources: Map<string, number>;
};
type HeldSkill = { mount: SkillMount; source: string };
const activeMounts = new Map<string, SkillMount>();
const assessmentDirectories = new Set<string>();

function readLink(link: string): Promise<string | undefined> {
  return readlink(link).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EINVAL") missing(error);
    return undefined;
  });
}

function restoreSkillLink(directory: string, link: string, target: string) {
  return process.platform === "win32" ? symlink(resolve(directory, target), link, "junction") : symlink(target, link, "dir");
}

async function removeEmptyDirectory(path: string) {
  try { await rmdir(path); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
}

async function placeSkillMount(path: string, source: string, replaceLinks: boolean) {
  const mode = await mountSkillDirectory(source, path);
  const marker = mode === "copy" && replaceLinks ? copyMarker(path) : undefined;
  try {
    const id = mountId((await mountInfo(path))!);
    if (marker) {
      await ensureDir(dirname(marker));
      await writeFile(marker, id, { mode: 0o600 });
    }
    return { source, mode, id, marker };
  } catch (error) {
    await removeMountedSkillDirectory(path, mode);
    if (marker) await removeEmptyDirectory(dirname(marker));
    throw error;
  }
}

async function releaseSkill({ mount, source }: HeldSkill) {
  const users = mount.sources.get(source)!;
  if (users > 1) { mount.sources.set(source, users - 1); return; }
  mount.sources.delete(source);
  const { path, id, mode, marker, original } = mount;
  const survivingSource = mount.sources.keys().next().value;
  if (survivingSource && (mode === "copy" || source !== mount.source)) return;
  if (!survivingSource && activeMounts.get(path) === mount) activeMounts.delete(path);
  const existing = await mountInfo(path);
  if (existing && mountId(existing) === id) await removeMountedSkillDirectory(path, mode);
  else if (existing) return;
  if (survivingSource) {
    // The closing session can release its frozen source as soon as cleanup returns.
    try { Object.assign(mount, await placeSkillMount(path, survivingSource, mount.replaceLinks)); }
    catch (error) {
      const restored = await placeSkillMount(path, source, mount.replaceLinks).catch(() => undefined);
      if (restored) Object.assign(mount, restored);
      throw error;
    }
  } else {
    if (marker) {
      if (await readFile(marker, "utf8").catch(missing) === id) await unlink(marker).catch(missing);
      await removeEmptyDirectory(dirname(marker));
    }
    if (original !== undefined) {
      await restoreSkillLink(dirname(path), path, original);
    }
  }
}

async function cleanupCodexSkillMounts(mounts: HeldSkill[], skillsDir: string): Promise<void> {
  for (const mount of mounts.splice(0).reverse()) await releaseSkill(mount).catch(() => undefined);
  for (const directory of [skillsDir, dirname(skillsDir)]) {
    if (assessmentDirectories.has(directory) && await removeEmptyDirectory(directory)) assessmentDirectories.delete(directory);
  }
}

export async function mountCodexSkills(codexHome: string, skills: HarnessSkillMaterial[] | undefined, {
  replaceLinks = true, sessionOwned = true, preserveOriginal = sessionOwned && replaceLinks,
}: { replaceLinks?: boolean; sessionOwned?: boolean; preserveOriginal?: boolean } = {}) {
  if (!skills?.length) return { paths: [] as string[], cleanup: async () => {} };
  return skillMountQueue.run(async () => {
    const directory = join(codexHome, "skills");
    const created = await mkdir(directory, { recursive: true, mode: 0o700 });
    const skillsDir = await realpath(directory);
    if (!replaceLinks && created) {
      assessmentDirectories.add(skillsDir);
      if (resolve(created) === resolve(codexHome)) assessmentDirectories.add(dirname(skillsDir));
    }
    const paths: string[] = [], mounts: HeldSkill[] = [];
    try {
      for (const { name, dirPath } of skills) {
        if (!name || /[\\/]|^\.\.?$/.test(name)) throw invalidArgument("Codex received an invalid Skill name.");
        const path = join(skillsDir, name), source = resolve(dirPath), existing = await mountInfo(path);
        const duplicate = () => conflict(`Codex Skill "${name}" is already mounted with different material.`,
          { code: "SKILL_MOUNT_CONFLICT", skill: name });
        const active = activeMounts.get(path);
        if (existing && active && mountId(existing) === active.id) {
          if (sessionOwned) {
            const [mounted, requested] = await Promise.all([
              readSkill(path, name).catch(() => { throw duplicate(); }),
              readSkill(source, name),
            ]);
            if (mounted.digest !== requested.digest) throw duplicate();
            active.sources.set(source, (active.sources.get(source) ?? 0) + 1);
            mounts.push({ mount: active, source });
          }
          continue;
        }
        if (active) throw failedPrecondition("A Codex session's Skill mount has changed.", { name });
        let original: string | undefined;
        if (existing) {
          if (!replaceLinks) continue;
          const marker = copyMarker(path);
          if (existing.isDirectory() && await readFile(marker, "utf8").catch(missing) === mountId(existing)) {
            await removeMountedSkillDirectory(path, "copy");
            await unlink(marker).catch(missing);
            await removeEmptyDirectory(dirname(marker));
          } else if (preserveOriginal) {
            if (!existing.isSymbolicLink()) throw duplicate();
            const previous = await readLink(path);
            const linked = previous === undefined ? undefined : resolve(skillsDir, previous);
            if (linked && linked !== source && await stat(linked).catch(missing)) {
              const [mounted, requested] = await Promise.all([
                readSkill(linked, name).catch(() => { throw duplicate(); }),
                readSkill(source, name),
              ]);
              if (mounted.digest !== requested.digest) throw duplicate();
            }
            original = previous;
            await removeMountedSkillDirectory(path);
          } else if (existing.isSymbolicLink()) {
            await removeMountedSkillDirectory(path);
          } else {
            continue;
          }
        }
        let placed: Awaited<ReturnType<typeof placeSkillMount>>;
        try {
          placed = await placeSkillMount(path, source, replaceLinks);
        } catch (error) {
          if (original !== undefined) await restoreSkillLink(skillsDir, path, original).catch(() => undefined);
          throw error;
        }
        const mount: SkillMount = {
          ...placed, path, replaceLinks, ...(original !== undefined && { original }), sources: new Map([[source, 1]]),
        };
        if (sessionOwned) activeMounts.set(path, mount);
        mounts.push({ mount, source });
        paths.push(path);
      }
      return { paths, cleanup: () => skillMountQueue.run(() => cleanupCodexSkillMounts(mounts, skillsDir)) };
    } catch (error) {
      await cleanupCodexSkillMounts(mounts, skillsDir);
      throw error;
    }
  });
}

export async function syncCodexSkills(codexHome: string, skills: HarnessSkillMaterial[] | undefined, replaceLinks = true): Promise<string[]> {
  return (await mountCodexSkills(codexHome, skills, { replaceLinks, sessionOwned: false })).paths;
}

export async function mountCodexAssessmentSkills(workspace: string, skills: HarnessSkillMaterial[], sessionOwned = true) {
  const scope = join(workspace, ".agents");
  for (const path of [scope, join(scope, "skills")]) {
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (info && !info.isDirectory()) throw failedPrecondition("Assessment skills require a local workspace directory.");
  }
  return mountCodexSkills(scope, skills, { replaceLinks: false, sessionOwned });
}

export async function mountAssessmentSkills(workspace: string, skills: HarnessSkillMaterial[]): Promise<string[]> {
  return (await mountCodexAssessmentSkills(workspace, skills, false)).paths;
}
