import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isVortexError } from "@hikoo-core/ai-law-contracts";
import { useUiBridge, useUiEvent } from "@hikoo-core/ai-weaver-ui/react";
import { errorText } from "./identity-model.js";
import {
  isPluginErrorState,
  type PluginInventory,
  type ShellToolEntry,
} from "./plugin-inventory.js";

export interface UsePluginInventoryResult {
  inventory?: PluginInventory;
  tools: ShellToolEntry[];
  loading: boolean;
  loaded: boolean;
  error: string;
  managementAvailable: boolean;
  errorCount: number;
  installedPluginCount: number;
  reload: () => Promise<void>;
}

function readErrorCode(failure: unknown): string | undefined {
  if (isVortexError(failure)) return failure.code;
  if (failure && typeof failure === "object") {
    const rec = failure as { code?: unknown; vortexCode?: unknown; data?: { vortexCode?: unknown; code?: unknown } };
    if (typeof rec.vortexCode === "string") return rec.vortexCode;
    if (typeof rec.code === "string") return rec.code;
    if (typeof rec.data?.vortexCode === "string") return rec.data.vortexCode;
    if (typeof rec.data?.code === "string") return rec.data.code;
  }
  return undefined;
}

export function isManagementDeniedError(failure: unknown): boolean {
  const code = readErrorCode(failure);
  return code === "FORBIDDEN" || code === "NOT_SUPPORTED";
}

export function usePluginInventory(
  onChanged?: () => void,
  onVisibilityRestored?: () => void,
): UsePluginInventoryResult {
  const bridge = useUiBridge();
  const [inventory, setInventory] = useState<PluginInventory>();
  const [tools, setTools] = useState<ShellToolEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [managementAvailable, setManagementAvailable] = useState(true);
  const seqRef = useRef(0);
  const visibleRef = useRef(typeof document === "undefined" ? true : document.visibilityState !== "hidden");
  const deferredForbiddenRef = useRef(false);
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const onVisibilityRestoredRef = useRef(onVisibilityRestored);
  onVisibilityRestoredRef.current = onVisibilityRestored;

  const reload = useCallback(async () => {
    if (!bridge) {
      setManagementAvailable(false);
      setLoaded(true);
      return;
    }
    const seq = ++seqRef.current;
    setLoading(true);
    try {
      const [nextInventory, nextTools] = await Promise.all([
        bridge.invoke<PluginInventory>("throne.plugins.inventory", {}),
        bridge.invoke<ShellToolEntry[]>("shell.listTools", {}).catch(() => [] as ShellToolEntry[]),
      ]);
      if (seq !== seqRef.current) return;
      if (nextInventory && Array.isArray(nextInventory.plugins)) {
        deferredForbiddenRef.current = false;
        setInventory(nextInventory);
        setTools(Array.isArray(nextTools) ? nextTools : []);
        setManagementAvailable(true);
        setError("");
      } else {
        setManagementAvailable(false);
      }
      setLoaded(true);
    } catch (failure) {
      if (seq !== seqRef.current) return;
      if (isManagementDeniedError(failure)) {
        // Hidden/transitioning embedded webContents briefly fail host visibility checks; retry silently when visible.
        if (!visibleRef.current) {
          deferredForbiddenRef.current = true;
          setError("");
        } else {
          deferredForbiddenRef.current = true;
          setManagementAvailable(false);
          setError("");
        }
      } else {
        setError(errorText(failure));
      }
      setLoaded(true);
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [bridge]);

  useEffect(() => {
    void reload();
    return () => {
      seqRef.current += 1;
    };
  }, [reload]);

  useUiEvent<{ visible?: boolean }>("shell.visibility", (payload) => {
    if (typeof payload?.visible !== "boolean") return;
    const wasVisible = visibleRef.current;
    visibleRef.current = payload.visible;
    if (payload.visible && (!wasVisible || deferredForbiddenRef.current)) {
      deferredForbiddenRef.current = false;
      void reload();
      onVisibilityRestoredRef.current?.();
    }
  });

  useUiEvent("shell.plugins.changed", () => {
    void reload();
    onChangedRef.current?.();
  });

  const installedPluginCount = useMemo(
    () => (inventory?.plugins ?? []).filter((plugin) => plugin.source !== "available").length,
    [inventory],
  );

  const errorCount = useMemo(
    () => (inventory?.plugins ?? []).filter((plugin) => plugin.source !== "available" && isPluginErrorState(plugin)).length,
    [inventory],
  );

  return {
    inventory,
    tools,
    loading,
    loaded,
    error,
    managementAvailable,
    errorCount,
    installedPluginCount,
    reload,
  };
}
