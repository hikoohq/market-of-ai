import { useEffect, useState } from "react";
import { Button, usePaperToast, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { errorText } from "../identity-model.js";

export function MarketContributionOutput({ localId, output }: { localId: string; output: string }) {
  const toast = usePaperToast();
  const en = useUiLocale().startsWith("en");
  const [download, setDownload] = useState("");
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    setCopied(false);
    const url = URL.createObjectURL(new Blob([output], { type: "application/json" }));
    setDownload(url);
    return () => URL.revokeObjectURL(url);
  }, [output]);

  return <section className="market-skill-hunk">
    <h3>{en ? "Exported content" : "导出内容"}</h3>
    <textarea className="sp-input market-skill-editor" aria-label={en ? "Selected changes JSON" : "选中改动的 JSON"} readOnly value={output}/>
    <div className="market-actions">
      {download && <a href={download} download={localId + "-market-contribution.json"}>{en ? "Download JSON" : "下载 JSON"}</a>}
      {navigator.clipboard && <Button size="small" onClick={() => void navigator.clipboard.writeText(output)
        .then(() => {
          setCopied(true);
          toast.push({ tone: "ok", text: en ? "Copied JSON to clipboard." : "已复制 JSON 到剪贴板。" });
        })
        .catch(failure => toast.push({ tone: "error", text: errorText(failure) }))}>{copied ? (en ? "Copied" : "已复制") : (en ? "Copy JSON" : "复制 JSON")}</Button>}
    </div>
  </section>;
}
