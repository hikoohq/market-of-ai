import { useId, useState } from "react";
import { Button, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import type { IdentityPublicationSource } from "../../../src/market-identity-publication.js";
import type { McpPublicationDraft, McpPublicationForm as McpForm, McpPublicationInspection } from "../../../src/market-mcp-publication.js";
import type { PublicationTaxonomy } from "../../../src/market-publication.js";
import type { PurposeFieldContext } from "./MarketPurposeField.js";
import { filesystemOptions, PublicationMetadata, PublicationSource, PublicationTextArea, PublicTagsField, SelectField, SubmitForm, TextField, validatePublicationSlugField } from "./MarketPublicationForms.js";

type Source = McpForm["source"];
type Carrier = NonNullable<Source["carrier"]>;
const originLabels = (en: boolean) => ({
  remote: en ? "Public HTTPS" : "公开 HTTPS",
  npm: "npm",
  pypi: "PyPI",
  github: "GitHub",
  "mcp-registry": "MCP Registry",
});
const sourceHints = (en: boolean) => ({
  remote: "https://mcp.example.com/v1/mcp",
  npm: "@scope/package@1.0.0",
  pypi: "package==1.0.0",
  github: "https://github.com/owner/repo",
  "mcp-registry": en ? "Server name or name@version" : "服务器名或 name@version",
});
const carrierName = (carrier: Carrier, en: boolean) => "remote_url" in carrier
  ? `${carrier.remote_type} · ${carrier.remote_url}`
  : `${carrier.package_type ?? (en ? "Package" : "软件包")} · ${carrier.package_identifier}@${carrier.package_version}`;

function Bindings({ rows, stdio, onChange, idPrefix, showErrors, en }: {
  rows: McpForm["bindings"]; stdio: boolean; onChange: (rows: McpForm["bindings"]) => void; idPrefix: string; showErrors: boolean; en: boolean;
}) {
  return <fieldset className="market-pub-subcard"><legend>{stdio ? (en ? "Environment Variables" : "环境变量") : (en ? "HTTP Headers" : "HTTP 请求头")}</legend>
    {rows.map((row, index) => {
      const update = (patch: Partial<typeof row>) => onChange(rows.map((value, i) => i === index ? { ...value, ...patch } : value));
      const rowNameError = showErrors && !row.name.trim()
        ? (stdio
          ? (en ? "Enter an environment variable name." : "请填写环境变量名。")
          : (en ? "Enter a header name." : "请填写请求头名。"))
        : undefined;
      return <div className="market-pub-grid" key={index}>
        <TextField id={`${idPrefix}-binding-${index}`} label={stdio ? (en ? "Env Var Name" : "环境变量名") : (en ? "Header Name" : "请求头名")} value={row.name} required error={rowNameError} reserveMessageSlot onChange={name => update({ name })}/>
        {!row.secret && <TextField label={en ? "Public fixed value" : "公开固定值"} value={row.value} onChange={value => update({ value })}/>}
        <div className="market-actions" style={{ marginTop: 0, alignItems: "center" }}>
          <label className="market-check"><input type="checkbox" checked={row.secret} onChange={event => update({
            secret: event.target.checked, value: "",
          })}/>{en ? "Inject from local encrypted Vault (not public)" : "由本机加密密码箱注入（不公开值）"}</label>
          <Button size="small" variant="quiet" onClick={() => onChange(rows.filter((_, i) => index !== i))}>{en ? "Remove" : "移除"}</Button>
        </div>
      </div>;
    })}
    <div>
      <Button size="small" onClick={() => onChange([...rows, { name: "", value: "", secret: true }])}>
        {stdio ? (en ? "Add env var" : "添加环境变量") : (en ? "Add header" : "添加请求头")}
      </Button>
    </div>
  </fieldset>;
}

export function McpPublicationForm({ draft, sources, taxonomy, signedIn, busy, slugConflict, draftKey, onSelect, onChange, onInspect, onPreview }: {
  draft: McpPublicationDraft; sources: IdentityPublicationSource[]; taxonomy?: PublicationTaxonomy; signedIn: boolean; busy: boolean; slugConflict?: boolean;
  draftKey: string; onSelect: (localId: string) => void; onChange: (form: McpForm) => void; onPreview: () => void;
  onInspect: (source: Omit<Source, "carrier">) => Promise<McpPublicationInspection | undefined>;
}) {
  const en = useUiLocale().startsWith("en");
  const { form } = draft, { source } = form;
  const idPrefix = useId();
  const [showErrors, setShowErrors] = useState(false);
  const nameId = `${idPrefix}-name`;
  const slugId = `${idPrefix}-slug`;
  const slugSummaryId = `${idPrefix}-slug-summary`;
  const versionId = `${idPrefix}-version`;
  const sourceRefId = `${idPrefix}-source-ref`;
  const commandId = `${idPrefix}-command`;
  const urlId = `${idPrefix}-url`;
  const [checked, setChecked] = useState<McpPublicationInspection>();
  const edit = (patch: Partial<McpForm>) => onChange({ ...form, ...patch });
  const stdio = form.transport === "stdio";
  const carriers = checked?.source.reference === source.reference ? checked.carriers ?? [] : source.carrier ? [source.carrier] : [];
  const selectedCarrier = source.carrier && carrierName(source.carrier, en);
  const carrierIndex = carriers.findIndex(row => carrierName(row, en) === selectedCarrier);
  function useSource(next: Source) {
    const carrier = next.carrier;
    let { transport, url, bindings } = form;
    if (carrier && "remote_url" in carrier) {
      url = carrier.remote_url;
      transport = carrier.remote_type === "sse" ? "sse" : "http";
    } else if (next.origin === "remote") {
      url = next.reference;
      if (stdio) transport = "http";
    } else if (carrier || next.origin !== "mcp-registry") transport = "stdio";
    if (stdio !== (transport === "stdio")) bindings = [];
    edit({ source: next, transport, url, bindings });
  }
  async function inspect() {
    const result = await onInspect({ origin: source.origin, reference: source.reference });
    setChecked(result);
    if (result?.source.reference) useSource({ origin: source.origin, reference: result.source.reference });
  }
  const selectedSource = sources.find(s => s.id === draft.localId);
  const tagList = form.tags ? form.tags.split(/[,，]/).map(s => s.trim()).filter(Boolean) : [];
  const hasLicense = Boolean(form.license || taxonomy?.allowedLicenses.length);
  const purpose: PurposeFieldContext = {
    draftKey,
    formVersion: form,
    strictLength: false,
    label: en ? "Summary (what you can delegate to it)" : "摘要（你可以交给它什么）",
    publicTemplate: {
      type: "mcp",
      name: form.name,
      categories: form.categories,
      tags: tagList,
      transport: form.transport,
      reference: source.reference,
      summary: form.summary,
    },
  };
  const ready = signedIn && hasLicense && form.categories.length > 0 && !!form.summary.trim() &&
    (source.origin !== "mcp-registry" || !!source.carrier);
  const sourceRefError = showErrors && !source.reference.trim() ? (en ? "Enter a package name or service URL." : "请填写包名或服务地址。") : undefined;
  const commandError = showErrors && stdio && !form.command.trim() ? (en ? "Enter an executable command." : "请填写可执行命令。") : undefined;
  const urlError = showErrors && !stdio && !form.url.trim() ? (en ? "Enter an endpoint URL." : "请填写服务地址 URL。") : undefined;
  return <SubmitForm
    busy={busy}
    signedIn={signedIn}
    ready={ready}
    validateBeforePreview={() => {
      setShowErrors(true);
      if (!form.name.trim()) return { fieldId: nameId, message: en ? "Please enter a name." : "请填写名称。" };
      if (!form.version.trim()) return { fieldId: versionId, message: en ? "Please enter a version." : "请填写版本号。" };
      const slugIssue = validatePublicationSlugField(form.slug, { slugId, slugSummaryId, slugConflict }, en);
      if (slugIssue) return slugIssue;
      if (!source.reference.trim()) return { fieldId: sourceRefId, message: en ? "Enter a package name or service URL." : "请填写包名或服务地址。" };
      if (stdio && !form.command.trim()) return { fieldId: commandId, message: en ? "Enter an executable command." : "请填写可执行命令。" };
      if (!stdio && !form.url.trim()) return { fieldId: urlId, message: en ? "Enter an endpoint URL." : "请填写服务地址 URL。" };
      for (let i = 0; i < form.bindings.length; i += 1) {
        if (!form.bindings[i].name.trim()) {
          return {
            fieldId: `${idPrefix}-binding-${i}`,
            message: stdio
              ? (en ? `Enter environment variable #${i + 1} name.` : `请填写第 ${i + 1} 项环境变量名。`)
              : (en ? `Enter header #${i + 1} name.` : `请填写第 ${i + 1} 项请求头名。`),
          };
        }
      }
      return null;
    }}
    onPreview={onPreview}
  >
    <fieldset className="market-pub-card" disabled={busy}><legend>{en ? "Content to Publish" : "发布内容"}</legend>
      <PublicationSource label={en ? "Select local MCP" : "选择本机 MCP"} disabled={busy} localId={draft.localId} sources={sources} onSelect={localId => { setChecked(undefined); onSelect(localId); }}/>
      <PublicationMetadata value={form} taxonomy={taxonomy} onChange={edit} disabled={busy} slugConflict={slugConflict} purpose={purpose}
        nameId={nameId} slugId={slugId} slugSummaryId={slugSummaryId} showErrors={showErrors} draftKey={draftKey} fallbackPrefix="mcp"
        extraRow={<TextField id={versionId} label={en ? "Version" : "版本"} required reserveMessageSlot error={showErrors && !form.version.trim() ? (en ? "Please enter a version." : "请填写版本号。") : undefined} value={form.version} onChange={version => edit({ version })}/>}/>
    </fieldset>
    <fieldset className="market-pub-card" disabled={busy}><legend>{en ? "Public Source" : "公开来源"}</legend>
      <div className="market-pub-grid">
        <SelectField label={en ? "Source type" : "来源类型"} disabled={busy} value={source.origin}
          options={Object.entries(originLabels(en)).map(([value, label]) => ({ value, label }))}
          onChange={origin => {
            setChecked(undefined);
            edit({ source: { origin: origin as Source["origin"], reference: "" } });
          }}/>
        <TextField id={sourceRefId} label={en ? "Package or Endpoint" : "包名或服务地址"} required error={sourceRefError} reserveMessageSlot value={source.reference} placeholder={sourceHints(en)[source.origin]} onChange={reference => {
          setChecked(undefined);
          edit({ source: { origin: source.origin, reference } });
        }}/>
      </div>
      <div className="market-actions" style={{ marginTop: 0 }}>
        <Button size="small" disabled={!signedIn || !source.reference.trim()} onClick={() => void inspect()}>{en ? "Inspect Source" : "检查来源"}</Button>
        {checked?.source.reference && (
          <span className="market-field-note" role="status">
            {en ? `Inspected · ${checked.source.reference}` : `已读取来源 · ${checked.source.reference}`}
          </span>
        )}
      </div>
      {checked?.records && <SelectField label={en ? "Registry Version" : "Registry 版本"} disabled={busy} value=""
        options={[{ value: "", label: en ? "Pick a version to inspect runtime" : "选择版本后检查运行方式", disabled: true }, ...checked.records.map(row => {
          const value = `${row.name}@${row.version}`;
          return { value, label: row.title ? row.title + " · " + value : value };
        })]} onChange={reference => edit({ source: { origin: source.origin, reference } })}/>}
      {!!carriers.length && <SelectField label={en ? "Runtime" : "运行方式"} disabled={busy} value={carrierIndex < 0 ? "" : String(carrierIndex)}
        options={[{ value: "", label: en ? "Choose runtime" : "选择运行方式", disabled: true },
          ...carriers.map((carrier, index) => ({ value: String(index), label: carrierName(carrier, en) }))]}
        onChange={index => useSource({ ...source, carrier: carriers[Number(index)] })}/>}
    </fieldset>
    <fieldset className="market-pub-card" disabled={busy}><legend>{en ? "Connection" : "连接配置"}</legend>
      <div className="market-pub-grid">
        <SelectField label={en ? "Transport" : "连接方式"} disabled={busy} value={form.transport}
          options={[
            { value: "http", label: en ? "Remote HTTP (Streamable HTTP)" : "远程服务（HTTP）" },
            { value: "sse", label: en ? "Remote SSE Stream" : "远程推送流（SSE）" },
            { value: "stdio", label: en ? "Local Command (stdio)" : "本机命令运行（stdio）" },
          ]}
          onChange={value => {
            const transport = value as McpForm["transport"];
            edit({ transport, bindings: stdio === (transport === "stdio") ? form.bindings : [] });
          }}/>
        {stdio ? (
          <TextField id={commandId} label={en ? "Executable Command" : "可执行命令"} required error={commandError} reserveMessageSlot value={form.command} placeholder={en ? "e.g. npx" : "例如 npx"} onChange={command => edit({ command })}/>
        ) : (
          <TextField id={urlId} label={en ? "Endpoint URL" : "服务地址 URL"} required error={urlError} reserveMessageSlot value={form.url} onChange={url => edit({ url })}/>
        )}
      </div>
      {stdio && <>
        <PublicationTextArea label={en ? "Arguments (one per line)" : "启动参数（每行一个）"} value={form.args} onChange={args => edit({ args })}/>
        <TextField label={en ? "Working Directory" : "工作目录"} value={form.cwd} placeholder="${WORKSPACE_DIR}" onChange={cwd => edit({ cwd })}/>
      </>}
      <Bindings rows={form.bindings} stdio={stdio} idPrefix={idPrefix} showErrors={showErrors} en={en} onChange={bindings => edit({ bindings })}/>
      <PublicTagsField values={tagList} userTags={selectedSource?.userTags} disabled={busy}
        onChange={next => edit({ tags: next.join(", ") })}/>
    </fieldset>
    <fieldset className="market-pub-card" disabled={busy}><legend>{en ? "Public Permission Declaration" : "公开权限声明"}</legend>
      <p className="market-field-note">
        {stdio
          ? (en ? "This recipe executes a local launch command and accesses the network." : "此配方会执行启动命令并访问网络。")
          : (en ? "This recipe accesses the network." : "此配方会访问网络。")}
      </p>
      {stdio && <div className="market-pub-grid">
        <SelectField label={en ? "Filesystem" : "文件系统"} disabled={busy} value={form.filesystem} options={filesystemOptions(en)}
          onChange={filesystem => edit({ filesystem: filesystem as McpForm["filesystem"] })}/>
        {form.filesystem !== "none" && <SelectField label={en ? "File access" : "文件访问"} disabled={busy} value={form.filesystemAccess}
          options={[{ value: "read-only", label: en ? "Read-only" : "只读" }, { value: "read-write", label: en ? "Read-write" : "读写" }]}
          onChange={filesystemAccess => edit({ filesystemAccess: filesystemAccess as McpForm["filesystemAccess"] })}/>}
      </div>}
    </fieldset>
  </SubmitForm>;
}
