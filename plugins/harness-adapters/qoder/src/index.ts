import { createRequire } from "node:module";
import { HARNESS_ADAPTER_CAPABILITY, PLUGIN_MANIFEST_VERSION, PLUGIN_PROTOCOL_MAJOR, type PluginModule } from "@hikoo-core/ai-law-contracts";
import { adapterMethods, serveHarnessAdapter, type QoderWizardDriver } from "@hikoo-core/ai-tide-core/adapter";
import { createQoderVariantAdapter } from "@hikoo-ext/cli-vendor-core/qoder";

export { isSupportedQoderVersion, parseQoderVersion } from "@hikoo-ext/cli-vendor-core/qoder";
export const QODER_TARGET_ID = "qoder-cli" as const;

export function createQoderAdapter(driver?: QoderWizardDriver) {
  return createQoderVariantAdapter("global", driver);
}

export const qoderAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.qoder",
    name: "Qoder CLI Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Qoder CLI via ACP stdio.",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods, "adapter.session.fileSize", "adapter.tui.prepare", "adapter.tui.cleanup", "adapter.models.list", "adapter.gateway.configure", "adapter.gateway.handoverActive"] }],
  },
  activate(context) {
    return serveHarnessAdapter(createQoderAdapter(), context);
  },
};

export default qoderAdapterPlugin;
