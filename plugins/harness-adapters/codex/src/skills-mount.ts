import { randomUUID } from "node:crypto";
import { lstat, readlink, realpath, rename, rm, stat, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { conflict, invalidArgument, type HarnessSkillMaterial } from "@hikoo-core/ai-law-contracts";
import { readSkill } from "@hikoo-core/ai-scroll-spec";
import { ensureDir, SerialQueue } from "@hikoo-core/ai-tide-core";
import { composeTuiCleanups } from "@hikoo-core/ai-tide-core/adapter";

const skillLinkWrites = new SerialQueue();
const skillLinks = new Map<string, { original?: string; active: Map<string, number> }>();

function missing(error: NodeJS.ErrnoException): void {
  if (error.code !== "ENOENT") throw error;
}

function skillLink(directory: string, name: string): string {
  if (!name || /[\\/]|^\.\.?$/.test(name)) throw invalidArgument("Codex received an invalid Skill name.");
  return join(directory, name);
}

export async function syncCodexSkills(codexHome: string, skills: HarnessSkillMaterial[] | undefined, replaceLinks = true): Promise<string[]> {
  if (!skills?.length) return [];
  const directory = await ensureDir(join(codexHome, "skills"));
  return skillLinkWrites.run(async () => {
    const linked: string[] = [];
    for (const skill of skills) {
      const link = skillLink(directory, skill.name);
      const existing = await lstat(link).catch(missing);
      if (existing?.isSymbolicLink() && replaceLinks) await rm(link, { force: true });
      else if (existing) continue;
      await symlink(resolve(skill.dirPath), link);
      linked.push(link);
    }
    return linked;
  });
}

function readLink(link: string): Promise<string | undefined> {
  return readlink(link).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EINVAL") missing(error);
    return undefined;
  });
}

async function replaceSkillLink(link: string, target: string) {
  const temporary = link + "." + randomUUID();
  await symlink(target, temporary);
  try { await rename(temporary, link); }
  finally { await rm(temporary, { force: true }); }
}

export async function mountCodexSkills(home: string, skills: HarnessSkillMaterial[]): Promise<() => Promise<void>> {
  const directory = await realpath(await ensureDir(join(home, "skills")));
  const release: Array<() => Promise<void>> = [];
  await skillLinkWrites.run(async () => {
    try {
      for (const skill of skills) {
        const link = skillLink(directory, skill.name), target = resolve(skill.dirPath);
        const existing = await lstat(link).catch(missing);
        const duplicate = () => conflict(`Codex Skill "${skill.name}" is already mounted with different material.`,
          { code: "SKILL_MOUNT_CONFLICT", skill: skill.name });
        if (existing && !existing.isSymbolicLink()) throw duplicate();
        const previous = existing ? await readLink(link) : undefined;
        const linked = previous === undefined ? undefined : resolve(directory, previous);
        if (linked && linked !== target && await stat(linked).catch(missing)) {
          const [mounted, requested] = await Promise.all([
            readSkill(linked, skill.name).catch(() => { throw duplicate(); }),
            readSkill(target, skill.name),
          ]);
          if (mounted.digest !== requested.digest) throw duplicate();
        }
        const mounts = skillLinks.get(link) ?? { original: previous, active: new Map<string, number>() };
        if (previous !== target) await replaceSkillLink(link, target);
        mounts.active.set(target, (mounts.active.get(target) ?? 0) + 1);
        skillLinks.set(link, mounts);
        release.push(async () => {
          const users = mounts.active.get(target)!;
          if (users > 1) {
            mounts.active.set(target, users - 1);
            return;
          }
          mounts.active.delete(target);
          if (!mounts.active.size) skillLinks.delete(link);
          if (await readLink(link) !== target) return;
          const replacement = Array.from(mounts.active.keys()).at(-1) ?? mounts.original;
          if (replacement !== undefined) await replaceSkillLink(link, replacement);
          else await rm(link, { force: true });
        });
      }
    } catch (error) {
      for (const unmount of release.reverse()) await unmount().catch(() => undefined);
      throw error;
    }
  });
  return composeTuiCleanups(release.map(unmount => () => skillLinkWrites.run(unmount))) ?? (async () => {});
}
