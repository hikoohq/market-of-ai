import { useId, useState } from "react";
import { Button, ResourceIdField, useUiLocale, validateHikooIdInput } from "@hikoo-core/ai-weaver-ui/react";
import type { IdentityPublicationSource } from "../../../src/market-identity-publication.js";
import type { PublicationTaxonomy } from "../../../src/market-publication.js";
import type { TemplatePublicationDraft, TemplatePublicationForm as TemplateForm } from "../../../src/market-template-publication.js";
import { providerCapabilities, providerProtocols } from "@hikoo-plugins/system-shared/browser";
import type { MarketPin } from "@hikoo-plugins/system-shared/browser";
import type { PublicPurposeTemplate } from "../../../src/market-purpose-prompt.js";
import { templatePurpose } from "@hikoo-plugins/system-shared/browser";
import { PublicationMetadata, PublicationSource, PublicationTextArea, PublishAvatarField, PublicTagsField, SelectField, SubmitForm, TextField, validatePublicationMetadataFields } from "./MarketPublicationForms.js";

type Group = Extract<TemplateForm, { type: "group_template" }>["fields"];
type Secretary = Extract<TemplateForm, { type: "secretary_template" }>["fields"];
type Provider = Extract<TemplateForm, { type: "provider_preset" }>["fields"];
const capabilityLabels = (en: boolean) => ({
  listModels: en ? "Supports automatic model discovery" : "支持自动拉取模型列表",
  queryQuota: en ? "Supports quota lookup" : "支持查询额度",
  classifyError: en ? "Supports error classification" : "支持错误归类",
});
const protocolLabels = (en: boolean): Record<(typeof providerProtocols)[number], string> => ({
  "openai-chat": en ? "OpenAI Chat Completions (openai-chat)" : "OpenAI 通用接口 (openai-chat)",
  "openai-responses": en ? "OpenAI Responses (openai-responses)" : "OpenAI Responses (openai-responses)",
  "anthropic-messages": en ? "Anthropic Messages (anthropic-messages)" : "Anthropic 接口 (anthropic-messages)",
});
const blankMember = () => ({ id: "", name: "", role: "", identity: "", instructions: "" });
const slugOf = (identity: string) => identity.split("/").at(-1) ?? "";

type TemplateHint = { name?: string; harness?: string; model?: string; reasoningEffort?: string };

function pruneFallbackChain<T extends { fallbackIdentities?: string[]; fallbackIdentityHints?: Record<string, TemplateHint> }>(
  row: T,
  primarySlug: string,
  nextFallbacks: string[],
): Pick<T, "fallbackIdentities" | "fallbackIdentityHints"> {
  const clean = [...new Set(nextFallbacks.map(slugOf).filter((id) => id && id !== primarySlug))];
  const keptHints = row.fallbackIdentityHints
    ? Object.fromEntries(Object.entries(row.fallbackIdentityHints).filter(([key]) => clean.includes(slugOf(key))))
    : undefined;
  return {
    fallbackIdentities: clean.length ? clean : undefined,
    fallbackIdentityHints: keptHints && Object.keys(keptHints).length ? keptHints : undefined,
  };
}

export function switchPrimaryIdentity<T extends { identity?: string; identityHint?: TemplateHint; fallbackIdentities?: string[]; fallbackIdentityHints?: Record<string, TemplateHint> }>(
  row: T,
  nextIdentity: string,
): Pick<T, "identity" | "identityHint" | "fallbackIdentities" | "fallbackIdentityHints"> {
  const prevSlug = slugOf(row.identity ?? "");
  const nextSlug = slugOf(nextIdentity);
  const nextHint = prevSlug === nextSlug
    ? row.identityHint
    : nextSlug
      ? Object.entries(row.fallbackIdentityHints ?? {}).find(([key]) => slugOf(key) === nextSlug)?.[1]
      : undefined;
  return {
    identity: nextIdentity,
    identityHint: nextHint,
    ...pruneFallbackChain(row, nextSlug, row.fallbackIdentities ?? []),
  };
}

function FallbackPolicyField({ value, onChange, disabled, en }: {
  value?: { mode?: "prompt" | "auto"; maxWaitHours?: number };
  onChange: (next: { mode?: "prompt" | "auto"; maxWaitHours?: number } | undefined) => void;
  disabled: boolean;
  en: boolean;
}) {
  const mode = value?.mode ?? "";
  const hours = value?.maxWaitHours !== undefined ? String(value.maxWaitHours) : "";
  const patch = (next: { mode?: "prompt" | "auto"; maxWaitHours?: number }) => {
    const clean = { ...(next.mode ? { mode: next.mode } : {}), ...(next.maxWaitHours !== undefined ? { maxWaitHours: next.maxWaitHours } : {}) };
    onChange(Object.keys(clean).length ? clean : undefined);
  };
  return (
    <div className="market-pub-grid">
      <SelectField
        label={en ? "Fallback Policy (Optional)" : "降级策略（选填）"}
        disabled={disabled}
        value={mode}
        onChange={(raw) => patch({ ...value, mode: (raw || undefined) as "prompt" | "auto" | undefined })}
        options={[
          { value: "", label: en ? "Unset (use default)" : "不声明（跟随默认）" },
          { value: "auto", label: en ? "Auto fallback to standby" : "自动降级到替补" },
          { value: "prompt", label: en ? "Confirm before fallback" : "人工确认后降级" },
        ]}
      />
      <TextField
        label={en ? "Auto-fallback wait threshold (hours, optional)" : "自动降级等待阈值（小时，选填）"}
        value={hours}
        placeholder={en ? "e.g. 2" : "例如 2"}
        onChange={(raw) => {
          const t = raw.trim();
          if (!t) { patch({ ...value, maxWaitHours: undefined }); return; }
          const n = Number(t);
          if (Number.isFinite(n) && n >= 0) patch({ ...value, maxWaitHours: n });
        }}
      />
    </div>
  );
}

function FallbackIdentitiesField({ primary, values, options, onChange, disabled, en }: {
  primary: string;
  values?: string[];
  options: string[];
  onChange: (next: string[]) => void;
  disabled: boolean;
  en: boolean;
}) {
  const primarySlug = slugOf(primary);
  const current = (values ?? []).map(slugOf).filter((id) => id && id !== primarySlug);
  const available = options.map(slugOf).filter((id) => id && id !== primarySlug && !current.includes(id));
  return (
    <div className="sp-field">
      <span className="sp-field-label">{en ? "Fallback Identity Chain (in order, optional)" : "替补身份链（按顺序降级，选填）"}</span>
      {current.length > 0 && (
        <div className="market-pub-fallback-chips">
          {current.map((slug, i) => (
            <span key={slug} className="sp-tag market-pub-fallback-chip">
              <span>{en ? `Fallback ${i + 1} · ${slug}` : `替补 ${i + 1} · ${slug}`}</span>
              <button type="button" disabled={disabled} aria-label={en ? `Remove fallback ${slug}` : `移除替补 ${slug}`} onClick={() => onChange(current.filter((item) => item !== slug))}>×</button>
            </span>
          ))}
        </div>
      )}
      {available.length > 0 && (
        <SelectField
          label={en ? "Add fallback identity" : "添加替补身份"}
          disabled={disabled}
          value=""
          onChange={(picked) => { if (picked) onChange([...current, picked]); }}
          options={[
            { value: "", label: en ? "Pick a published Market identity as fallback…" : "选择市场已上架的身份作为替补…" },
            ...available.map((slug) => ({ value: slug, label: slug })),
          ]}
        />
      )}
    </div>
  );
}

function IdentityField({ id, value, options, onChange, disabled, error, reserveMessageSlot, en }: {
  id?: string; value: string; options: string[]; onChange: (value: string) => void; disabled: boolean; error?: string; reserveMessageSlot?: boolean | 1 | 2; en: boolean;
}) {
  const slug = slugOf(value);
  return <SelectField id={id} label={en ? "Bound Identity (published in Market)" : "绑定身份（市场已上架身份）"} required disabled={disabled} error={error} reserveMessageSlot={reserveMessageSlot} value={slug} onChange={onChange}
    options={[{ value: "", label: en ? "Select a published identity template" : "选择市场已上架的身份模板" },
      ...(slug && !options.some(id => slugOf(id) === slug) ? [{ value: slug, label: slug + (en ? " · Not yet in Market" : " · 尚未上架到市场"), disabled: true }] : []),
      ...options.map(id => ({ value: slugOf(id), label: slugOf(id) }))]}/>;
}

function GroupFields({ value, name, identities, onChange, disabled, idPrefix, draftKey, showErrors, en }: {
  value: Group; name?: string; identities: string[]; onChange: (value: Group) => void; disabled: boolean; idPrefix: string; draftKey: string; showErrors: boolean; en: boolean;
}) {
  const leadError = showErrors && (!value.leadMemberId || !value.members.some(m => m.id && m.id === value.leadMemberId))
    ? (en ? "Select a valid default lead." : "请选择有效的默认负责人。")
    : undefined;
  return <>
    {value.avatar?.trim() && (
      <PublishAvatarField
        avatar={value.avatar}
        includeAvatar={value.includeAvatar}
        name={name}
        disabled={disabled}
        label={en
          ? "Include template cover avatar publicly (uploaded on preview; unchecking keeps local avatar unchanged)"
          : "公开模板封面头像（预览送审内容时将上传为平台托管链接；不勾选仅不随模板公开，不影响本机头像）"}
        onToggle={includeAvatar => onChange({ ...value, includeAvatar })}
      />
    )}
    {value.members.map((member, index) => {
      const siblingIds = new Set(
        value.members
          .filter((_, i) => i !== index)
          .map(row => row.id.trim())
          .filter(Boolean),
      );
      const update = (patch: Partial<typeof member>) => onChange({ ...value,
        leadMemberId: member.id && member.id === value.leadMemberId ? patch.id ?? member.id : value.leadMemberId,
        members: value.members.map((row, i) => i === index ? { ...row, ...patch } : row),
      });
      const memberNameError = showErrors && !member.name.trim() ? (en ? "Enter a role name." : "请填写岗位名称。") : undefined;
      const memberRoleError = showErrors && !member.role.trim() ? (en ? "Enter role responsibilities." : "请填写岗位职责。") : undefined;
      const memberIdentityError = showErrors && !slugOf(member.identity) ? (en ? "Select a bound identity." : "请选择绑定身份。") : undefined;
      return <fieldset className="market-pub-subcard" key={index}><legend>{en ? `Member Role ${index + 1}` : `成员岗位 ${index + 1}`}</legend>
        <div className="market-pub-grid">
          <TextField id={`${idPrefix}-member-${index}-name`} label={en ? "Role Name" : "岗位名称"} value={member.name} required error={memberNameError} reserveMessageSlot onChange={name => update({ name })}/>
          <ResourceIdField
            id={`${idPrefix}-member-${index}-id`}
            name={`member-id-${index}`}
            label={en ? "Role ID" : "岗位 ID"}
            value={member.id}
            onChange={id => update({ id })}
            sourceName={member.name}
            fallbackPrefix="role"
            existingIds={siblingIds}
            required
            disabled={disabled}
            showEmptyError={showErrors}
            placeholder={en ? "e.g. tech-lead" : "例如 tech-lead"}
            resetKey={`${draftKey}:member:${index}`}
          />
        </div>
        {member.overrideAvatar?.trim() && (
          <PublishAvatarField
            avatar={member.overrideAvatar}
            includeAvatar={member.includeOverrideAvatar}
            name={member.name || member.id || (en ? "Role" : "岗位")}
            disabled={disabled}
            label={en
              ? "Include this role's avatar publicly (uploaded on preview; unchecking keeps local avatar unchanged)"
              : "公开该岗位角色头像（预览送审内容时将上传为平台托管链接；不勾选仅不随模板公开，不影响本机头像）"}
            onToggle={includeOverrideAvatar => update({ includeOverrideAvatar })}
          />
        )}
        <PublicationTextArea id={`${idPrefix}-member-${index}-role`} label={en ? "Role Responsibilities" : "岗位职责"} value={member.role} required error={memberRoleError} reserveMessageSlot onChange={role => update({ role })}/>
        <PublicationTextArea label={en ? "Role Playbook / Instructions (Optional)" : "岗位手册 / 指令（选填）"} value={member.instructions ?? ""} onChange={instructions => update({ instructions })}/>
        <IdentityField id={`${idPrefix}-member-${index}-identity`} value={member.identity} options={identities} disabled={disabled} error={memberIdentityError} reserveMessageSlot en={en}
          onChange={identity => update(switchPrimaryIdentity(member, identity))}/>
        <FallbackIdentitiesField primary={member.identity} values={member.fallbackIdentities} options={identities} disabled={disabled} en={en}
          onChange={nextFallbacks => update(pruneFallbackChain(member, slugOf(member.identity), nextFallbacks))}/>
        {value.members.length > 1 && <div><Button size="small" variant="quiet" onClick={() => onChange({ ...value,
          leadMemberId: member.id === value.leadMemberId ? "" : value.leadMemberId,
          members: value.members.filter((_, i) => index !== i),
        })}>{en ? "Remove Role" : "移除岗位"}</Button></div>}
      </fieldset>;
    })}
    <div><Button size="small" onClick={() => onChange({ ...value, members: [...value.members, blankMember()] })}>{en ? "Add Member Role" : "添加成员岗位"}</Button></div>
    <SelectField id={`${idPrefix}-lead-member`} label={en ? "Default Lead" : "默认负责人"} required disabled={disabled} error={leadError} reserveMessageSlot value={value.leadMemberId}
      onChange={leadMemberId => onChange({ ...value, leadMemberId })}
      options={[{ value: "", label: en ? "Choose default lead" : "选择默认负责人" },
        ...value.members.filter(member => member.id).map(member => ({ value: member.id, label: member.name || member.id }))]}/>
    <PublicationTextArea label={en ? "Default Group Rules" : "默认组规矩"} value={value.rules} onChange={rules => onChange({ ...value, rules })}/>
    <FallbackPolicyField value={value.fallback} disabled={disabled} en={en} onChange={fallback => onChange({ ...value, fallback })}/>
    <div style={{ display: "flex", flexWrap: "wrap", gap: 14 }}>
      <label className="market-check">
        <input type="checkbox" disabled={disabled} checked={value.leadDispatchOnly === true}
          onChange={e => onChange({ ...value, leadDispatchOnly: e.target.checked || undefined })}/>
        <span>{en ? "Lead dispatches only (no coding)" : "负责人只调度不写代码"}</span>
      </label>
      <label className="market-check">
        <input type="checkbox" disabled={disabled} checked={value.allowNonLeadSecretaryContact === true}
          onChange={e => onChange({ ...value, allowNonLeadSecretaryContact: e.target.checked || undefined })}/>
        <span>{en ? "Allow non-lead members to contact Secretary" : "允许非负责人联系秘书"}</span>
      </label>
    </div>
    {Boolean(value.sharedTools?.length) && (
      <div className="sp-field">
        <span className="sp-field-label">{en ? "Shared Public Tool Dependencies" : "共享公开工具依赖"}</span>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {value.sharedTools!.map((tool, i) => (
            <span key={`${tool.kind}:${tool.id}`} className="sp-tag" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <span>{tool.kind === "mcp" ? "MCP" : "Skill"} · {tool.id}</span>
              <button type="button" disabled={disabled} style={{ border: "none", background: "transparent", cursor: "pointer", padding: 0 }}
                onClick={() => onChange({ ...value, sharedTools: value.sharedTools!.filter((_, idx) => idx !== i) })}>×</button>
            </span>
          ))}
        </div>
      </div>
    )}
  </>;
}

function SecretaryFields({ value, name, identities, onChange, disabled, en }: { value: Secretary; name?: string; identities: string[]; onChange: (value: Secretary) => void; disabled: boolean; en: boolean }) {
  const gov = value.recommendedGovernance ?? {};
  const perms = gov.permissions ?? {};
  const patchGov = (next: NonNullable<Secretary["recommendedGovernance"]>) => {
    const cleanPerms = next.permissions && Object.values(next.permissions).some(v => v !== undefined) ? next.permissions : undefined;
    const merged = { ...(next.approvalMode ? { approvalMode: next.approvalMode } : {}), ...(cleanPerms ? { permissions: cleanPerms } : {}) };
    onChange({ ...value, recommendedGovernance: Object.keys(merged).length ? merged : undefined });
  };
  return <>
    <IdentityField value={value.identity} options={identities} disabled={disabled} en={en}
      onChange={identity => onChange({ ...value, ...switchPrimaryIdentity(value, identity) })}/>
    <FallbackIdentitiesField primary={value.identity} values={value.fallbackIdentities} options={identities} disabled={disabled} en={en}
      onChange={nextFallbacks => onChange({ ...value, ...pruneFallbackChain(value, slugOf(value.identity), nextFallbacks) })}/>
    <FallbackPolicyField value={value.fallback} disabled={disabled} en={en} onChange={fallback => onChange({ ...value, fallback })}/>
    <PublishAvatarField avatar={value.avatar} includeAvatar={value.includeAvatar} name={name} disabled={disabled}
      onToggle={includeAvatar => onChange({ ...value, includeAvatar })}/>
    <PublicationTextArea label={en ? "One-Line Bio" : "一句话人设简介"} value={value.bio} onChange={bio => onChange({ ...value, bio })}/>
    <PublicationTextArea label={en ? "Style & Working Boundaries" : "风格与边界"} value={value.soul} onChange={soul => onChange({ ...value, soul })}/>
    <PublicationTextArea label={en ? "Initial Memory" : "初始记忆"} value={value.memory} onChange={memory => onChange({ ...value, memory })}/>
    <div className="market-pub-grid">
      <label className="market-check" style={{ alignSelf: "end", paddingBottom: 8 }}>
        <input type="checkbox" disabled={disabled} checked={value.dispatchOnly === true}
          onChange={e => onChange({ ...value, dispatchOnly: e.target.checked || undefined })}/>
        <span>{en ? "Dispatch only (no coding)" : "只调度不写代码"}</span>
      </label>
      <TextField label={en ? "Default patrol interval (min, 0 to disable)" : "默认巡检间隔（分钟，0 为关闭）"} value={value.patrolIntervalMinutes !== undefined ? String(value.patrolIntervalMinutes) : ""} placeholder={en ? "e.g. 10" : "例如 10"}
        onChange={raw => {
          const t = raw.trim();
          if (!t) { onChange({ ...value, patrolIntervalMinutes: undefined }); return; }
          const n = Number(t);
          if (Number.isInteger(n) && n >= 0 && n <= 1440) onChange({ ...value, patrolIntervalMinutes: n });
        }}/>
    </div>
    <fieldset className="market-pub-subcard"><legend>{en ? "Recommended Governance & Permissions (optional; installers must explicitly confirm elevated options)" : "建议审批与管控权限（选填，高权限安装时需下载者勾选确认）"}</legend>
      <SelectField label={en ? "Recommended approval mode" : "建议审批模式"} disabled={disabled} value={gov.approvalMode ?? ""}
        onChange={mode => patchGov({ ...gov, approvalMode: (mode || undefined) as NonNullable<Secretary["recommendedGovernance"]>["approvalMode"] })}
        options={[
          { value: "", label: en ? "Unset (follow installer default)" : "不声明（跟随下载者默认）" },
          { value: "manual", label: en ? "Manual approval per action" : "手动逐条确认" },
          { value: "auto-routine", label: en ? "Auto-approve routine actions (confirm on install)" : "常规操作自动放行（需安装确认）" },
          { value: "auto-all", label: en ? "Auto-approve all actions (confirm on install)" : "全部自动放行（需安装确认）" },
        ]}/>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 14, marginTop: 8 }}>
        <label className="market-check"><input type="checkbox" disabled={disabled} checked={perms.groupOperations === true}
          onChange={e => patchGov({ ...gov, permissions: { ...perms, groupOperations: e.target.checked || undefined } })}/><span>{en ? "Manage project groups" : "管理项目组"}</span></label>
        <label className="market-check"><input type="checkbox" disabled={disabled} checked={perms.workspaceAndRepos === true}
          onChange={e => patchGov({ ...gov, permissions: { ...perms, workspaceAndRepos: e.target.checked || undefined } })}/><span>{en ? "Manage workspaces & repos" : "操作工作区与仓库"}</span></label>
        <label className="market-check"><input type="checkbox" disabled={disabled} checked={perms.channelsAndPlugins === true}
          onChange={e => patchGov({ ...gov, permissions: { ...perms, channelsAndPlugins: e.target.checked || undefined } })}/><span>{en ? "Manage channels & plugins" : "管理渠道与插件"}</span></label>
      </div>
    </fieldset>
  </>;
}

function ProviderFields({ value, onChange, disabled, en }: { value: Provider; onChange: (value: Provider) => void; disabled: boolean; en: boolean }) {
  const protos = protocolLabels(en);
  const caps = capabilityLabels(en);
  return <>
    <fieldset className="market-pub-subcard"><legend>{en ? "Supported Protocols" : "支持协议"}</legend>
      <div className="market-actions" style={{ marginTop: 0 }}>
        {providerProtocols.map(protocol => <label className="market-check" key={protocol}>
          <input type="checkbox" checked={value.supportedProtocols.includes(protocol)} onChange={event => onChange({ ...value,
            supportedProtocols: event.target.checked ? [...value.supportedProtocols, protocol]
              : value.supportedProtocols.filter(item => item !== protocol),
          })}/>{protos[protocol]}
        </label>)}
      </div>
    </fieldset>
    <div className="market-pub-grid">
      <SelectField label={en ? "Default Auth Mode" : "默认认证方式"} disabled={disabled} value={value.defaultAuthMode}
        options={[
          { value: "api-key", label: en ? "API Key" : "API 密钥" },
          { value: "subscription", label: en ? "Subscription Sign-In" : "账号订阅登录" },
          { value: "none", label: en ? "No Auth" : "无需认证" },
        ]}
        onChange={defaultAuthMode => onChange({ ...value, defaultAuthMode: defaultAuthMode as Provider["defaultAuthMode"] })}/>
      <TextField label={en ? "Default Endpoint URL" : "默认接口地址"} value={value.defaultUpstreamUrl ?? ""} placeholder="https://api.example.com/v1"
        onChange={defaultUpstreamUrl => onChange({ ...value, defaultUpstreamUrl })}/>
    </div>
    <TextField label={en ? "Default Recommended Model (Optional)" : "默认推荐模型（选填）"} value={value.defaultModel ?? ""} placeholder={en ? "e.g. gpt-5 / deepseek-chat / claude-sonnet-4-6" : "例如 gpt-5 / deepseek-chat / claude-sonnet-4-6"}
      onChange={defaultModel => onChange({ ...value, defaultModel })}/>
    <PublicationTextArea label={en ? "Public Model List (one model ID per line, optional)" : "公开模型清单（每行一个模型 ID，选填）"}
      value={(value.models ?? []).map(m => typeof m === "string" ? m : m.id).join("\n")}
      onChange={raw => {
        const list = [...new Set(raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean))];
        onChange({ ...value, models: list.length ? list : undefined });
      }}/>
    <div className="market-pub-grid">
      {providerCapabilities.map(key => <SelectField key={key} label={caps[key]} disabled={disabled}
        value={String(value.capabilities[key] ?? "")}
        options={[
          { value: "", label: en ? "Undeclared" : "未声明" },
          { value: "true", label: en ? "Supported" : "支持" },
          { value: "false", label: en ? "Unsupported" : "不支持" },
        ]}
        onChange={selected => {
          const next = { ...value.capabilities };
          if (selected) next[key] = selected === "true";
          else delete next[key];
          onChange({ ...value, capabilities: next });
        }}/>)}
    </div>
  </>;
}

export function TemplatePublicationForm({ draft, sources, identities, taxonomy, signedIn, busy, slugConflict, onSelect, onChange, onPreview, onReload, draftKey, publishedPin }: {
  draft: TemplatePublicationDraft; sources: IdentityPublicationSource[]; identities: string[]; taxonomy?: PublicationTaxonomy;
  signedIn: boolean; busy: boolean; slugConflict?: boolean; onSelect: (localId: string) => void; onChange: (form: TemplateForm) => void; onPreview: () => void;
  onReload: () => void; draftKey: string; publishedPin?: MarketPin;
}) {
  const en = useUiLocale().startsWith("en");
  const { form } = draft;
  const idPrefix = useId();
  const [showErrors, setShowErrors] = useState(false);
  const nameId = `${idPrefix}-name`;
  const slugId = `${idPrefix}-slug`;
  const slugSummaryId = `${idPrefix}-slug-summary`;
  const { type, fields } = form;
  const ready = type === "provider_preset" ? fields.supportedProtocols.length > 0
    : identities.length > 0 && (type === "group_template"
      ? fields.members.length > 0
      : !!slugOf(fields.identity));
  const common = { name: form.name, categories: form.categories, tags: form.fields.tags };
  let publicTemplate: PublicPurposeTemplate | undefined;
  if (form.type === "secretary_template") {
    const { identity, bio, soul, memory } = form.fields;
    const memoryHeadings = memory.split(/\r?\n/).flatMap(line => /^\s{0,3}#{1,6}\s+(.+)$/.exec(line)?.[1] ?? []);
    publicTemplate = { ...common, type: form.type, identity, bio, soul, memoryHeadings };
  } else if (form.type === "group_template") {
    const { leadMemberId, rules, members } = form.fields;
    publicTemplate = { ...common, type: form.type, leadMemberId, rules, members: members.map(({ id, name, role }) => ({ id, name, role })) };
  } else if (form.type === "provider_preset") {
    publicTemplate = {
      ...common,
      type: "provider_preset",
      protocols: form.fields.supportedProtocols,
      authMode: form.fields.defaultAuthMode,
      summary: form.summary,
    };
  }
  const selectedSource = sources.find(s => s.id === draft.localId);
  const strictPurpose = form.type !== "provider_preset";
  const purpose = publicTemplate
    ? {
        draftKey,
        formVersion: form,
        publicTemplate,
        publishedPin,
        strictLength: strictPurpose,
        ...(strictPurpose ? {} : { label: en ? "Summary (use cases & setup notes)" : "摘要（适用场景与接入说明）" }),
      }
    : undefined;
  const hasLicense = Boolean(form.license || taxonomy?.allowedLicenses.length);
  return <SubmitForm
    busy={busy}
    signedIn={signedIn}
    ready={signedIn && hasLicense && form.categories.length > 0 && ready && (strictPurpose ? templatePurpose(form.summary).valid : !!form.summary.trim())}
    validateBeforePreview={() => {
      setShowErrors(true);
      const metaIssue = validatePublicationMetadataFields(form, { nameId, slugId, slugSummaryId, slugConflict }, en);
      if (metaIssue) return metaIssue;
      if (form.type === "group_template") {
        const { members, leadMemberId } = form.fields;
        for (let i = 0; i < members.length; i += 1) {
          const member = members[i];
          if (!member.name.trim()) {
            return { fieldId: `${idPrefix}-member-${i}-name`, message: en ? `Enter a name for member role ${i + 1}.` : `请填写成员岗位 ${i + 1} 的岗位名称。` };
          }
          const siblingIds = new Set(
            members.filter((_, j) => j !== i).map(row => row.id.trim()).filter(Boolean),
          );
          const roleIdCheck = validateHikooIdInput(member.id, { required: true, existingIds: siblingIds });
          if (!roleIdCheck.valid) {
            return { fieldId: `${idPrefix}-member-${i}-id`, message: en ? `Member role ${i + 1} ID invalid: ${roleIdCheck.message}` : `成员岗位 ${i + 1} ID 无效：${roleIdCheck.message}` };
          }
          if (!member.role.trim()) {
            return { fieldId: `${idPrefix}-member-${i}-role`, message: en ? `Enter responsibilities for member role ${i + 1}.` : `请填写成员岗位 ${i + 1} 的岗位职责。` };
          }
          if (!slugOf(member.identity)) {
            return { fieldId: `${idPrefix}-member-${i}-identity`, message: en ? `Select a bound identity for member role ${i + 1}.` : `请为成员岗位 ${i + 1} 选择绑定身份。` };
          }
        }
        if (!leadMemberId || !members.some(m => m.id && m.id === leadMemberId)) {
          return { fieldId: `${idPrefix}-lead-member`, message: en ? "Select a valid default lead." : "请选择有效的默认负责人。" };
        }
      }
      return null;
    }}
    onPreview={onPreview}
  >
    <fieldset className="market-pub-card" disabled={busy}><legend>{en ? "Content to Publish" : "发布内容"}</legend>
      <PublicationSource label={en ? "Prefill public fields from local copy" : "从本机副本填入公开字段"} disabled={busy} localId={draft.localId} sources={sources} onSelect={onSelect}/>
      <PublicationMetadata value={form} taxonomy={taxonomy} disabled={busy} slugConflict={slugConflict} purpose={purpose}
        nameId={nameId} slugId={slugId} slugSummaryId={slugSummaryId} showErrors={showErrors} draftKey={draftKey} fallbackPrefix="template"
        onChange={patch => onChange({ ...form, ...patch })}/>
    </fieldset>
    <fieldset className="market-pub-card" disabled={busy}><legend>{en ? "Public Template Configuration" : "模板公开配置"}</legend>
      {signedIn && form.type !== "provider_preset" && identities.length === 0 && <div className="market-actions">
        <span>{en ? "Publishing requires at least one approved Market identity template." : "投稿需要已审身份模板。"}</span>
        <Button size="small" onClick={onReload}>{en ? "Refresh approved identities" : "刷新已审身份"}</Button>
      </div>}
      {form.type === "group_template" && <GroupFields value={form.fields} name={form.name || form.slug} identities={identities} disabled={busy} idPrefix={idPrefix} draftKey={draftKey} showErrors={showErrors} en={en} onChange={fields => onChange({ ...form, fields })}/>}
      {form.type === "secretary_template" && <SecretaryFields value={form.fields} name={form.name || form.slug} identities={identities} disabled={busy} en={en} onChange={fields => onChange({ ...form, fields })}/>}
      {form.type === "provider_preset" && <ProviderFields value={form.fields} disabled={busy} en={en} onChange={fields => onChange({ ...form, fields })}/>}
      <PublicTagsField values={form.fields.tags} userTags={selectedSource?.userTags} disabled={busy}
        onChange={tags => onChange({ ...form, fields: { ...form.fields, tags } } as TemplateForm)}/>
    </fieldset>
  </SubmitForm>;
}
