#!/usr/bin/env node
/**
 * 零依赖 Harness 适配器能力矩阵校验器：
 *   node scripts/adapter-capability-matrix.mjs
 *   node scripts/adapter-capability-matrix.mjs --root <path>
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MATRIX_RELATIVE_PATH = "plugins/harness-adapters/capability-matrix.json";

export const ALLOWED_PROTOCOLS = new Set([
  "stream-json",
  "app-server",
  "opencode-http+acp",
  "acp",
  "cli-rpc",
  "cli-oneshot",
  "desktop-bridge",
  "desktop-ax",
]);

export const ALLOWED_COMMAND_MODES = new Set([
  "static+dynamic",
  "dynamic-only",
  "static-only",
  "unsupported",
]);

export const ALLOWED_DISPATCH_KINDS = new Set(["prompt", "rpc"]);
export const ALLOWED_COMMAND_SOURCES = new Set(["builtin", "project", "skill"]);

export const REQUIRED_CAPABILITY_KEYS = [
  "mcp",
  "skills",
  "openTui",
  "openDesktop",
  "contextWindowOverride",
  "history",
  "usage",
  "usageExtraDirs",
  "fileSize",
];

// 与 as-ai-has-written/src/native-command-policy.ts 的 Hikoo blocked 黑名单保持一致，
// 防止适配器在静态 nativeCommands 中声明破坏会话托管/账号/TUI 边界的命令。
export const HIKOO_BLOCKED_NATIVE_COMMANDS = new Set([
  "clear",
  "new",
  "reset",
  "resume",
  "sessions",
  "fork",
  "branch",
  "exit",
  "quit",
  "bye",
  "login",
  "logout",
  "auth",
  "model",
  "models",
  "mcp",
  "config",
  "settings",
  "permissions",
  "theme",
  "themes",
  "vim",
  "editor",
  "hooks",
  "connect",
  "share",
  "rewind",
  "keybindings",
  "terminal-setup",
  "statusline",
  "ide",
]);

const CONTROL_CHAR_RE = /[\p{Cc}\u2028\u2029]/u;
const PLACEHOLDER_TOKEN_RE = /(?:^|[\s,.;:()[\]'"/])(?:todo|tbd|fixme|n\/a|placeholder|coming soon)(?:$|[\s,.;:()[\]'"/])/i;
const EVASIVE_ONLY_RE =
  /^(?:暂未提供|暂不支持|不支持|未实现|未支持|待实现|待补充|敬请期待|暂无|暂缺|无|略|none|unknown|unsupported|not supported|not implemented|coming soon)(?:该能力|此能力|此功能|该功能|本功能|命令|支持|实现)?[。！!.…\s]*$/i;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSingleLineNonEmpty(value) {
  if (typeof value !== "string") return false;
  if (!value || value.trim() !== value) return false;
  return !CONTROL_CHAR_RE.test(value);
}

export function isSubstantiveReason(value) {
  if (!isSingleLineNonEmpty(value)) return false;
  if (Array.from(value).length < 8) return false;
  if (PLACEHOLDER_TOKEN_RE.test(value)) return false;
  if (EVASIVE_ONLY_RE.test(value)) return false;
  return true;
}

function readJsonFile(filePath, label, errors) {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile()) {
      errors.push(`${label}: 必须是普通文件`);
      return { ok: false, value: null };
    }
    return { ok: true, value: JSON.parse(fs.readFileSync(filePath, "utf8")) };
  } catch (error) {
    errors.push(`${label}: JSON 读取或解析失败 (${error.message})`);
    return { ok: false, value: null };
  }
}

export function discoverHarnessAdapters(root) {
  const baseDir = path.join(root, "plugins", "harness-adapters");
  if (!fs.existsSync(baseDir)) return [];
  const entries = fs.readdirSync(baseDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .sort((a, b) => a.name.localeCompare(b.name));

  const adapters = [];
  for (const entry of entries) {
    const dir = path.join(baseDir, entry.name);
    const manifestPath = path.join(dir, "plugin.json");
    if (fs.lstatSync(manifestPath, { throwIfNoEntry: false })?.isFile()) {
      adapters.push({ slug: entry.name, dir, manifestPath });
    }
  }
  return adapters;
}

function extractAdapterMethods(manifest) {
  const methods = new Set();
  if (!Array.isArray(manifest?.capabilities)) return methods;
  for (const cap of manifest.capabilities) {
    if (!isPlainObject(cap) || !Array.isArray(cap.methods)) continue;
    for (const method of cap.methods) {
      if (typeof method === "string") methods.add(method);
    }
  }
  return methods;
}

function validateStaticCommands(slug, staticCommands, declaredDispatchSet, errors) {
  const seenNames = new Set();
  for (let i = 0; i < staticCommands.length; i++) {
    const cmd = staticCommands[i];
    const prefix = `${MATRIX_RELATIVE_PATH}[${slug}].nativeCommands[${i}]`;
    if (!isPlainObject(cmd)) {
      errors.push(`${prefix}: 必须为对象`);
      continue;
    }
    if (typeof cmd.name !== "string") {
      errors.push(`${prefix}: name 必须为字符串`);
      continue;
    }
    const name = cmd.name;
    if (
      name.length < 1 ||
      name.length > 128 ||
      /[\s/]/.test(name) ||
      CONTROL_CHAR_RE.test(name)
    ) {
      errors.push(`${prefix}: 命令名 "${name}" 不合法（禁止前导 /、空白、/、控制字符且长度须 1..128）`);
    } else {
      const lower = name.toLowerCase();
      if (seenNames.has(lower)) {
        errors.push(`${prefix}: 静态命令 "${name}" 与同适配器内其他命令重名（忽略大小写）`);
      } else {
        seenNames.add(lower);
      }
      if (HIKOO_BLOCKED_NATIVE_COMMANDS.has(lower)) {
        errors.push(`${prefix}: 静态命令 "${name}" 命中 Hikoo blocked 黑名单，禁止静态声明`);
      }
    }

    if (!isSingleLineNonEmpty(cmd.description)) {
      errors.push(`${prefix} (${name}): description 必须为非空单行字符串`);
    }
    if (cmd.argHint !== undefined && !isSingleLineNonEmpty(cmd.argHint)) {
      errors.push(`${prefix} (${name}): argHint 若提供必须为非空单行字符串`);
    }
    if (!ALLOWED_DISPATCH_KINDS.has(cmd.dispatch)) {
      errors.push(`${prefix} (${name}): dispatch 必须为 "prompt" 或 "rpc"`);
    } else if (!declaredDispatchSet.has(cmd.dispatch)) {
      errors.push(`${prefix} (${name}): dispatch "${cmd.dispatch}" 未在能力矩阵 nativeCommands.dispatch 中声明`);
    }
    if (cmd.source !== undefined && !ALLOWED_COMMAND_SOURCES.has(cmd.source)) {
      errors.push(`${prefix} (${name}): source 若提供必须为 "builtin" | "project" | "skill"`);
    }
  }
}

export function validateAdapterCapabilityMatrix(root) {
  const errors = [];
  const baseDir = path.join(root, "plugins", "harness-adapters");
  const matrixPath = path.join(root, MATRIX_RELATIVE_PATH);

  if (!fs.existsSync(baseDir)) {
    return { errors, adapterCount: 0, matrixPath };
  }

  const discovered = discoverHarnessAdapters(root);
  if (discovered.length === 0) {
    errors.push(`${MATRIX_RELATIVE_PATH}: plugins/harness-adapters 下未发现任何含 plugin.json 的适配器`);
    return { errors, adapterCount: 0, matrixPath };
  }

  if (!fs.existsSync(matrixPath)) {
    errors.push(`缺少必填适配器能力矩阵清单: ${MATRIX_RELATIVE_PATH}`);
    return { errors, adapterCount: discovered.length, matrixPath };
  }

  const parsedMatrix = readJsonFile(matrixPath, MATRIX_RELATIVE_PATH, errors);
  if (!parsedMatrix.ok) {
    return { errors, adapterCount: discovered.length, matrixPath };
  }
  const matrix = parsedMatrix.value;

  if (!isPlainObject(matrix)) {
    errors.push(`${MATRIX_RELATIVE_PATH}: 顶层必须为 JSON 对象`);
    return { errors, adapterCount: discovered.length, matrixPath };
  }
  if (matrix.schemaVersion !== 1) {
    errors.push(`${MATRIX_RELATIVE_PATH}: schemaVersion 必须为 1`);
  }
  if (!isPlainObject(matrix.adapters)) {
    errors.push(`${MATRIX_RELATIVE_PATH}: adapters 必须为对象`);
    return { errors, adapterCount: discovered.length, matrixPath };
  }

  const discoveredMap = new Map(discovered.map((item) => [item.slug, item]));
  const matrixSlugs = new Set(Object.keys(matrix.adapters));

  for (const slug of discoveredMap.keys()) {
    if (!matrixSlugs.has(slug)) {
      errors.push(`${MATRIX_RELATIVE_PATH}: 缺少适配器 "${slug}" 的能力矩阵登记`);
    }
  }
  for (const slug of matrixSlugs) {
    if (!discoveredMap.has(slug)) {
      errors.push(`${MATRIX_RELATIVE_PATH}: 登记了不存在的适配器 "${slug}"`);
    }
  }

  const seenTargetIds = new Map();

  for (const { slug, manifestPath } of discovered) {
    if (!Object.hasOwn(matrix.adapters, slug)) continue;
    const entry = matrix.adapters[slug];
    const label = `${MATRIX_RELATIVE_PATH}[${slug}]`;

    if (!isPlainObject(entry)) {
      errors.push(`${label}: 条目必须为对象`);
      continue;
    }

    const parsedManifest = readJsonFile(manifestPath, `plugins/harness-adapters/${slug}/plugin.json`, errors);
    if (!parsedManifest.ok) continue;
    const manifest = parsedManifest.value;
    if (!isPlainObject(manifest)) {
      errors.push(`${label}: plugin.json 顶层必须为对象`);
      continue;
    }

    if (manifest.kind !== "harness-adapter") {
      errors.push(`${label}: plugin.json kind 必须为 "harness-adapter"`);
    }
    const adapterInfo = isPlainObject(manifest.adapterInfo) ? manifest.adapterInfo : null;
    const manifestCaps = isPlainObject(adapterInfo?.capabilities) ? adapterInfo.capabilities : null;
    if (!adapterInfo || !manifestCaps) {
      errors.push(`${label}: plugin.json 缺少 adapterInfo.capabilities`);
      continue;
    }

    // 1. targetId & protocol
    if (typeof entry.targetId !== "string" || entry.targetId !== adapterInfo.targetId) {
      errors.push(`${label}: targetId ("${entry.targetId}") 与 plugin.json ("${adapterInfo.targetId}") 不一致`);
    } else if (seenTargetIds.has(entry.targetId)) {
      errors.push(`${label}: targetId "${entry.targetId}" 与 "${seenTargetIds.get(entry.targetId)}" 重复`);
    } else {
      seenTargetIds.set(entry.targetId, slug);
    }

    if (!ALLOWED_PROTOCOLS.has(entry.protocol)) {
      errors.push(`${label}: protocol "${entry.protocol}" 不在允许集合内`);
    }

    const methods = extractAdapterMethods(manifest);
    const hasCommandRpc = methods.has("adapter.session.command");

    // 2. nativeCommands
    const nc = entry.nativeCommands;
    if (!isPlainObject(nc)) {
      errors.push(`${label}: 缺少 nativeCommands 对象`);
    } else {
      if (!ALLOWED_COMMAND_MODES.has(nc.mode)) {
        errors.push(`${label}: nativeCommands.mode "${nc.mode}" 不合法`);
      }

      const dispatchSet = new Set();
      if (!Array.isArray(nc.dispatch)) {
        errors.push(`${label}: nativeCommands.dispatch 必须为数组`);
      } else {
        for (const kind of nc.dispatch) {
          if (!ALLOWED_DISPATCH_KINDS.has(kind)) {
            errors.push(`${label}: nativeCommands.dispatch 包含非法值 "${kind}"`);
          } else if (dispatchSet.has(kind)) {
            errors.push(`${label}: nativeCommands.dispatch 包含重复值 "${kind}"`);
          } else {
            dispatchSet.add(kind);
          }
        }
        if (nc.mode === "unsupported" && nc.dispatch.length !== 0) {
          errors.push(`${label}: mode 为 "unsupported" 时 nativeCommands.dispatch 必须为空数组`);
        }
        if (nc.mode !== "unsupported" && ALLOWED_COMMAND_MODES.has(nc.mode) && nc.dispatch.length === 0) {
          errors.push(`${label}: mode 为 "${nc.mode}" 时 nativeCommands.dispatch 必须非空`);
        }
      }

      const expectsDynamic = nc.mode === "static+dynamic" || nc.mode === "dynamic-only";
      if (expectsDynamic) {
        if (!isSingleLineNonEmpty(nc.dynamicSource) || PLACEHOLDER_TOKEN_RE.test(nc.dynamicSource)) {
          errors.push(`${label}: mode 为 "${nc.mode}" 时必须声明非空实质性的 nativeCommands.dynamicSource`);
        }
      } else if (nc.dynamicSource !== undefined) {
        errors.push(`${label}: mode 为 "${nc.mode}" 时不应声明 nativeCommands.dynamicSource`);
      }

      if (nc.mode === "unsupported") {
        if (!isSubstantiveReason(nc.reason)) {
          errors.push(`${label}: mode 为 "unsupported" 时必须填写 ≥8 字符的实质客观物理原因（严禁空串或敷衍词）`);
        }
      } else if (nc.reason !== undefined) {
        errors.push(`${label}: mode 为 "${nc.mode}" 时不应填写 nativeCommands.reason`);
      }

      if (!isSingleLineNonEmpty(nc.evidence) || PLACEHOLDER_TOKEN_RE.test(nc.evidence)) {
        errors.push(`${label}: nativeCommands.evidence 必须填写非空证据来源说明`);
      }

      const rawStatic = manifestCaps.nativeCommands;
      if (rawStatic !== undefined && !Array.isArray(rawStatic)) {
        errors.push(`${label}: plugin.json adapterInfo.capabilities.nativeCommands 必须为数组`);
      }
      const staticList = Array.isArray(rawStatic) ? rawStatic : [];
      const expectsStatic = nc.mode === "static+dynamic" || nc.mode === "static-only";
      if (expectsStatic && staticList.length === 0) {
        errors.push(`${label}: mode 为 "${nc.mode}" 但 plugin.json 未声明非空静态 nativeCommands`);
      }
      if (!expectsStatic && ALLOWED_COMMAND_MODES.has(nc.mode) && staticList.length > 0) {
        errors.push(`${label}: mode 为 "${nc.mode}" 但 plugin.json 声明了 ${staticList.length} 条静态 nativeCommands`);
      }
      if (staticList.length > 0) {
        validateStaticCommands(slug, staticList, dispatchSet, errors);
      }

      const declaresRpc = dispatchSet.has("rpc") || staticList.some((cmd) => isPlainObject(cmd) && cmd.dispatch === "rpc");
      if (declaresRpc && !hasCommandRpc) {
        errors.push(`${label}: 声明了 rpc 命令派发但 plugin.json 未注册 adapter.session.command`);
      }
      if (hasCommandRpc && !dispatchSet.has("rpc")) {
        errors.push(`${label}: plugin.json 注册了 adapter.session.command 但矩阵 nativeCommands.dispatch 未包含 "rpc"`);
      }
    }

    // 3. capabilities (9 core boolean dimensions) & unsupportedReasons
    const caps = entry.capabilities;
    if (!isPlainObject(caps)) {
      errors.push(`${label}: 缺少 capabilities 对象`);
    } else {
      const capKeys = Object.keys(caps);
      const expectedKeySet = new Set(REQUIRED_CAPABILITY_KEYS);
      for (const k of capKeys) {
        if (!expectedKeySet.has(k)) {
          errors.push(`${label}: capabilities 包含未定义维度 "${k}"`);
        }
      }
      for (const k of REQUIRED_CAPABILITY_KEYS) {
        if (typeof caps[k] !== "boolean") {
          errors.push(`${label}: capabilities.${k} 必须为布尔值`);
        }
      }

      const expectedManifestValues = {
        mcp: Boolean(manifestCaps.mcp),
        skills: Boolean(manifestCaps.skills),
        openTui: Boolean(manifestCaps.openTui),
        openDesktop: Boolean(manifestCaps.openDesktop),
        contextWindowOverride: Boolean(manifestCaps.contextWindowOverride),
        history: Boolean(manifestCaps.history),
        usage: methods.has("adapter.usage.read"),
        fileSize: methods.has("adapter.session.fileSize"),
      };
      for (const [k, expectedVal] of Object.entries(expectedManifestValues)) {
        if (typeof caps[k] === "boolean" && caps[k] !== expectedVal) {
          errors.push(`${label}: capabilities.${k} (${caps[k]}) 与 plugin.json 实际声明 (${expectedVal}) 不一致`);
        }
      }
      if (caps.usageExtraDirs === true && caps.usage !== true) {
        errors.push(`${label}: capabilities.usageExtraDirs 为 true 时 capabilities.usage 必为 true`);
      }

      const reasons = entry.unsupportedReasons;
      if (!isPlainObject(reasons)) {
        errors.push(`${label}: 缺少 unsupportedReasons 对象`);
      } else {
        for (const k of Object.keys(reasons)) {
          if (!expectedKeySet.has(k)) {
            errors.push(`${label}: unsupportedReasons 包含未定义维度 "${k}"`);
          }
        }
        for (const k of REQUIRED_CAPABILITY_KEYS) {
          if (k === "usageExtraDirs" && caps.usage === false) {
            if (reasons[k] !== undefined) {
              errors.push(`${label}: capabilities.usage 为 false 时，派生项 unsupportedReasons.usageExtraDirs 无需重复填写`);
            }
            continue;
          }
          if (caps[k] === false) {
            if (!isSubstantiveReason(reasons[k])) {
              errors.push(`${label}: capabilities.${k} 为 false，unsupportedReasons.${k} 必须填写 ≥8 字符实质客观物理原因`);
            }
          } else if (caps[k] === true && reasons[k] !== undefined) {
            errors.push(`${label}: capabilities.${k} 为 true，不应填写 unsupportedReasons.${k}`);
          }
        }
      }
    }
  }

  return { errors, adapterCount: discovered.length, matrixPath };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i] === "--root" && process.argv[i + 1]) {
      root = path.resolve(process.argv[++i]);
    }
  }
  const { errors, adapterCount } = validateAdapterCapabilityMatrix(root);
  if (errors.length > 0) {
    console.error(`❌ 适配器能力矩阵校验失败（共 ${errors.length} 项错误）：`);
    for (const err of errors) console.error(`  - ${err}`);
    process.exit(1);
  }
  console.log(`✅ 适配器能力矩阵校验通过：已覆盖全部 ${adapterCount} 家 Harness 适配器。`);
}
