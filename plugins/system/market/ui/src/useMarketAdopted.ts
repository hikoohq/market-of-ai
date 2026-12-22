import { useCallback, useEffect, useRef, useState } from "react";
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
  const reload = useCallback(async (refresh: boolean) => {
    if (!bridge) return;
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

  useEffect(() => {
    void reload(false);
    return () => { sequence.current++; };
  }, [reload]);

  useUiEvent("opendata.changed", () => {
    void reload(false);
  });

  return { ...view, error, loading, reload };
}
