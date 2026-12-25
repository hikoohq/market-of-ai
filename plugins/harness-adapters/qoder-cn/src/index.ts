import { createRequire } from "node:module";
import { HARNESS_ADAPTER_CAPABILITY, PLUGIN_MANIFEST_VERSION, PLUGIN_PROTOCOL_MAJOR, type PluginModule } from "@hikoo-core/ai-law-contracts";
import { adapterMethods, serveHarnessAdapter, type QoderWizardDriver } from "@hikoo-core/ai-tide-core/adapter";
import { createQoderVariantAdapter } from "@hikoo-ext/cli-vendor-core/qoder";

export { isSupportedQoderVersion as isSupportedQoderCnVersion, parseQoderVersion as parseQoderCnVersion } from "@hikoo-ext/cli-vendor-core/qoder";
export const QODER_CN_TARGET_ID = "qoder-cn-cli" as const;

export function createQoderCnAdapter(driver?: QoderWizardDriver) {
  return createQoderVariantAdapter("cn", driver);
}

export const qoderCnAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.qoder-cn",
    name: "Qoder CLI CN Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Qoder CLI CN via ACP stdio.",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods, "adapter.session.fileSize", "adapter.tui.prepare", "adapter.tui.cleanup", "adapter.models.list", "adapter.gateway.configure", "adapter.gateway.handoverActive"] }],
  },
  activate(context) {
    return serveHarnessAdapter(createQoderCnAdapter(), context);
  },
};

export default qoderCnAdapterPlugin;
