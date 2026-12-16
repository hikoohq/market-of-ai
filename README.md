简体中文 | [English](./README_EN.md)

[![Hikoo](https://img.shields.io/badge/Project-Hikoo-blue)](https://github.com/hikoohq/hikoo)
[![Releases](https://img.shields.io/badge/Desktop-Releases-blue)](https://github.com/hikoohq/hikoo/releases)
[![Website](https://img.shields.io/badge/Hikoo-Website-555)](https://hikoohq.com)
[![License](https://img.shields.io/badge/License-Apache--2.0-green)](./LICENSE)

# AI 市集 · Market of AI

Hikoo 的官方开源市场。社区可通过 PR 投稿声明式资源，官方可执行插件由维护者审校。

## 目录与权限边界

### 社区可投稿的目录资源

- **模板与预设。** [身份模板](./identity-templates/)、[秘书模板](./secretary-templates/)、[项目组协作蓝图](./group-templates/)和[模型供应商预设](./provider-presets/)。
- **工具资源。** 新投稿的 [Skill 包](./skills/) 须包含根目录 `readme.md` 与 `payload/SKILL.md`，并可在 `upstream` 中固定上游提交。[MCP 配置配方](./mcps/)的新投稿须通过 `upstream` 声明第三方来源。
- **评测与插件条目。** [情景题库](./scenarios/)、[裁判标准](./judges/)与[试验材料](./labs/)见[评测库指南](./docs/assessment-library.md)（桌面端评测在 0.1.0 暂未默认开放）。[渠道](./channels/)和 [Harness 适配器](./harness-adapters/)的社区投稿须提交已签名归档、发布者公钥与绑定源码提交的构建证明。

常规投稿只更新所提交的资源目录。根目录的 `manifest.json`、`owners.json`、`release-assets.json` 由维护工具生成，分类与许可规则由 [taxonomy.json](./taxonomy.json) 管理。

### 维护者审校的官方可执行插件

- **系统插件。** [`hikoo.market`](./plugins/system/market/) 管理 Git 目录缓存、深链安装和社区投稿。[`hikoo.evaluation`](./plugins/system/evaluation/) 承载评测插件源码，在 0.1.0 桌面端暂未默认开放。
- **9 个消息渠道。** 由 Hikoo 维护的[渠道插件](./plugins/channels/)包括 Telegram、Discord、Slack、Lark、DingTalk、WeCom、WhatsApp、LINE 和 WeChat。其中 WhatsApp 插件为非官方接入，存在账号封禁风险，详见其 [NOTICE](./plugins/channels/whatsapp/NOTICE)。
- **38 个 Harness 适配器。** [官方适配器插件](./plugins/harness-adapters/)覆盖 CLI、ACP、RPC 引擎，以及 Antigravity 和桌面与 IDE 自动化适配。

维护责任见 [CODEOWNERS](./.github/CODEOWNERS)。

## 社区投稿与发布

按 [PR 模板](./.github/pull_request_template.md) 自查许可、权限声明和上游来源。资源投稿与官方插件或规则维护分开提交。可在 [Market of AI Issues](https://github.com/hikoohq/market-of-ai/issues) 讨论资源和适配器问题。

合并后的声明式资源由 CI 重建目录并同步公开市场。多文件 Skill 还需发布不可变 GitHub Release ZIP 资产。社区渠道或适配器随 PR 提交签名归档与构建证明，合并后须经独立发布流程才可下载。

## 本地校验与构建

使用 Node.js 22.12 或更新版本与 pnpm 10.31.0，在仓库根目录执行。目录投稿需运行清单校验和目录测试。

```sh
pnpm run validate
pnpm run test:catalog
```

维护者可重建目录索引，并核对公开发布资产映射。

```sh
pnpm run build:manifest
pnpm run release:verify
```

需要构建并验证可执行插件时，先按 [Vortex of AI](https://github.com/hikoohq/vortex-of-ai) 的构建说明，在相邻目录构建本仓 `vortex.ref` 指定的 Vortex 提交，再执行下列命令。

```sh
pnpm install --frozen-lockfile && pnpm run verify
```

`verify` 包含构建、仓库健康与边界检查、类型检查、单测、目录校验。

## 许可、安全与下架

仓库默认采用 [Apache-2.0](./LICENSE)。市场资源包的许可由各自的 `manifest.json` 声明，并须符合 [taxonomy.json](./taxonomy.json) 的 `allowedLicenses`。WhatsApp 渠道插件采用 [GPL-3.0-only](./plugins/channels/whatsapp/LICENSE)。安全披露与版权下架流程见 [SECURITY.md](./SECURITY.md)。
