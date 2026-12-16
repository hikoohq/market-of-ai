[简体中文](./README.md) | English

[![Hikoo](https://img.shields.io/badge/Project-Hikoo-blue)](https://github.com/hikoohq/hikoo)
[![Releases](https://img.shields.io/badge/Desktop-Releases-blue)](https://github.com/hikoohq/hikoo/releases)
[![Website](https://img.shields.io/badge/Hikoo-Website-555)](https://hikoohq.com)
[![License](https://img.shields.io/badge/License-Apache--2.0-green)](./LICENSE)

# Market of AI

Hikoo's official open-source marketplace. Community members can submit declarative resources by pull request. Maintainers review official executable plugins.

## Catalog & Review Boundaries

### Catalog Resources Open to Community Contributions

- **Templates and presets.** [Identity templates](./identity-templates/), [secretary templates](./secretary-templates/), [project group blueprints](./group-templates/), and [model provider presets](./provider-presets/).
- **Tool resources.** New [Skill packages](./skills/) must include a root `readme.md` and `payload/SKILL.md`. The `upstream` field can pin the upstream commit. New [MCP configuration recipes](./mcps/) must identify the third-party source through `upstream`.
- **Assessments and plugin listings.** See the [assessment library guide](./docs/assessment-library.md) for [scenarios](./scenarios/), [judge criteria](./judges/), and [lab materials](./labs/) (desktop evaluation is not enabled by default in 0.1.0). Community contributions for [channels](./channels/) and [Harness adapters](./harness-adapters/) must include a signed archive, the publisher's public key, and build provenance tied to the source commit.

Ordinary submissions update only the contributed resource directory. Maintainer tools generate the root `manifest.json`, `owners.json`, and `release-assets.json` files. [taxonomy.json](./taxonomy.json) defines categories and license rules.

### Official Executable Plugins Reviewed by Maintainers

- **System plugins.** [`hikoo.market`](./plugins/system/market/) manages the Git catalog cache, deep-link installs, and community submissions. [`hikoo.evaluation`](./plugins/system/evaluation/) contains the source for the evaluation plugin, which is not enabled by default on desktop in 0.1.0.
- **9 messaging channels.** Hikoo maintains the [channel plugins](./plugins/channels/) for Telegram, Discord, Slack, Lark, DingTalk, WeCom, WhatsApp, LINE, and WeChat. The WhatsApp plugin is an unofficial integration. Using it may result in an account ban. See its [NOTICE](./plugins/channels/whatsapp/NOTICE).
- **38 Harness adapters.** The [official adapter plugins](./plugins/harness-adapters/) cover CLI, ACP, and RPC engines as well as Antigravity and desktop or IDE automation.

See [CODEOWNERS](./.github/CODEOWNERS) for maintainer ownership.

## Contributing & Publishing

Use the [PR template](./.github/pull_request_template.md) to check the license, permission declarations, and upstream sources. Submit resource contributions separately from official plugin or rule maintenance. Use [Market of AI Issues](https://github.com/hikoohq/market-of-ai/issues) to discuss resource and adapter issues.

After a declarative contribution is merged, CI rebuilds the catalog and syncs the public market. Multi-file Skills also require an immutable GitHub Release ZIP asset. Submit signed archives and build provenance for community channels or adapters with the pull request. After merge, the plugins become available for download through a separate release process.

## Local Checks & Build

Use Node.js 22.12 or later and pnpm 10.31.0. From the repository root, run the manifest checks and catalog tests for catalog contributions.

```sh
pnpm run validate
pnpm run test:catalog
```

Maintainers can rebuild the catalog index and verify the public release asset mapping.

```sh
pnpm run build:manifest
pnpm run release:verify
```

To build and verify executable plugins, first follow the [Vortex of AI](https://github.com/hikoohq/vortex-of-ai) build instructions in a sibling checkout at the commit specified by this repository's `vortex.ref`. Then run the following command.

```sh
pnpm install --frozen-lockfile && pnpm run verify
```

`verify` includes the build, repository health and boundary checks, type checking, unit tests, and catalog validation.

## License, Security & Takedowns

The repository defaults to [Apache-2.0](./LICENSE). Each catalog package declares its license in `manifest.json`, using an entry from `allowedLicenses` in [taxonomy.json](./taxonomy.json). The WhatsApp channel plugin uses [GPL-3.0-only](./plugins/channels/whatsapp/LICENSE). See [SECURITY.md](./SECURITY.md) for vulnerability disclosure and copyright takedowns.
