import { useCallback, useEffect, useRef, useState } from "react";
import { MARKET_CATALOG_REFRESHED_EVENT } from "@hikoo-core/ai-law-contracts";
import { usePaperToast, useUiBridge, useUiEvent } from "@hikoo-core/ai-weaver-ui/react";
import type { MarketAdoptedView } from "@hikoo-plugins/system-shared/browser";
import { errorText } from "./identity-model.js";

const empty: MarketAdoptedView = { copies: [] };

export function useMarketAdopted() {
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const [view, setView] = useState(empty);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const sequence = useRef(0);
  const loadedRef = useRef(false);
  const shellVisibleRef = useRef(
    typeof document === "undefined" || document.documentElement.dataset.spViewHidden !== "true",
  );
  const documentHiddenRef = useRef(typeof document !== "undefined" && document.hidden === true);
  const dirtyWhileHiddenRef = useRef(false);

  const isVisible = () => shellVisibleRef.current && !documentHiddenRef.current;

  const reload = useCallback(async (refresh: boolean) => {
    if (!bridge) return;
    dirtyWhileHiddenRef.current = false;
    const current = ++sequence.current;
    setLoading(true);
    if (!loadedRef.current) setError("");
    try {
      const next = await bridge.invoke<MarketAdoptedView>("market.adopted.list", { refresh });
      if (current === sequence.current) {
        loadedRef.current = true;
        setError("");
        setView(next);
      }
    } catch (failure) {
      if (current === sequence.current) {
        const msg = errorText(failure);
        if (loadedRef.current) {
          toast.push({ tone: "error", text: msg });
        } else {
          setError(msg);
        }
      }
    } finally {
      if (current === sequence.current) setLoading(false);
    }
  }, [bridge, toast]);

  const flushDirtyIfVisible = useCallback((forceVisible = false) => {
    if ((!forceVisible && !isVisible()) || !dirtyWhileHiddenRef.current) return;
    dirtyWhileHiddenRef.current = false;
    void reload(false);
  }, [reload]);

  useEffect(() => {
    void reload(false);
    return () => { sequence.current++; };
  }, [reload]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibilityChange = () => {
      documentHiddenRef.current = document.hidden === true;
      if (!documentHiddenRef.current) flushDirtyIfVisible();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [flushDirtyIfVisible]);

  useUiEvent<{ visible?: boolean }>("shell.visibility", (payload) => {
    if (typeof payload?.visible !== "boolean") return;
    shellVisibleRef.current = payload.visible;
    if (payload.visible) flushDirtyIfVisible(true);
  });

  useUiEvent("opendata.changed", () => {
    if (!isVisible()) {
      dirtyWhileHiddenRef.current = true;
      return;
    }
    void reload(false);
  });

  useUiEvent(MARKET_CATALOG_REFRESHED_EVENT, () => {
    if (!isVisible()) {
      dirtyWhileHiddenRef.current = true;
      return;
    }
    void reload(false);
  });

  useUiEvent("throne.reconnected", () => {
    if (!isVisible()) {
      dirtyWhileHiddenRef.current = true;
      return;
    }
    void reload(false);
  });

  return { ...view, error, loading, reload };
}
