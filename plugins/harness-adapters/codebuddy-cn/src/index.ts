import { createRequire } from "node:module";
import { HARNESS_ADAPTER_CAPABILITY, PLUGIN_MANIFEST_VERSION, PLUGIN_PROTOCOL_MAJOR, registerErrorRefs, type PluginModule } from "@hikoo-core/ai-law-contracts";
import { adapterMethods, serveHarnessAdapter } from "@hikoo-core/ai-tide-core/adapter";
import { createCodebuddyVariantAdapter } from "@hikoo-ext/cli-vendor-core/codebuddy";
import { PLUGIN_ERROR_REGISTRY } from "./error-registry.js";

export { isSupportedCodebuddyHelp, isSupportedCodebuddyVersion, parseCodebuddyVersion } from "@hikoo-ext/cli-vendor-core/codebuddy";
export const CODEBUDDY_TARGET_ID = "codebuddy-cn-cli" as const;
registerErrorRefs(PLUGIN_ERROR_REGISTRY);

export function createCodebuddyAdapter() {
  return createCodebuddyVariantAdapter({
    targetId: CODEBUDDY_TARGET_ID, displayName: "CodeBuddy Code CN", internal: true,
  });
}

export const codebuddyAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.codebuddy-cn",
    name: "CodeBuddy Code CN Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Tencent CodeBuddy Code CN CLI via ACP stdio.",
    kind: "harness-adapter",
    capabilities: [
      {
        name: HARNESS_ADAPTER_CAPABILITY,
        version: 1,
        methods: [...adapterMethods, "adapter.tui.prepare", "adapter.tui.cleanup", "adapter.models.list", "adapter.usage.read", "adapter.gateway.configure", "adapter.session.fileSize"],
      },
    ],
  },
  activate(context) {
    return serveHarnessAdapter(createCodebuddyAdapter(), context);
  },
};

export default codebuddyAdapterPlugin;
