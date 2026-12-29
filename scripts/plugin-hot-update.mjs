#!/usr/bin/env node
import { parseArgs } from "node:util";
import { publishAssets } from "./plugin-hot-update/assets.mjs";
import { check, REPO } from "./plugin-hot-update/contract.mjs";
import { buildManifest, publishManifest, verifyOrigin, withdraw } from "./plugin-hot-update/manifest.mjs";
import { pack } from "./plugin-hot-update/pack.mjs";

const help = `Usage: node scripts/plugin-hot-update.mjs <command> [options]

  pack --plugin-dir DIR --target TARGET --key PEM [--out DIR] [--commit-sha SHA]
       [--min-app-version VERSION] [--verify-codesign]
  publish-assets --pack-dir DIR --receipts FILE --public-key PEM [--live] [--dry-run]
  build-manifest --channel stable|beta --receipts FILE --key PEM --out FILE [--prev FILE]
                 [--live] [--download-base URL] [--allow-loopback-http]
  withdraw --manifest FILE --plugin-id ID --version VERSION --reason TEXT --key PEM --out FILE
           [--target TARGET] [--sha256 SHA] [--action stop-push|rollback] [--rollback-to-version VERSION]
  publish-manifest --manifest FILE --public-key PEM --webhook-url URL --webhook-secret SECRET
                   --verify-origin URL [--expected-revision N] [--dry-run]
  verify-origin --origin URL --channel stable|beta --public-key PEM --expected-revision N

Signing key fallback: PLUGIN_HOT_UPDATE_SIGNING_KEY (PEM), then HIKOO_RELEASE_KEY_FILE.
Verification accepts --public-key PEM or the signing key. --live uses the market-of-ai live ref.
Use --live --channel for withdraw or publish-manifest to read the current live manifest.
Loopback testing: --allow-loopback-http, --api-base URL and --skip-git-push (publish-manifest).
Repository: hikoohq/market-of-ai. Publish ref: refs/heads/plugin-hot-update-live.`;

const strings = names => Object.fromEntries(names.split(" ").map(name => [name, { type: "string" }]));
const flags = names => Object.fromEntries(names.split(" ").map(name => [name, { type: "boolean" }]));
const live = { ...strings("repo api-base"), ...flags("live") };
const verification = { ...strings("key public-key"), ...flags("allow-loopback-http") };
const commands = {
  pack: [pack, { ...strings("plugin-dir target key out commit-sha min-app-version"), ...flags("verify-codesign") }],
  "publish-assets": [publishAssets, { ...live, ...strings("pack-dir receipts key public-key"), ...flags("dry-run") }],
  "build-manifest": [buildManifest, { ...live, ...strings("channel receipts key out prev download-base"), ...flags("allow-loopback-http") }],
  withdraw: [withdraw, {
    ...live, ...strings("manifest channel plugin-id version target action rollback-to-version sha256 reason key out"),
    ...flags("allow-loopback-http"),
  }],
  "publish-manifest": [publishManifest, {
    ...live, ...verification, ...strings("manifest channel webhook-url webhook-secret verify-origin expected-revision publish-ref"),
    ...flags("dry-run skip-git-push"),
  }],
  "verify-origin": [verifyOrigin, { ...verification, ...strings("origin channel expected-revision") }],
};

try {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === "--help" || args.includes("--help")) {
    console.log(help);
  } else {
    check(Object.hasOwn(commands, command), `Unknown hot-update command: ${command}`);
    const [run, options] = commands[command];
    const { values } = parseArgs({ args, options });
    check(values.repo === undefined || values.repo === REPO, `Repository must be ${REPO}: ${values.repo}`);
    console.log(JSON.stringify(await run(values)));
  }
} catch (error) {
  console.error(`plugin-hot-update: ${error.message}`);
  process.exitCode = 1;
}
