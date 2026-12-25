import { createRequire } from "node:module";
import { HARNESS_ADAPTER_CAPABILITY, PLUGIN_MANIFEST_VERSION, PLUGIN_PROTOCOL_MAJOR, registerErrorRefs, type PluginModule } from "@hikoo-core/ai-law-contracts";
import { adapterMethods, serveHarnessAdapter } from "@hikoo-core/ai-tide-core/adapter";
import { createTraeVariantAdapter } from "@hikoo-ext/cli-vendor-core/trae";
import { PLUGIN_ERROR_REGISTRY } from "./error-registry.js";

export { isSupportedTraeHelp, isSupportedTraeVersion, parseTraeVersion } from "@hikoo-ext/cli-vendor-core/trae";
export const TRAE_TARGET_ID = "trae-cn-cli" as const;
registerErrorRefs(PLUGIN_ERROR_REGISTRY);

export function createTraeAdapter() {
  return createTraeVariantAdapter({
    targetId: TRAE_TARGET_ID, displayName: "Trae CN", verifiedDistribution: true,
  });
}

export const traeAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.trae-cn",
    name: "Trae CN Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for ByteDance Trae CN via ACP stdio (traecli acp serve).",
    kind: "harness-adapter",
    capabilities: [
      {
        name: HARNESS_ADAPTER_CAPABILITY,
        version: 1,
        methods: [...adapterMethods, "adapter.tui.prepare", "adapter.tui.cleanup", "adapter.models.list", "adapter.session.fileSize", "adapter.usage.read"],
      },
    ],
  },
  activate(context) {
    return serveHarnessAdapter(createTraeAdapter(), context);
  },
};

export default traeAdapterPlugin;
