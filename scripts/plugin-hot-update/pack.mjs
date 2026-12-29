import { execFileSync } from "node:child_process";
import { createPublicKey } from "node:crypto";
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { sha256 } from "../catalog.mjs";
import {
  assetName, check, jsonBytes, readJson, releaseStatement, SHA40, signStatement, signingKey,
  utf8Order, validateIdentity, verifyPackageSignature,
} from "./contract.mjs";

function ustarPath(name) {
  if (Buffer.byteLength(name) <= 100) return [name, ""];
  for (let split = name.lastIndexOf("/"); split > 0; split = name.lastIndexOf("/", split - 1)) {
    const prefix = name.slice(0, split);
    const tail = name.slice(split + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(tail) <= 100) return [tail, prefix];
  }
  throw new Error(`Path is too long for ustar: ${name}`);
}

function tarHeader({ name, bytes, directory, executable }) {
  const header = Buffer.alloc(512);
  const [tail, prefix] = ustarPath(name);
  const octal = (value, offset, width) => {
    const digits = value.toString(8);
    check(digits.length < width, `ustar field overflow: ${name}`);
    header.write(digits.padStart(width - 1, "0"), offset, width - 1, "ascii");
  };
  header.write(tail, 0, 100, "utf8");
  octal(directory || executable ? 0o755 : 0o644, 100, 8);
  octal(0, 108, 8); // uid
  octal(0, 116, 8); // gid
  octal(bytes.length, 124, 12);
  octal(0, 136, 12); // mtime
  header.fill(0x20, 148, 156);
  header.write(directory ? "5" : "0", 156);
  header.write("ustar\0" + "00", 257);
  header.write(prefix, 345, 155, "utf8");
  octal(header.reduce((total, byte) => total + byte, 0), 148, 7);
  header[154] = 0;
  return header;
}

function archivePayload(entries) {
  const parts = [];
  for (const entry of [...entries.values()].sort((a, b) => utf8Order(a.name, b.name))) {
    const { bytes } = entry;
    parts.push(tarHeader(entry), bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
  }
  parts.push(Buffer.alloc(1024));
  const compressed = gzipSync(Buffer.concat(parts), { level: 9 });
  compressed[9] = 255; // Use the same gzip OS byte on every host.
  return compressed;
}

function collect(root, name, entries, optional = false) {
  check(!/[\\\x00-\x1f]/.test(name), `Invalid archive path: ${name}`);
  const path = join(root, name);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && optional) return;
  check(stat?.isFile() || stat?.isDirectory(), `Expected a regular file or directory: ${path}`);
  const directory = stat.isDirectory();
  const bytes = directory ? Buffer.alloc(0) : readFileSync(path);
  entries.set(name, { name, bytes, directory, executable: (stat.mode & 0o111) !== 0 });
  if (directory) {
    for (const child of readdirSync(path)) {
      if (child !== "node_modules") collect(root, name + "/" + child, entries);
    }
  }
}

function payloadFile(entries, path, directory, label) {
  const name = typeof path === "string" ? path.replace(/^\.\//, "") : "";
  const entry = entries.get(name);
  check(name.startsWith(directory + "/") && entry && !entry.directory, `Missing ${label} in archive: ${path}`);
  return entry;
}

function checkCodesign(path, required) {
  try {
    execFileSync("codesign", ["--verify", "--strict", path], { stdio: "pipe" });
  } catch (error) {
    if (!required && error.code === "ENOENT") return;
    throw new Error(`codesign --verify --strict failed for ${path}: ${String(error.stderr || error.message).trim()}`);
  }
}

function checkDarwinArchitecture(path, target) {
  let architectures;
  try {
    architectures = execFileSync("lipo", ["-archs", path], { encoding: "utf8", stdio: "pipe" }).trim().split(/\s+/);
  } catch (error) {
    throw new Error(`lipo -archs failed for ${path}: ${String(error.stderr || error.message).trim()}`);
  }
  const required = target === "darwin-arm64" ? "arm64" : "x86_64";
  check(architectures.includes(required), `Helper architecture mismatch for ${target}: ${path} contains ${architectures.join(", ")}`);
}

export function pack(options) {
  check(options["plugin-dir"], "--plugin-dir is required");
  const root = resolve(options["plugin-dir"]);
  const entries = new Map();
  collect(root, "plugin.json", entries);
  check(!entries.get("plugin.json").directory, "Expected plugin.json to be a file");
  const plugin = JSON.parse(entries.get("plugin.json").bytes);
  const pkg = readJson(join(root, "package.json"));
  const { id: pluginId, version } = plugin;
  const target = options.target;
  validateIdentity({ pluginId, version, target });
  check(version === pkg.version, "plugin.json version does not match package.json");

  const binaries = pkg.hikooPack?.binaries;
  if (binaries !== undefined) {
    check(target !== "any", 'hikooPack.binaries requires a platform target; target "any" is forbidden');
    check(Array.isArray(binaries), "Expected hikooPack.binaries to be an array");
  }
  const platforms = plugin.platforms ?? [];
  check(Array.isArray(platforms) && platforms.every(platform => typeof platform === "string"), "Invalid plugin.platforms");
  check(!platforms.length || platforms.includes("any") || platforms.includes(target), `Target ${target} is incompatible with plugin.platforms`);

  const commitSha = options["commit-sha"] ??
    execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  check(SHA40.test(commitSha), "Invalid commitSha; expected 40 lowercase hexadecimal digits");

  const packageJson = { type: "module", ...(pkg.engines ? { engines: pkg.engines } : {}) };
  entries.set("package.json", { name: "package.json", bytes: jsonBytes(packageJson) });
  collect(root, "dist", entries);
  check(entries.get("dist").directory, "Expected dist/ to be a directory");
  if (plugin.entry?.module !== undefined) payloadFile(entries, plugin.entry.module, "dist", "module entry");
  if (plugin.ui) {
    collect(root, "ui", entries);
    payloadFile(entries, plugin.ui.entry, "ui", "UI entry");
  }
  for (const name of ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.txt"]) {
    collect(root, name, entries, true);
    check(!entries.get(name)?.directory, `Expected ${name} to be a file`);
  }
  const helpers = new Set((binaries ?? []).map(binary => payloadFile(entries, binary?.out, "dist", "helper")));
  const axHelper = entries.get("dist/hikoo-ax-helper");
  if (axHelper) {
    check(target.startsWith("darwin-"), `dist/hikoo-ax-helper requires a Darwin target; got ${target}`);
    helpers.add(payloadFile(entries, axHelper.name, "dist", "helper"));
  }
  for (const entry of helpers) {
    check(entry.executable, `Helper is not executable: ${entry.name}`);
    if (target.startsWith("darwin-")) {
      const path = join(root, entry.name);
      checkCodesign(path, entry === axHelper || options["verify-codesign"]);
      if (entry === axHelper) checkDarwinArchitecture(path, target);
      check(readFileSync(path).equals(entry.bytes), `Helper changed during codesign verification: ${entry.name}`);
    }
  }

  const key = signingKey(options);
  const archive = archivePayload(entries);
  const statement = { pluginId, version, target, sha256: sha256(archive) };
  const signature = signStatement(releaseStatement(statement), key);
  const metadata = { ...statement, signature, commitSha, sizeBytes: archive.length };
  verifyPackageSignature(metadata, createPublicKey(key));

  const basename = assetName(metadata);
  const out = options.out ? resolve(options.out) : mkdtempSync(join(tmpdir(), "plugin-hot-update-"));
  mkdirSync(out, { recursive: true });
  const destination = join(out, basename.slice(0, -".tar.gz".length));
  const artifacts = [
    [basename, archive],
    [basename + ".sha256", Buffer.from(`${statement.sha256}  ${basename}\n`)],
    [basename + ".signature.json", jsonBytes({ ...statement, signature })],
    [basename + ".pack.json", jsonBytes(metadata)],
  ];
  const stage = mkdtempSync(join(out, ".pack-"));
  try {
    for (const [name, bytes] of artifacts) writeFileSync(join(stage, name), bytes);
    try { renameSync(stage, destination); }
    catch (error) {
      if (!["ENOTEMPTY", "EEXIST", "EPERM"].includes(error.code)) throw error;
      check(artifacts.every(([name, bytes]) => readFileSync(join(destination, name)).equals(bytes)),
        `A different package already exists at ${destination}`);
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  return { ...metadata, archive: join(destination, basename), packDir: destination };
}
