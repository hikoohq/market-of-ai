import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Button, Field, usePaperToast, useUiBridge, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import type { publishedPurpose } from "@hikoo-plugins/system-shared/browser";
import type { MarketPin } from "@hikoo-plugins/system-shared/browser";
import type { PublicPurposeTemplate } from "../../../src/market-purpose-prompt.js";
import { PURPOSE_LABEL, PURPOSE_LENGTH_HINT, templatePurpose } from "@hikoo-plugins/system-shared/browser";

type Published = NonNullable<ReturnType<typeof publishedPurpose>>;
type Run = { requestId: number; operationId: string; draftKey: string; baselineEditEpoch: number };
let nextRequestId = 0;

export interface PurposeFieldContext {
  draftKey: string;
  formVersion: object;
  publicTemplate: PublicPurposeTemplate;
  publishedPin?: MarketPin;
  strictLength?: boolean;
  label?: string;
}

export function MarketPurposeField({ draftKey, formVersion, publicTemplate, publishedPin, strictLength = true, label, value, onChange }: PurposeFieldContext & {
  value: string; onChange: (value: string) => void;
}) {
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const en = useUiLocale().startsWith("en");
  const resolvedLabel = label ?? (en ? "What you can delegate to it" : PURPOSE_LABEL);
  const fieldId = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const scope = useRef({ draftKey, formVersion, epoch: 0 });
  const active = useRef<Run | undefined>(undefined);
  const open = useRef(true);
  const viewRequest = useRef(0);
  const [available, setAvailable] = useState<boolean>();
  const [generating, setGenerating] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [suggestion, setSuggestion] = useState("");
  const [showDraft, setShowDraft] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [published, setPublished] = useState<Published>();
  const [publishedLoading, setPublishedLoading] = useState(false);
  const purpose = templatePurpose(value);
  const lengthInvalid = strictLength ? !purpose.valid : purpose.count > 240;
  const issue = attempted && purpose.count === 0
    ? (en ? "Enter a purpose summary before previewing the market card." : "请先填写用途说明，再预览市场详情效果。")
    : purpose.count > 0 && lengthInvalid
      ? (en ? "Use 24–240 characters describing concrete tasks and verifiable outcomes." : PURPOSE_LENGTH_HINT)
      : "";

  useLayoutEffect(() => {
    if (scope.current.formVersion === formVersion && scope.current.draftKey === draftKey) return;
    scope.current = { draftKey, formVersion, epoch: scope.current.epoch + 1 };
    setSuggestion("");
  }, [draftKey, formVersion]);

  useLayoutEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
      viewRequest.current++;
      const pending = active.current;
      active.current = undefined;
      if (pending) void bridge?.invoke("market.publication.cancelPurpose", { operationId: pending.operationId }).catch(() => {});
    };
  }, [bridge, draftKey]);

  useEffect(() => {
    let live = true;
    if (bridge) void bridge.invoke<{ available: boolean }>("market.publication.purposeStatus").then(
      result => { if (live) setAvailable(result.available === true); },
      () => { if (live) setAvailable(false); },
    );
    else setAvailable(false);
    return () => { live = false; };
  }, [bridge]);

  function edit(text: string) {
    scope.current.epoch++;
    setSuggestion("");
    onChange(text);
  }

  async function generate() {
    if (!bridge || !available || active.current || cancelling) return;
    const request: Run = { requestId: ++nextRequestId, operationId: crypto.randomUUID(),
      draftKey, baselineEditEpoch: scope.current.epoch };
    active.current = request;
    setGenerating(true);
    setSuggestion("");
    try {
      const result = await bridge.invoke<{ requestId: number; text: string }>("market.publication.summarizePurpose", {
        operationId: request.operationId, requestId: request.requestId, publicTemplate,
      });
      if (active.current !== request || result.requestId !== request.requestId || scope.current.draftKey !== request.draftKey) return;
      if (scope.current.epoch !== request.baselineEditEpoch) {
        toast.push({
          tone: "info",
          text: en ? "Draft was edited while summarizing; your text was kept." : "起草期间已有编辑，已保留你的手稿。",
        });
      } else {
        setSuggestion(result.text);
      }
    } catch (error) {
      if (active.current === request) {
        const details = (error as { details?: { code?: string } } | null)?.details;
        if (details?.code === "TOOL_FREE_SUMMARIZER_UNAVAILABLE") setAvailable(false);
        else toast.push({
          tone: "error",
          text: details?.code === "PUBLICATION_PURPOSE_PRIVATE_INPUT"
            ? (en ? "Remove local paths or credentials from public fields first; your draft was kept." : "请先从公开字段移除本机路径或凭据，手稿已保留。")
            : (en ? "Could not finish summarizing; your draft was kept." : "起草未完成，手稿已保留。"),
        });
      }
    } finally {
      if (active.current === request) {
        active.current = undefined;
        setGenerating(false);
      }
    }
  }

  async function cancel() {
    const request = active.current;
    if (!bridge || !request) return;
    active.current = undefined;
    setGenerating(false);
    setCancelling(true);
    const receipt = await bridge.invoke<{ closed: boolean }>("market.publication.cancelPurpose", { operationId: request.operationId })
      .catch(() => ({ closed: false }));
    if (open.current && scope.current.draftKey === request.draftKey) {
      toast.push({
        tone: "info",
        text: receipt.closed
          ? (en ? "Summarization cancelled; your draft was kept." : "已取消起草，手稿已保留。")
          : (en ? "Stopped waiting for result; your draft was kept." : "已停止接收结果，宿主尚未确认关闭。手稿已保留。"),
      });
      setCancelling(false);
    }
  }

  async function readPublished() {
    if (!bridge || !publishedPin) return;
    const sequence = ++viewRequest.current;
    setPublishedLoading(true);
    try {
      const result = await bridge.invoke<Published>("market.publication.publishedPurpose", { ...publishedPin });
      if (sequence === viewRequest.current && result.commit === publishedPin.commit) setPublished(result);
    } catch {
      if (sequence === viewRequest.current) {
        toast.push({ tone: "error", text: en ? "Could not read back the published version." : "无法读回这份封存版本。" });
      }
    } finally {
      if (sequence === viewRequest.current) setPublishedLoading(false);
    }
  }

  function closePreview() {
    viewRequest.current++;
    setPublishedLoading(false);
    setPublished(undefined);
    setShowDraft(false);
  }

  return <div className="market-purpose-field">
    {showDraft ? <section className="market-purpose-preview" aria-label={published ? (en ? "Published text" : "已发行原文") : (en ? "Author draft preview (unpublished)" : "作者草稿预览（未发布）")}>
      <h3>{published ? (en ? `Published text (${published.commit.slice(0, 8)})` : "已发行原文（" + published.commit.slice(0, 8) + "）") : (en ? "Author draft preview (unpublished)" : "作者草稿预览（未发布）")}</h3>
      <p className="market-purpose-label">{resolvedLabel}</p>
      <p className="market-purpose-text">{published?.summary ?? purpose.text}</p>
      {published && <details><summary>{en ? `View ${published.fileName} source · ${published.bytes} B` : `查看 ${published.fileName} 原件 · ${published.bytes} B`}</summary><pre>{published.source}</pre></details>}
      <div className="market-actions">
        {published ? <Button size="small" onClick={() => setPublished(undefined)}>{en ? "Back to draft" : "返回作者草稿"}</Button>
          : publishedPin && <Button size="small" busy={publishedLoading} disabled={publishedLoading} onClick={() => void readPublished()}>{en ? "View published version" : "看已发行版本"}</Button>}
        <Button size="small" variant="quiet" onClick={closePreview}>{en ? "Back to editing" : "返回编辑"}</Button>
      </div>
    </section> : <>
      <Field
        label={resolvedLabel}
        htmlFor={fieldId}
        required
        error={issue || undefined}
        reserveMessageSlot
        messageId={fieldId + "-msg"}
        hint={
          strictLength
            ? (en
              ? "Describe the tasks it handles and verifiable outcomes (24–110 chars recommended; model names alone do not explain purpose)."
              : "写清适合交给它的任务和可核对的结果。建议 24–110 字，模型名本身说明不了用途。")
            : (en
              ? "Explain what scenarios this solves so users can understand it at a glance on Market cards (24–110 chars recommended)."
              : "写清它适合解决什么场景和用法，方便他人在市场卡片一眼看懂（建议 24–110 字）。")
        }
      >
        <textarea id={fieldId} ref={field} rows={4} className="sp-input" value={value} onChange={event => edit(event.target.value)}
          aria-invalid={!!issue} aria-describedby={fieldId + "-msg"}
          placeholder={en ? "Describe the tasks it solves and verifiable results it produces." : "写清它适合解决什么任务、能带来什么可核对的结果。"}/>
      </Field>
      <div className="market-purpose-hint">
        <span className={issue ? "market-purpose-count market-purpose-count--error" : "market-purpose-count"}>
          {en ? `${purpose.count} / 240 chars` : `${purpose.count} / 240 字`}
        </span>
      </div>
      <div className="market-actions market-purpose-actions">
        {available && !generating && (
          <Button type="button" size="small" className="market-ai-btn" disabled={cancelling} onClick={() => void generate()}>
            {en ? "✦ Summarize with AI" : "✦ AI 帮我总结"}
          </Button>
        )}
        {generating && (
          <Button type="button" size="small" className="market-ai-btn" busy onClick={() => void cancel()}>
            {en ? "Summarizing… (Click to cancel)" : "正在总结…（点此取消）"}
          </Button>
        )}
        <Button type="button" size="small" onClick={() => {
          setAttempted(true);
          if (purpose.count) setShowDraft(true);
          else {
            toast.push({
              tone: "error",
              text: en ? "Enter a purpose summary before previewing the market card." : "请先填写用途说明，再预览市场详情效果。",
            });
            field.current?.focus();
          }
        }}>{en ? "Preview market card" : "预览市场卡片效果"}</Button>
      </div>
      {available === false && (
        <p className="market-purpose-hint">
          {en
            ? "Local text-only summarizer is not configured; enter the purpose summary manually."
            : "当前本机未配置受限纯文本总结能力，请直接手动填写用途说明。"}
        </p>
      )}
      {suggestion && <section className="market-purpose-preview" aria-label={en ? "AI Suggestion" : "AI 建议"}>
        <h3>{en ? "AI Suggestion" : "AI 建议"}</h3><p className="market-purpose-text">{suggestion}</p>
        <Button size="small" onClick={() => edit(suggestion)}>{en ? "Use this suggestion" : "采用这段建议"}</Button>
      </section>}
    </>}
  </div>;
}
