import { useEffect, useState } from "react";
import { Button, usePaperToast } from "@hikoo-core/ai-weaver-ui/react";
import { errorText } from "../identity-model.js";

export function MarketContributionOutput({ localId, output }: { localId: string; output: string }) {
  const toast = usePaperToast();
  const [download, setDownload] = useState("");
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    setCopied(false);
    const url = URL.createObjectURL(new Blob([output], { type: "application/json" }));
    setDownload(url);
    return () => URL.revokeObjectURL(url);
  }, [output]);

  return <section className="market-skill-hunk">
    <h3>导出内容</h3>
    <textarea className="sp-input market-skill-editor" aria-label="选中改动的 JSON" readOnly value={output}/>
    <div className="market-actions">
      {download && <a href={download} download={localId + "-market-contribution.json"}>下载 JSON</a>}
      {navigator.clipboard && <Button size="small" onClick={() => void navigator.clipboard.writeText(output)
        .then(() => {
          setCopied(true);
          toast.push({ tone: "ok", text: "已复制 JSON 到剪贴板。" });
        })
        .catch(failure => toast.push({ tone: "error", text: errorText(failure) }))}>{copied ? "已复制" : "复制 JSON"}</Button>}
    </div>
  </section>;
}
