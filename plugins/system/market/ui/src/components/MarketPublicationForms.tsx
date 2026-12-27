import { useId, useState, type ComponentProps, type FormEvent, type ReactNode } from "react";
import {
  AvatarBadge,
  Button,
  Field,
  Notice,
  ResourceIdField,
  Select,
  TokenListInput,
  focusFormField,
  resolveAccountEngineName,
  usePaperToast,
  useUiLocale,
  validateHikooIdInput,
} from "@hikoo-core/ai-weaver-ui/react";
import type { IdentityPublicationDraft, IdentityPublicationForm, IdentityPublicationSource } from "../../../src/market-identity-publication.js";
import type { PublicationTaxonomy } from "../../../src/market-publication.js";
import type { SkillPublicationDraft, SkillPublicationForm } from "../../../src/market-skill-publication.js";
import type { SkillContributionDraft } from "../../../src/market-skill-contribution.js";

import type { MarketPin } from "@hikoo-plugins/system-shared/browser";
import { templatePurpose } from "@hikoo-plugins/system-shared/browser";
import {
  MARKET_PUBLICATION_SLUG_OPTS,
  formatOmittedToolKind,
  formatOmittedToolReason,
  summarizeIdentityPublicationTools,
  type IdentityPublicationOmittedTool,
} from "../market-model.js";
import { MarketPurposeField, type PurposeFieldContext } from "./MarketPurposeField.js";

type Metadata = Pick<SkillPublicationForm, "slug" | "name" | "summary" | "license" | "categories">;

export function TextField({ id: customId, label, value, onChange, placeholder, required = false, maxLength, hint, error, reserveMessageSlot }: {
  id?: string; label: string; value: string; onChange: (value: string) => void; placeholder?: string; required?: boolean; maxLength?: number; hint?: string; error?: ReactNode; reserveMessageSlot?: boolean | 1 | 2;
}) {
  const autoId = useId();
  const fieldId = customId ?? autoId;
  return <Field label={label} htmlFor={fieldId} required={required} hint={hint} error={error} reserveMessageSlot={reserveMessageSlot}>
    <input id={fieldId} className="sp-input" maxLength={maxLength} value={value} placeholder={placeholder} aria-invalid={Boolean(error) || undefined} onChange={event => onChange(event.target.value)}/>
  </Field>;
}

export function SelectField({ id: customId, label, required, error, reserveMessageSlot, ...select }: Omit<ComponentProps<typeof Select>, "ariaLabel" | "id"> & {
  id?: string; label: string; required?: boolean; error?: ReactNode; reserveMessageSlot?: boolean | 1 | 2;
}) {
  const autoId = useId();
  const id = customId ?? autoId;
  return <Field label={label} htmlFor={id} required={required} error={error} reserveMessageSlot={reserveMessageSlot}>
    <Select {...select} id={id} ariaLabel={label}/>
  </Field>;
}

export function filesystemOptions(en: boolean) {
  return en
    ? [
        { value: "none", label: "None" },
        { value: "workspace", label: "Workspace" },
        { value: "full", label: "Unrestricted" },
      ]
    : [
        { value: "none", label: "无" },
        { value: "workspace", label: "工作区" },
        { value: "full", label: "不限" },
      ];
}

export function PublicationMetadata({ value, taxonomy, onChange, slugHint, disabled, purpose, extraRow, slugConflict, slugId, slugSummaryId, nameId, showErrors = false, draftKey, fallbackPrefix = "item" }: {
  value: Metadata; taxonomy?: PublicationTaxonomy; onChange: (patch: Partial<Metadata>) => void; slugHint?: string; disabled: boolean;
  purpose?: PurposeFieldContext; extraRow?: ReactNode; slugConflict?: boolean; slugId?: string; slugSummaryId?: string; nameId?: string; showErrors?: boolean; draftKey?: string; fallbackPrefix?: string;
}) {
  const en = useUiLocale().startsWith("en");
  const categories = [...new Set([...(taxonomy?.officialCategories ?? []), ...value.categories])];
  const catId = useId();
  const autoSlugId = useId();
  const autoSlugSummaryId = useId();
  const autoNameId = useId();
  const resolvedSlugId = slugId ?? autoSlugId;
  const resolvedSlugSummaryId = slugSummaryId ?? autoSlugSummaryId;
  const resolvedNameId = nameId ?? autoNameId;
  const slugCheck = validateHikooIdInput(value.slug, { required: true, ...MARKET_PUBLICATION_SLUG_OPTS });
  const slugMissing = !value.slug.trim();
  const [trackedScope, setTrackedScope] = useState(draftKey);
  const [slugDetailsOpen, setSlugDetailsOpen] = useState(() => slugMissing);
  if (trackedScope !== draftKey) {
    setTrackedScope(draftKey);
    setSlugDetailsOpen(slugMissing);
  }
  const nameError = showErrors && !value.name.trim() ? (en ? "Please enter a name." : "请填写名称。") : undefined;
  return <>
    <div className="market-pub-grid">
      <TextField id={resolvedNameId} label={en ? "Name" : "名称"} value={value.name} required error={nameError} reserveMessageSlot onChange={name => onChange({ name })}/>
      {extraRow}
    </div>
    {purpose ? <MarketPurposeField key={purpose.draftKey} {...purpose} value={value.summary} onChange={summary => onChange({ summary })}/>
      : <TextField label={en ? "Summary" : "摘要"} value={value.summary} required reserveMessageSlot error={showErrors && !value.summary.trim() ? (en ? "Please enter a summary." : "请填写摘要。") : undefined} onChange={summary => onChange({ summary })}/>}
    <Field
      label={en ? "Market Categories" : "市场分类"}
      required
      htmlFor={catId}
      hint={en ? "Used for Market catalog browsing (pick at least 1). Does not affect your private local tags." : "仅用于市场分类浏览（至少选 1 项），不影响本机「我的标签」。"}
    >
      <TokenListInput
        id={catId}
        values={value.categories}
        options={categories}
        presets={categories}
        maxQuickPresets={Math.max(16, categories.length)}
        allowCustom={false}
        onChange={next => onChange({ categories: next })}
        placeholder={
          categories.length > 0
            ? (en ? "Select catalog categories (at least 1)…" : "选择货架分类（至少 1 项）…")
            : (en ? "Catalog categories will load after sign-in…" : "登录后可选择货架分类（至少 1 项）…")
        }
        ariaLabel={en ? "Market Categories" : "市场分类"}
        maxItems={16}
        disabled={disabled}
        tone="category"
      />
    </Field>
    <details
      className="market-meta-disclosure"
      open={slugDetailsOpen}
      onToggle={event => setSlugDetailsOpen(event.currentTarget.open)}
    >
      <summary id={resolvedSlugSummaryId}>
        {slugConflict
          ? (en ? `Choose another public resource ID (current: ${value.slug})` : `请更换公开资源 ID（当前：${value.slug}）`)
          : slugMissing
            ? (en ? "Set public resource ID (required)" : "设置公开资源 ID（必填）")
            : !slugCheck.valid
              ? (en ? `Invalid resource ID format (current: ${value.slug})` : `资源 ID 格式无效（当前：${value.slug}）`)
              : (en ? `Advanced: Resource ID · ${value.slug} (click to edit)` : `高级：资源 ID · ${value.slug}（点击修改）`)}
      </summary>
      <div style={{ marginTop: 8 }}>
        <ResourceIdField
          id={resolvedSlugId}
          name="slug"
          label={en ? "Resource ID (globally unique; lowercase letters, digits, hyphens)" : "资源 ID（全局唯一，仅小写字母、数字和连字符）"}
          value={value.slug}
          onChange={slug => onChange({ slug })}
          sourceName={value.name}
          fallbackPrefix={fallbackPrefix}
          minLength={MARKET_PUBLICATION_SLUG_OPTS.minLength}
          allowTrailingHyphen={MARKET_PUBLICATION_SLUG_OPTS.allowTrailingHyphen}
          required
          disabled={disabled}
          showEmptyError={showErrors}
          externalError={
            slugConflict
              ? (en ? "This resource ID is already taken. Enter a new unique ID to publish as a separate template." : "当前资源 ID 已被占用；改成一个新的唯一 ID 即可作为全新模板直接发布。")
              : undefined
          }
          placeholder={slugHint || (en ? "e.g. my-architect-lead" : "例如 my-architect-lead")}
          resetKey={draftKey}
        />
      </div>
    </details>
  </>;
}

export function PublicTagsField({ values, userTags = [], onChange, disabled }: {
  values: string[];
  userTags?: readonly string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
}) {
  const en = useUiLocale().startsWith("en");
  const id = useId();
  const cleanUserTags = [...new Set(userTags.map(t => t.trim()).filter(Boolean))];
  const availableUserTags = cleanUserTags.filter(t => !values.includes(t));
  return (
    <Field
      label={en ? "Public Search Keywords (Optional)" : "公开检索关键词（选填）"}
      htmlFor={id}
      hint={
        availableUserTags.length > 0
          ? (en
              ? "Helps others discover this entry. Private local tags are never included automatically; click below to opt in."
              : "仅供他人搜索；默认不自动带入本机「我的标签」以防泄露私密信息，如需公开可一键点选。")
          : (en
              ? "Helps others discover this entry. Private local tags are never included automatically."
              : "仅供他人搜索；默认不自动带入本机「我的标签」以防泄露私密信息。")
      }
    >
      <TokenListInput
        id={id}
        values={values}
        options={cleanUserTags}
        presets={availableUserTags}
        maxQuickPresets={12}
        allowCustom
        onChange={onChange}
        placeholder={
          availableUserTags.length > 0
            ? (en ? "Type public keywords or click your local tags below…" : "输入公开关键词或点选下方我的标签…")
            : (en ? "Type public search keywords and press Enter…" : "输入公开检索关键词，按回车添加…")
        }
        ariaLabel={en ? "Public Search Keywords" : "公开检索关键词"}
        maxItems={16}
        disabled={disabled}
        tone="category"
      />
    </Field>
  );
}

export function validatePublicationSlugField(
  slug: string,
  ids: { slugId: string; slugSummaryId?: string; slugConflict?: boolean },
  en = false,
): { fieldId: string; message: string } | null {
  const slugCheck = validateHikooIdInput(slug, { required: true, ...MARKET_PUBLICATION_SLUG_OPTS });
  const baseMessage = !slugCheck.valid
    ? slugCheck.message
    : ids.slugConflict
      ? (en ? "This resource ID is already taken. Choose a unique ID." : "当前资源 ID 已被占用，请更换一个新的唯一 ID。")
      : "";
  if (!baseMessage) return null;
  const inputEl = typeof document !== "undefined" ? document.getElementById(ids.slugId) : null;
  const detailsEl = inputEl?.closest("details") ?? null;
  if (detailsEl && !detailsEl.open) {
    return {
      fieldId: ids.slugSummaryId ?? ids.slugId,
      message: en ? `${baseMessage} Expand "Advanced: Resource ID" to edit.` : `${baseMessage} 请展开「高级：资源 ID」修改。`,
    };
  }
  return { fieldId: ids.slugId, message: baseMessage };
}

export function validatePublicationMetadataFields(
  meta: Pick<Metadata, "name" | "slug">,
  ids: { nameId: string; slugId: string; slugSummaryId?: string; slugConflict?: boolean },
  en = false,
): { fieldId: string; message: string } | null {
  if (!meta.name.trim()) {
    return { fieldId: ids.nameId, message: en ? "Please enter a name." : "请填写名称。" };
  }
  return validatePublicationSlugField(meta.slug, ids, en);
}

export function SubmitForm({ children, busy, ready, signedIn = true, onPreview, validateBeforePreview }: {
  children: ReactNode; busy: boolean; ready: boolean; signedIn?: boolean; onPreview: () => void;
  validateBeforePreview?: () => { fieldId?: string; message: string } | null;
}) {
  const toast = usePaperToast();
  const en = useUiLocale().startsWith("en");
  function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !ready) return;
    const issue = validateBeforePreview?.();
    if (issue) {
      toast.push({ tone: "error", text: issue.message });
      if (issue.fieldId) focusFormField(issue.fieldId);
      return;
    }
    onPreview();
  }
  return <form onSubmit={submit} noValidate className="market-pub-form">
    {children}
    <div className="market-pub-footer">
      <p className="market-pub-license-note">
        {!signedIn
          ? (en ? "Sign in with GitHub above to preview redacted files and submit for review." : "请先在上方完成 GitHub 登录，登录后即可预览脱敏送审文件并提交审核。")
          : (en ? "Public releases are submitted to the Market repository under the MIT License by default." : "公开发布将提交至市场公开仓库，默认采用 MIT 开源协议（保留署名，允许他人自由使用与修改）。")}
      </p>
      <Button type="submit" variant="primary" busy={busy} disabled={busy || !ready}>
        {en ? "Preview Redacted Files" : "预览脱敏送审内容"}
      </Button>
    </div>
  </form>;
}

export function SkillContributionForm({ draft, busy, signedIn, edit }: {
  draft: SkillContributionDraft; busy: boolean; signedIn: boolean;
  edit?: { onVersion: (version: string) => void; onPreview: () => void };
}) {
  const en = useUiLocale().startsWith("en");
  const selected = draft.selection;
  if (!selected) {
    return (
      <p>
        {en
          ? "Select changes from a local Skill copy in Market details, then click \"Send selected changes\"."
          : "从市场详情的本机 Skill 副本选取贡献改动，再点「在 Hikoo 回传所选改动」。"}
      </p>
    );
  }
  const selection = <fieldset className="market-pub-card" disabled={busy}>
    <legend>{en ? "Selected Contribution" : "所选贡献"}</legend>
    <p className="market-pin">
      {en ? "Local copy " : "本机副本 "}<code>{selected.local_id}</code> · {en ? "Base " : "封存基线 "}v{selected.base.version}
    </p>
    <p className="market-pin">
      {en ? "Target " : "目标 "}<code>{selected.target.repository}{selected.target.path && "/" + selected.target.path}</code>
    </p>
    <ul>{selected.paths.map(path => <li key={path}><code>{path}</code></li>)}</ul>
    {selected.requiresVersion && (edit
      ? <TextField label={en ? "Suggested new version" : "建议的新版本"} required value={draft.version ?? ""} onChange={edit.onVersion} placeholder={(en ? "Higher than " : "高于 ") + selected.base.version}/>
      : <p className="market-pin">{en ? "Suggested new version " : "建议的新版本 "}<code>{draft.version}</code></p>)}
  </fieldset>;
  return edit
    ? <SubmitForm busy={busy} ready={signedIn && (!selected.requiresVersion || !!draft.version?.trim())} onPreview={edit.onPreview}>{selection}</SubmitForm>
    : selection;
}

export function PublicationSource({ label, localId, sources, onSelect, disabled, placeholder }: {
  label: string; localId?: string; sources: IdentityPublicationSource[]; onSelect: (id: string) => void;
  disabled: boolean; placeholder?: string;
}) {
  const en = useUiLocale().startsWith("en");
  if (!sources.length) return null;
  return <SelectField label={label} disabled={disabled} value={localId ?? ""} onChange={onSelect}
    options={[{ value: "", label: placeholder ?? (en ? "Select local item" : "选择本机内容"), disabled: true },
      ...sources.map(row => ({ value: row.id, label: row.name?.trim() || row.id }))]}/>;
}

export function PublicationTextArea({ id: customId, label, value, onChange, required, error, reserveMessageSlot }: {
  id?: string; label: string; value: string; onChange: (value: string) => void; required?: boolean; error?: ReactNode; reserveMessageSlot?: boolean | 1 | 2;
}) {
  const autoId = useId();
  const fieldId = customId ?? autoId;
  return <Field label={label} htmlFor={fieldId} required={required} error={error} reserveMessageSlot={reserveMessageSlot}>
    <textarea id={fieldId} className="sp-input" rows={3} value={value} aria-invalid={Boolean(error) || undefined} onChange={event => onChange(event.target.value)}/>
  </Field>;
}

export function SkillPublicationForm({ draft, sources = [], taxonomy, busy, signedIn, slugConflict, draftKey, onSelectLocal, onSelect, onChange, onPreview }: {
  draft: SkillPublicationDraft; sources?: IdentityPublicationSource[]; taxonomy?: PublicationTaxonomy; busy: boolean; signedIn: boolean; slugConflict?: boolean;
  draftKey: string; onSelectLocal?: (localId: string) => void; onSelect?: () => void; onChange: (form: SkillPublicationForm) => void; onPreview: () => void;
}) {
  const en = useUiLocale().startsWith("en");
  const { form } = draft;
  const idPrefix = useId();
  const [showErrors, setShowErrors] = useState(false);
  const nameId = `${idPrefix}-name`;
  const slugId = `${idPrefix}-slug`;
  const slugSummaryId = `${idPrefix}-slug-summary`;
  const versionId = `${idPrefix}-version`;
  const edit = (patch: Partial<SkillPublicationForm>) => onChange({ ...form, ...patch });
  const editPermission = (patch: Partial<SkillPublicationForm["permissions"]>) => edit({ permissions: { ...form.permissions, ...patch } });
  const hasLicense = Boolean(form.license || taxonomy?.allowedLicenses.length);
  const purpose: PurposeFieldContext = {
    draftKey,
    formVersion: form,
    strictLength: false,
    label: en ? "Summary (what you can delegate to it)" : "摘要（你可以交给它什么）",
    publicTemplate: {
      type: "skill",
      name: form.name,
      categories: form.categories,
      tags: [],
      summary: form.summary,
      files: draft.selected?.files.map(f => f.path).slice(0, 64) ?? [],
    },
  };
  return <SubmitForm
    busy={busy}
    signedIn={signedIn}
    ready={!!draft.selected && signedIn && hasLicense && form.categories.length > 0 && !!form.summary.trim()}
    validateBeforePreview={() => {
      setShowErrors(true);
      if (!form.name.trim()) return { fieldId: nameId, message: en ? "Please enter a name." : "请填写名称。" };
      if (!form.version.trim()) return { fieldId: versionId, message: en ? "Please enter a version." : "请填写版本号。" };
      return validatePublicationSlugField(form.slug, { slugId, slugSummaryId, slugConflict }, en);
    }}
    onPreview={onPreview}
  >
    <fieldset className="market-pub-card" disabled={busy}>
      <legend>{en ? "Content to Publish" : "发布内容"}</legend>
      {onSelectLocal && (
        <PublicationSource
          label={en ? "Prefill from local Skill" : "从本机 Skill 预填"}
          disabled={busy}
          localId={draft.localId}
          sources={sources}
          onSelect={onSelectLocal}
          placeholder={en ? "Choose an installed Skill…" : "选择本机已安装 Skill…"}
        />
      )}
      <div className="market-actions">
        <Button size="small" disabled={!onSelect} onClick={onSelect}>
          {sources.length
            ? (en ? "Or choose another Skill folder" : "或选择其他 Skill 目录")
            : (en ? "Choose Skill folder" : "选择 Skill 目录")}
        </Button>
        {draft.selected && (
          <span className="market-field-note">
            {draft.selected.directory} · {en ? `${draft.selected.files.length} file(s)` : `${draft.selected.files.length} 个文件`}
          </span>
        )}
      </div>
      {draft.selected && <ul className="market-packages">{draft.selected.files.map(file => {
        const sizeLabel = file.bytes >= 1024 * 1024
          ? `${(file.bytes / (1024 * 1024)).toFixed(1)} MB`
          : file.bytes >= 1024
            ? `${(file.bytes / 1024).toFixed(1)} KB`
            : `${file.bytes} B`;
        return <li key={file.path}>
          <code>{file.path}</code> <small>{sizeLabel}</small>
        </li>;
      })}</ul>}
      <PublicationMetadata value={form} taxonomy={taxonomy} onChange={edit} disabled={busy} slugConflict={slugConflict}
        slugHint={en ? "Matches the name in SKILL.md" : "与 SKILL.md 的 name 一致"}
        nameId={nameId} slugId={slugId} slugSummaryId={slugSummaryId} showErrors={showErrors} draftKey={draftKey} fallbackPrefix="skill"
        purpose={purpose}
        extraRow={<TextField id={versionId} label={en ? "Version" : "版本"} required reserveMessageSlot error={showErrors && !form.version.trim() ? (en ? "Please enter a version." : "请填写版本号。") : undefined} value={form.version} onChange={version => edit({ version })}/>}/>
    </fieldset>
    <fieldset className="market-pub-card" disabled={busy}>
      <legend>{en ? "Public Permission Declaration" : "公开权限声明"}</legend>
      <div className="market-pub-grid">
        <div>
          {(["shell", "network"] as const).map(field => <label className="market-check" key={field}>
            <input type="checkbox" checked={form.permissions[field]} onChange={event => editPermission({ [field]: event.target.checked })}/>
            <span>{field === "shell" ? (en ? "Run shell commands" : "执行 Shell 命令") : (en ? "Network access" : "访问网络")}</span>
          </label>)}
        </div>
        <SelectField label={en ? "Filesystem access" : "文件系统权限"} disabled={busy} value={form.permissions.filesystem} options={filesystemOptions(en)}
          onChange={filesystem => editPermission({ filesystem: filesystem as SkillPublicationForm["permissions"]["filesystem"] })}/>
      </div>
      <TextField
        label={en ? "Required environment variables (optional, space-separated)" : "所需环境变量名（选填，空格分隔）"}
        value={form.permissions.env.join(" ")}
        onChange={value => editPermission({ env: value ? value.split(/[\s,，]+/) : [] })}
      />
    </fieldset>
  </SubmitForm>;
}

export function PublishAvatarField({ avatar, includeAvatar, name, disabled, onToggle, label }: {
  avatar?: string; includeAvatar?: boolean; name?: string; disabled?: boolean; onToggle: (include: boolean) => void; label?: string;
}) {
  const en = useUiLocale().startsWith("en");
  const src = avatar?.trim();
  if (!src) return null;
  const checked = includeAvatar !== false;
  return (
    <div className="sp-field" style={{ display: "flex", alignItems: "center", gap: 12, padding: "8px 10px", border: "1px solid var(--sp-line)", borderRadius: 8, background: "var(--sp-paper-raised)" }}>
      <AvatarBadge src={checked ? src : undefined} name={name || (en ? "Template" : "模板")} size="m" tone="gold" />
      <label className="market-check" style={{ margin: 0, flex: "1 1 0", minWidth: 0 }}>
        <input type="checkbox" disabled={disabled} checked={checked} style={{ flex: "none" }} onChange={e => onToggle(e.target.checked)} />
        <span style={{ overflowWrap: "anywhere" }}>
          {label ?? (en
            ? "Include this avatar publicly (uploaded to a platform-hosted URL on preview; unchecking keeps your local avatar unchanged)"
            : "公开附带此头像（预览送审内容时将上传为平台托管链接；不勾选仅不随模板公开，不影响本机头像）")}
        </span>
      </label>
    </div>
  );
}

export function IdentityPublicationForm({ draft, sources, taxonomy, busy, signedIn, slugConflict, onSelect, onVerifyTools, onChange, onPreview, draftKey, publishedPin }: {
  draft: IdentityPublicationDraft & {
    omittedTools?: readonly IdentityPublicationOmittedTool[];
    toolCatalogUnavailable?: boolean;
  };
  sources: IdentityPublicationSource[]; taxonomy?: PublicationTaxonomy; busy: boolean; signedIn: boolean; slugConflict?: boolean;
  draftKey: string; publishedPin?: MarketPin;
  onSelect: (localId: string) => void; onVerifyTools?: (localId: string) => void; onChange: (form: IdentityPublicationForm) => void; onPreview: () => void;
}) {
  const en = useUiLocale().startsWith("en");
  const { form } = draft;
  const toolsView = summarizeIdentityPublicationTools(draft);
  const idPrefix = useId();
  const [showErrors, setShowErrors] = useState(false);
  const nameId = `${idPrefix}-name`;
  const slugId = `${idPrefix}-slug`;
  const slugSummaryId = `${idPrefix}-slug-summary`;
  const edit = (patch: Partial<IdentityPublicationForm>) => onChange({ ...form, ...patch });
  const targets = taxonomy?.identity_targets ?? [];
  const harnessReady = targets.includes(form.harness);
  const selectedSource = sources.find(s => s.id === draft.localId);
  const hasLicense = Boolean(form.license || taxonomy?.allowedLicenses.length);
  return <SubmitForm
    busy={busy}
    signedIn={signedIn}
    ready={signedIn && harnessReady && templatePurpose(form.summary).valid && hasLicense && form.categories.length > 0}
    validateBeforePreview={() => {
      setShowErrors(true);
      return validatePublicationMetadataFields(form, { nameId, slugId, slugSummaryId, slugConflict }, en);
    }}
    onPreview={onPreview}
  >
    <fieldset className="market-pub-card" disabled={busy}>
      <legend>{en ? "Public Details" : "公开信息"}</legend>
      <PublicationSource
        label={en ? "Prefill from local identity" : "从本机身份预填"}
        disabled={busy}
        placeholder={en ? "Choose an identity" : "选择身份"}
        localId={draft.localId}
        sources={sources}
        onSelect={onSelect}
      />
      <PublicationMetadata value={form} taxonomy={taxonomy} onChange={edit} disabled={busy} slugConflict={slugConflict}
        nameId={nameId} slugId={slugId} slugSummaryId={slugSummaryId} showErrors={showErrors} draftKey={draftKey} fallbackPrefix="identity"
        extraRow={
          <SelectField label={en ? "Compatible Local AI Engine" : "兼容的本机 AI 引擎"} required disabled={busy} value={form.harness} onChange={harness => edit({ harness })}
            options={[{ value: "", label: en ? "Select compatible local AI engine" : "选择兼容的本机 AI 引擎" },
              ...(form.harness && !harnessReady ? [{ value: form.harness, label: resolveAccountEngineName(form.harness), disabled: true }] : []),
              ...targets.map(target => ({ value: target, label: resolveAccountEngineName(target, target) }))]}/>
        }
        purpose={{ draftKey, formVersion: form, publishedPin, publicTemplate: { type: "identity_template", name: form.name,
          categories: form.categories, tags: form.tags, systemPrompt: form.systemPrompt, description: form.summary, tools: (form.tools ?? []).slice(0, 64) } }}/>
      {taxonomy && !targets.length && <p role="status">{en ? "The Market engine catalog is not ready yet." : "市场的引擎目录尚未就绪。"}</p>}
      <PublishAvatarField avatar={form.avatar} includeAvatar={form.includeAvatar} name={form.name || form.slug} disabled={busy}
        onToggle={includeAvatar => edit({ includeAvatar })}/>
      <div className="market-pub-grid">
        <TextField label={en ? "Recommended model (optional)" : "推荐模型（选填）"} value={form.model ?? ""} placeholder={en ? "e.g. gpt-5.4 / claude-sonnet-4-6" : "例如 gpt-5.4 / claude-sonnet-4-6"}
          onChange={model => edit({ model })}/>
        <SelectField label={en ? "Recommended reasoning effort (optional)" : "推荐推理强度（选填）"} disabled={busy} value={form.reasoningEffort ?? ""}
          onChange={reasoningEffort => edit({ reasoningEffort: reasoningEffort || undefined })}
          options={[
            { value: "", label: en ? "Engine default" : "跟随引擎默认" },
            { value: "low", label: en ? "low (light)" : "low（轻量）" },
            { value: "medium", label: en ? "medium (balanced)" : "medium（均衡）" },
            { value: "high", label: en ? "high (deep)" : "high（深度）" },
            { value: "max", label: en ? "max (maximum)" : "max（最高）" },
          ]}/>
      </div>
      {toolsView.visible && (
        <div className="sp-field market-pub-tools-section">
          <span className="sp-field-label">
            {en ? "Public tool dependencies" : "附带的公开工具依赖"}
          </span>
          {toolsView.included.length > 0 ? (
            <>
              <p className="market-field-note market-pub-tools-hint">
                {en
                  ? "Only verified public Market Skills / MCPs will be published; click × to remove any you do not want to include."
                  : "以下已核验的公开 Skill / MCP 将随身份模板发布；点击 × 可按需移除不公开的依赖。"}
              </p>
              <div className="market-pub-fallback-chips">
                {toolsView.included.map((tool, i) => (
                  <span key={`${tool.kind}:${tool.id}`} className="sp-tag market-pub-fallback-chip">
                    <span>{tool.kind === "mcp" ? "MCP" : "Skill"} · {tool.id}</span>
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={en ? `Remove ${tool.id}` : `移除 ${tool.id}`}
                      onClick={() => edit({ tools: toolsView.included.filter((_, idx) => idx !== i) })}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            </>
          ) : !toolsView.catalogUnavailable && (
            <p className="market-field-note market-pub-tools-hint">
              {en ? "No public tool dependencies will be bundled." : "当前无随模板公开的工具依赖。"}
            </p>
          )}
          {toolsView.catalogUnavailable && (
            <Notice
              tone="warn"
              text={
                en
                  ? "The public tool catalog is currently unavailable, so mounted tools could not be verified. No unverified tool dependencies were added."
                  : "公开工具目录当前不可用，本次未完成挂载工具的公开核验；为避免误发未确认或私有工具，暂未自动带入工具依赖。"
              }
              actions={
                draft.localId ? (
                  <Button size="small" disabled={busy} onClick={() => (onVerifyTools ?? onSelect)(draft.localId!)}>
                    {en ? "Re-verify tools" : "重新核验工具"}
                  </Button>
                ) : undefined
              }
            />
          )}
          {toolsView.omitted.length > 0 && (
            <div className="market-pub-omitted-box">
              <p className="market-pub-omitted-title">
                {en
                  ? `${toolsView.omitted.length} local mount(s) omitted from public dependencies`
                  : `已自动省略 ${toolsView.omitted.length} 项未纳入公开依赖的本机挂载`}
              </p>
              <ul className="market-pub-omitted-list">
                {toolsView.omitted.map((item, idx) => (
                  <li key={`${item.kind}:${item.id}:${item.reason}:${idx}`} className="market-pub-omitted-row">
                    <span className="market-pub-omitted-name">
                      <span>{formatOmittedToolKind(item.kind, en)}</span>
                      <code>{item.id}</code>
                    </span>
                    <span className="market-pub-omitted-reason">
                      {formatOmittedToolReason(item.reason, en)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      <label className="sp-field"><span className="sp-field-label">{en ? "System Prompt" : "系统提示词"}</span>
        <textarea className="sp-input market-skill-editor" value={form.systemPrompt}
          onChange={event => edit({ systemPrompt: event.target.value })}/>
      </label>
      <PublicTagsField values={form.tags} userTags={selectedSource?.userTags} disabled={busy} onChange={tags => edit({ tags })}/>
    </fieldset>
  </SubmitForm>;
}
