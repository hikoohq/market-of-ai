import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  discoverHarnessAdapters,
  isSubstantiveReason,
  MATRIX_RELATIVE_PATH,
  validateAdapterCapabilityMatrix,
} from "../../../scripts/adapter-capability-matrix.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

async function writeJson(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(value, null, 2) + "\n", "utf8");
}

function makePluginManifest({
  slug,
  targetId = `${slug}-cli`,
  methods = ["adapter.info", "adapter.session.open", "adapter.session.send", "adapter.session.fileSize"],
  capabilities = {},
}) {
  return {
    manifestVersion: 1,
    protocolMajor: 1,
    id: `vortex.adapter.${slug}`,
    name: `${slug} Adapter`,
    version: "0.1.0",
    description: `Fixture adapter ${slug}`,
    kind: "harness-adapter",
    capabilities: [{ name: "harness.adapter", version: 1, methods }],
    entry: { module: "./dist/index.js" },
    adapterInfo: {
      targetId,
      displayName: slug,
      kind: "cli",
      capabilities: {
        detect: true,
        launch: true,
        resume: true,
        interrupt: true,
        history: true,
        mcp: true,
        skills: true,
        modelOverride: true,
        isolatedProfile: true,
        openTui: true,
        ...capabilities,
      },
    },
  };
}

function makeValidMatrixEntry({
  targetId,
  protocol = "acp",
  nativeCommands = {
    mode: "dynamic-only",
    dispatch: ["prompt"],
    dynamicSource: "ACP available_commands_update",
    evidence: "Fixture ACP server advertises runtime commands.",
  },
  capabilities = {
    mcp: true,
    skills: true,
    openTui: true,
    openDesktop: false,
    contextWindowOverride: false,
    history: true,
    usage: false,
    usageExtraDirs: false,
    fileSize: true,
  },
  unsupportedReasons = {
    openDesktop: "纯 CLI 终端适配器，无原生桌面 GUI 应用。",
    contextWindowOverride: "底层 CLI 协议未暴露上下文窗口覆盖参数。",
    usage: "上游 CLI 未提供标准化本地用量账本文件。",
  },
}) {
  return { targetId, protocol, nativeCommands, capabilities, unsupportedReasons };
}

async function createTempRepo(t, { manifests, matrix }) {
  const root = await mkdtemp(path.join(tmpdir(), "hikoo-cap-matrix-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [slug, manifest] of Object.entries(manifests)) {
    await writeJson(path.join(root, "plugins", "harness-adapters", slug, "plugin.json"), manifest);
  }
  if (matrix !== undefined) {
    await writeJson(path.join(root, MATRIX_RELATIVE_PATH), matrix);
  }
  return root;
}

test("repository capability-matrix.json passes validation and covers all adapters", () => {
  const discovered = discoverHarnessAdapters(REPO_ROOT);
  assert.ok(discovered.length >= 38, `expected at least 38 adapters, found ${discovered.length}`);
  const result = validateAdapterCapabilityMatrix(REPO_ROOT);
  assert.deepEqual(result.errors, [], result.errors.join("\n"));
  assert.equal(result.adapterCount, discovered.length);
});

test("runtime create*Adapter() factories stay in exact parity with capability-matrix.json", async () => {
  const matrix = JSON.parse(await readFile(path.join(REPO_ROOT, MATRIX_RELATIVE_PATH), "utf8"));
  const discovered = discoverHarnessAdapters(REPO_ROOT);
  const nativePermissionModes = new Set(["codex", "claude-code", "qwen-code", "opencode", "antigravity-cli", "gemini-cli"]);
  const boundary = { cli: 0, desktop: 0 };

  for (const { slug, dir, manifestPath } of discovered) {
    const entry = matrix.adapters[slug];
    assert.ok(entry, `missing matrix entry for ${slug}`);
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const mod = await import(pathToFileURL(path.join(dir, "dist", "index.js")).href);
    const factories = Object.entries(mod).filter(
      ([name, value]) => /^create.+Adapter$/.test(name) && typeof value === "function",
    );
    assert.equal(factories.length, 1, `${slug}: expected exactly one create*Adapter factory`);
    const adapter = factories[0][1]();
    try {
      assert.equal(adapter.targetId, entry.targetId, `${slug}: targetId mismatch`);
      const workspaceSandboxLaunch = adapter.kind === "cli" && slug !== "antigravity-cli";
      assert.equal(Boolean(adapter.capabilities.workspaceSandboxLaunch), workspaceSandboxLaunch, `${slug}: workspace launcher`);
      assert.equal(Boolean(manifest.adapterInfo.capabilities.workspaceSandboxLaunch), workspaceSandboxLaunch, `${slug}: manifest workspace launcher`);
      if (workspaceSandboxLaunch) boundary.cli++;
      if (adapter.kind === "desktop") boundary.desktop++;
      if (nativePermissionModes.has(slug)) {
        assert.deepEqual(adapter.capabilities.permissionModes, ["read-only", "edits", "full-access"], `${slug}: native permissions`);
      }
      assert.equal(Boolean(adapter.capabilities.mcp), entry.capabilities.mcp, `${slug}: mcp mismatch`);
      assert.equal(Boolean(adapter.capabilities.skills), entry.capabilities.skills, `${slug}: skills mismatch`);
      assert.equal(Boolean(adapter.capabilities.openTui), entry.capabilities.openTui, `${slug}: openTui mismatch`);
      const supportsDesktop = Boolean(
        adapter.capabilities.openDesktop || adapter.capabilities.openDesktopPlatforms?.length,
      );
      assert.equal(supportsDesktop, entry.capabilities.openDesktop, `${slug}: openDesktop mismatch`);
      assert.equal(
        Boolean(adapter.capabilities.contextWindowOverride),
        entry.capabilities.contextWindowOverride,
        `${slug}: contextWindowOverride mismatch`,
      );
      assert.equal(Boolean(adapter.capabilities.history), entry.capabilities.history, `${slug}: history mismatch`);
      assert.equal(typeof adapter.readUsage === "function", entry.capabilities.usage, `${slug}: usage mismatch`);
      assert.deepEqual(
        adapter.capabilities.nativeCommands,
        manifest.adapterInfo.capabilities.nativeCommands,
        `${slug}: runtime nativeCommands differs from plugin.json`,
      );
    } finally {
      if (typeof adapter.dispose === "function") await adapter.dispose();
    }
  }
  assert.deepEqual(boundary, { cli: 28, desktop: 9 });
});

test("isSubstantiveReason rejects empty, short and evasive placeholders while accepting detailed technical reasons", () => {
  for (const bad of [
    "",
    "   ",
    "不支持",
    "暂未提供",
    "暂未提供该能力。",
    "待实现此功能。",
    "TODO: add later",
    "N/A",
    "not supported",
    "coming soon for CLI",
    "太短了",
    "有效原因但含\n换行",
    "  纯桌面 AX 适配器含前导空格不合法",
    "有效原因但含 C1 控制符\u0081不合法",
  ]) {
    assert.equal(isSubstantiveReason(bad), false, `expected rejection for: ${JSON.stringify(bad)}`);
  }
  assert.equal(isSubstantiveReason("纯桌面 AX 适配器通过剪贴板粘贴派发，无法回读或执行斜杠命令。"), true);
  assert.equal(isSubstantiveReason("上游 ACP 暂未提供命令发现协议，仅交互 TUI 注册。"), true);
});

test("matrix gate accepts valid fixtures covering all 4 nativeCommands modes", async (t) => {
  const root = await createTempRepo(t, {
    manifests: {
      "alpha-acp": makePluginManifest({
        slug: "alpha-acp",
        capabilities: {
          nativeCommands: [
            { name: "compact", description: "压缩上下文历史", dispatch: "prompt", source: "builtin" },
          ],
        },
      }),
      "beta-dyn": makePluginManifest({ slug: "beta-dyn" }),
      "gamma-rpc": makePluginManifest({
        slug: "gamma-rpc",
        methods: [
          "adapter.info",
          "adapter.session.open",
          "adapter.session.send",
          "adapter.session.command",
          "adapter.session.fileSize",
          "adapter.usage.read",
        ],
        capabilities: {
          nativeCommands: [
            { name: "review", description: "审阅当前改动", argHint: "[范围]", dispatch: "rpc", source: "builtin" },
          ],
        },
      }),
      "delta-ax": makePluginManifest({
        slug: "delta-ax",
        targetId: "delta-desktop",
        methods: ["adapter.info", "adapter.session.open", "adapter.session.send"],
        capabilities: { openTui: false, openDesktop: true, history: false },
      }),
    },
    matrix: {
      schemaVersion: 1,
      adapters: {
        "alpha-acp": makeValidMatrixEntry({
          targetId: "alpha-acp-cli",
          nativeCommands: {
            mode: "static+dynamic",
            dispatch: ["prompt"],
            dynamicSource: "ACP available_commands_update",
            evidence: "Upstream ACP server command registry.",
          },
        }),
        "beta-dyn": makeValidMatrixEntry({
          targetId: "beta-dyn-cli",
          nativeCommands: {
            mode: "dynamic-only",
            dispatch: ["prompt"],
            dynamicSource: "ACP",
            evidence: "ACP runtime",
          },
        }),
        "gamma-rpc": makeValidMatrixEntry({
          targetId: "gamma-rpc-cli",
          protocol: "cli-rpc",
          nativeCommands: {
            mode: "static-only",
            dispatch: ["rpc"],
            evidence: "CLI JSON-RPC review endpoint.",
          },
          capabilities: {
            mcp: true,
            skills: true,
            openTui: true,
            openDesktop: false,
            contextWindowOverride: false,
            history: true,
            usage: true,
            usageExtraDirs: true,
            fileSize: true,
          },
          unsupportedReasons: {
            openDesktop: "纯 CLI 终端适配器，无原生桌面 GUI 应用。",
            contextWindowOverride: "底层 CLI 协议未暴露上下文窗口覆盖参数。",
          },
        }),
        "delta-ax": makeValidMatrixEntry({
          targetId: "delta-desktop",
          protocol: "desktop-ax",
          nativeCommands: {
            mode: "unsupported",
            dispatch: [],
            reason: "桌面 AX 适配器仅通过窗口粘贴派发文本，无斜杠命令解析或回读通道。",
            evidence: "agent-desktop-core DesktopSession.send 源码实查。",
          },
          capabilities: {
            mcp: true,
            skills: true,
            openTui: false,
            openDesktop: true,
            contextWindowOverride: false,
            history: false,
            usage: false,
            usageExtraDirs: false,
            fileSize: false,
          },
          unsupportedReasons: {
            openTui: "桌面 GUI 应用，不提供交互式终端 TUI。",
            contextWindowOverride: "桌面应用未提供启动期上下文窗口覆盖接口。",
            history: "单向 AX 派发模型无法回读桌面窗口对话历史。",
            usage: "桌面应用未暴露标准化本地 token 用量账本。",
            fileSize: "单向 AX 派发无持久化会话 transcript 文件。",
          },
        }),
      },
    },
  });

  const result = validateAdapterCapabilityMatrix(root);
  assert.deepEqual(result.errors, [], result.errors.join("\n"));
  assert.equal(result.adapterCount, 4);
});

test("matrix gate fails when an adapter is omitted or stale", async (t) => {
  const root = await createTempRepo(t, {
    manifests: {
      "alpha-acp": makePluginManifest({ slug: "alpha-acp" }),
      "missing-cli": makePluginManifest({ slug: "missing-cli" }),
    },
    matrix: {
      schemaVersion: 1,
      adapters: {
        "alpha-acp": makeValidMatrixEntry({ targetId: "alpha-acp-cli" }),
        "ghost-cli": makeValidMatrixEntry({ targetId: "ghost-cli" }),
      },
    },
  });

  const { errors } = validateAdapterCapabilityMatrix(root);
  assert.ok(errors.some((e) => e.includes("缺少适配器 \"missing-cli\"")), errors.join("\n"));
  assert.ok(errors.some((e) => e.includes("登记了不存在的适配器 \"ghost-cli\"")), errors.join("\n"));
});

test("matrix gate rejects blocked static commands, malformed names, duplicates and fake rpc dispatch", async (t) => {
  const root = await createTempRepo(t, {
    manifests: {
      "bad-cmds": makePluginManifest({
        slug: "bad-cmds",
        capabilities: {
          nativeCommands: [
            { name: "/leading-slash", description: "非法前导斜杠", dispatch: "prompt" },
            { name: "bad\u0081ctrl", description: "包含 C1 控制字符", dispatch: "prompt" },
            { name: "clear", description: "命中 Hikoo blocked 命令", dispatch: "prompt" },
            { name: "compact", description: "重复命令 A", dispatch: "prompt" },
            { name: "COMPACT", description: "重复命令 B", dispatch: "prompt" },
            { name: "review", description: "伪造 RPC 未注册方法", dispatch: "rpc" },
          ],
        },
      }),
    },
    matrix: {
      schemaVersion: 1,
      adapters: {
        "bad-cmds": makeValidMatrixEntry({
          targetId: "bad-cmds-cli",
          nativeCommands: {
            mode: "static+dynamic",
            dispatch: ["prompt", "rpc"],
            dynamicSource: "ACP available_commands_update",
            evidence: "Negative fixture test.",
          },
        }),
      },
    },
  });

  const { errors } = validateAdapterCapabilityMatrix(root);
  assert.ok(errors.some((e) => e.includes("/leading-slash")), errors.join("\n"));
  assert.ok(errors.some((e) => e.includes("bad\u0081ctrl")), errors.join("\n"));
  assert.ok(errors.some((e) => e.includes("blocked 黑名单")), errors.join("\n"));
  assert.ok(errors.some((e) => e.includes("重名")), errors.join("\n"));
  assert.ok(errors.some((e) => e.includes("adapter.session.command")), errors.join("\n"));
});

test("matrix gate rejects mode/static mismatch, capability drift and evasive unsupported reasons", async (t) => {
  const root = await createTempRepo(t, {
    manifests: {
      "drift-cli": makePluginManifest({
        slug: "drift-cli",
        capabilities: {
          nativeCommands: [
            { name: "compact", description: "压缩会话", dispatch: "prompt" },
          ],
        },
      }),
    },
    matrix: {
      schemaVersion: 1,
      adapters: {
        "drift-cli": makeValidMatrixEntry({
          targetId: "drift-cli-cli",
          nativeCommands: {
            mode: "dynamic-only",
            dispatch: ["prompt"],
            dynamicSource: "ACP available_commands_update",
            evidence: "Negative drift fixture.",
          },
          capabilities: {
            mcp: false,
            skills: true,
            openTui: true,
            openDesktop: false,
            contextWindowOverride: false,
            history: true,
            usage: false,
            usageExtraDirs: true,
            fileSize: true,
          },
          unsupportedReasons: {
            mcp: "暂未提供",
            openDesktop: "不支持",
            contextWindowOverride: "TODO",
            usage: "上游 CLI 未提供本地用量账本文件。",
            skills: "多余的已支持维度原因",
          },
        }),
      },
    },
  });

  const { errors } = validateAdapterCapabilityMatrix(root);
  assert.ok(errors.some((e) => e.includes("声明了 1 条静态 nativeCommands")), errors.join("\n"));
  assert.ok(errors.some((e) => e.includes("capabilities.mcp (false) 与 plugin.json 实际声明 (true) 不一致")), errors.join("\n"));
  assert.ok(errors.some((e) => e.includes("usageExtraDirs 为 true 时 capabilities.usage 必为 true")), errors.join("\n"));
  assert.ok(errors.some((e) => e.includes("unsupportedReasons.mcp")), errors.join("\n"));
  assert.ok(errors.some((e) => e.includes("unsupportedReasons.openDesktop")), errors.join("\n"));
  assert.ok(errors.some((e) => e.includes("unsupportedReasons.contextWindowOverride")), errors.join("\n"));
  assert.ok(errors.some((e) => e.includes("不应填写 unsupportedReasons.skills")), errors.join("\n"));
});

test("matrix gate rejects JSON null/primitive root and null/falsy adapter entries (#07) and checks usageExtraDirs rules (B2)", async (t) => {
  // Top-level JSON null and array must fail explicitly rather than returning 0 errors.
  for (const invalidRoot of [null, false, []]) {
    const root = await createTempRepo(t, {
      manifests: { "alpha-acp": makePluginManifest({ slug: "alpha-acp" }) },
      matrix: invalidRoot,
    });
    const { errors } = validateAdapterCapabilityMatrix(root);
    assert.ok(errors.some((e) => e.includes("顶层必须为 JSON 对象")), `root=${JSON.stringify(invalidRoot)}: ${errors.join("\n")}`);
  }

  // Adapter entry set to null or false must fail rather than being skipped.
  const nullEntryRoot = await createTempRepo(t, {
    manifests: {
      "alpha-acp": makePluginManifest({ slug: "alpha-acp" }),
      "beta-acp": makePluginManifest({ slug: "beta-acp" }),
    },
    matrix: {
      schemaVersion: 1,
      adapters: {
        "alpha-acp": null,
        "beta-acp": false,
      },
    },
  });
  const nullEntryRes = validateAdapterCapabilityMatrix(nullEntryRoot);
  assert.ok(nullEntryRes.errors.some((e) => e.includes("[alpha-acp]") && e.includes("条目必须为对象")), nullEntryRes.errors.join("\n"));
  assert.ok(nullEntryRes.errors.some((e) => e.includes("[beta-acp]") && e.includes("条目必须为对象")), nullEntryRes.errors.join("\n"));

  // B2: usage=true && usageExtraDirs=false requires substantive reason; usage=false forbids redundant usageExtraDirs reason.
  const b2Root = await createTempRepo(t, {
    manifests: {
      "usage-only": makePluginManifest({
        slug: "usage-only",
        methods: ["adapter.info", "adapter.session.open", "adapter.session.send", "adapter.session.fileSize", "adapter.usage.read"],
      }),
      "no-usage": makePluginManifest({ slug: "no-usage" }),
    },
    matrix: {
      schemaVersion: 1,
      adapters: {
        "usage-only": makeValidMatrixEntry({
          targetId: "usage-only-cli",
          capabilities: {
            mcp: true, skills: true, openTui: true, openDesktop: false,
            contextWindowOverride: false, history: true, usage: true, usageExtraDirs: false, fileSize: true,
          },
          unsupportedReasons: {
            openDesktop: "纯 CLI 终端适配器，无原生桌面 GUI 应用。",
            contextWindowOverride: "底层 CLI 协议未暴露上下文窗口覆盖参数。",
          },
        }),
        "no-usage": makeValidMatrixEntry({
          targetId: "no-usage-cli",
          unsupportedReasons: {
            openDesktop: "纯 CLI 终端适配器，无原生桌面 GUI 应用。",
            contextWindowOverride: "底层 CLI 协议未暴露上下文窗口覆盖参数。",
            usage: "上游 CLI 未提供标准化本地用量账本文件。",
            usageExtraDirs: "因未实现本地用量读取，同步不支持多目录用量聚合。",
          },
        }),
      },
    },
  });
  const b2Res = validateAdapterCapabilityMatrix(b2Root);
  assert.ok(b2Res.errors.some((e) => e.includes("[usage-only]") && e.includes("unsupportedReasons.usageExtraDirs")), b2Res.errors.join("\n"));
  assert.ok(b2Res.errors.some((e) => e.includes("[no-usage]") && e.includes("无需重复填写")), b2Res.errors.join("\n"));
});
