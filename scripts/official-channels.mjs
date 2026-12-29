import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { validatePayload } from "./resource-payloads.mjs";

const string = { type: "string" };
const { values: { plugins, pub, out } } = parseArgs({ options: { plugins: string, pub: string, out: string } });
if (!plugins || !pub || !out) throw new Error("Usage: node scripts/official-channels.mjs --plugins DIR --pub FILE --out DIR");
const json = file => JSON.parse(readFileSync(file, "utf8"));
const entrypoints = { plugin: "plugin.tar.gz", signature: "plugin.tar.gz.signature.json", publisher_key: "publisher.pem" };

for (const slug of ["dingtalk", "discord", "line", "slack", "telegram", "wecom", "whatsapp"]) {
  const source = new URL("../plugins/channels/" + slug + "/", import.meta.url);
  const { id, name, version, description, egressHosts } = json(new URL("plugin.json", source));
  const { license } = json(new URL("package.json", source));
  const release = id + "-" + version + "-any";
  const archive = join(plugins, release, release + ".tar.gz");
  const signature = archive + ".signature.json";
  if (json(signature).target !== "any") throw new Error(release + " requires an any release");
  const absDir = resolve(out, "channels", slug);
  mkdirSync(absDir, { recursive: true });
  copyFileSync(archive, join(absDir, entrypoints.plugin));
  copyFileSync(signature, join(absDir, entrypoints.signature));
  copyFileSync(pub, join(absDir, entrypoints.publisher_key));
  const manifest = {
    schema_version: "1.0", id: "channels/" + slug, type: "channel", market_group: "infra",
    name, summary: description, version, owner_github: "official", license, categories: ["外部渠道"], entrypoints,
    permissions: { shell: false, network: Boolean(egressHosts?.length), filesystem: "none", env: [] },
  };
  validatePayload({ slug, absDir, expected: { type: "channel" } }, manifest);
  writeFileSync(join(absDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  writeFileSync(join(absDir, "readme.md"), "# " + name + "\n\n" + description + "\n");
}
