import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { test } from "node:test";
import {
  detailErrorRef, findErrorEntry, fromJsonRpcError, toJsonRpcError, VortexError,
} from "../agent-desktop-core/node_modules/@hikoo-core/ai-law-contracts/dist/index.js";

const plugins = new URL("../../", import.meta.url);

test("market registries reuse the same references for codes shared between plugins", async () => {
  const byCode = new Map(), bySerial = new Map();
  for (const family of ["channels", "harness-adapters", "system"]) {
    const directory = new URL(family + "/", plugins);
    for (const name of await readdir(directory)) {
      const source = new URL(name + "/src/error-registry.ts", directory);
      if (!existsSync(source)) continue;
      const { PLUGIN_ERROR_REGISTRY } = await import(new URL(name + "/dist/error-registry.js", directory));
      for (const item of PLUGIN_ERROR_REGISTRY) {
        assert.match(item.ref, /^MK-\d{4}$/);
        const existing = byCode.get(item.code);
        if (existing) assert.deepEqual(item, existing);
        const serial = item.ref.slice(0, -1);
        assert.ok(!bySerial.has(serial) || bySerial.get(serial) === item.code, item.code);
        byCode.set(item.code, item);
        bySerial.set(serial, item.code);
      }
    }
  }
});

test("system, channel and adapter entries register references used at the RPC boundary", async () => {
  const { MarketInstallError, toMarketInstallVortexError } = await import(new URL("system/_shared/dist/index.js", plugins));
  for (const [name, code] of [
    ["system/market", "ROUTE_TARGET_NOT_FOUND"],
    ["channels/telegram", "TELEGRAM_CONFLICT"],
    ["harness-adapters/kimi", "MODEL_REQUIRED"],
  ]) {
    assert.equal(findErrorEntry(code), undefined);
    await import(new URL(name + "/dist/index.js", plugins));
    const entry = findErrorEntry(code);
    assert.ok(entry, code);
    const error = name === "system/market"
      ? toMarketInstallVortexError(new MarketInstallError(code, "Unavailable.").code, "Unavailable.")
      : new VortexError(entry.categories[0], "Unavailable.", { code });
    const wire = toJsonRpcError(error);
    assert.equal(wire.data.ref, entry.ref);
    assert.equal(detailErrorRef(fromJsonRpcError(wire)), entry.ref);
  }
});
