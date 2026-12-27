import { isValidHikooId, type PluginHostBridge } from '@hikoo-core/ai-law-contracts';
import { resolveTools, type Selection, type Resource } from '@hikoo-core/ai-scroll-spec';
import { z } from '@hikoo-core/ai-tide-core';
import { MarketInstallError } from '@hikoo-plugins/system-shared';
import type { MarketIdentities } from './market-identity-lifecycle.js';
import type { IdentityContribution } from '@hikoo-plugins/system-shared';
import { MarketPublication, type PublicationDraft } from './market-publication.js';
import { publicTemplateValue } from '@hikoo-plugins/system-shared';
import { sealedPurposeTemplate } from '@hikoo-plugins/system-shared';
import type { MarketCatalog } from './market-catalog.js';
import { publicationPurpose, revisionPurpose } from './market-publication-purpose.js';
import { readIdentityCatalog, receiptPath, receiptState, resourceSnapshot } from '@hikoo-plugins/system-shared';
import { resolveOrUploadPublicAvatar, resolvePublishableAvatar } from './market-avatar-publish.js';

const toolRefSchema = z.strictObject({ kind: z.enum(['skill', 'mcp']), id: z.string() });

export const identityPublicationForm = z.preprocess(value => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const { recommendedPermissionMode: _legacyPermission, ...form } = value as Record<string, unknown>;
  return form;
}, z.strictObject({
  slug: z.string(), name: z.string(), summary: z.string(), license: z.string(), categories: z.array(z.string()),
  harness: z.string(), systemPrompt: z.string(), tags: z.array(z.string()),
  avatar: z.string().optional(),
  includeAvatar: z.boolean().optional(),
  model: z.string().optional(),
  reasoningEffort: z.string().optional(),
  tools: z.array(toolRefSchema).optional(),
}));
export type IdentityPublicationForm = z.infer<typeof identityPublicationForm>;
type OmittedTool = Pick<Selection, 'kind' | 'id'> & { reason: 'missing' | 'local-only' | 'conflict' };
export interface IdentityPublicationDraft extends PublicationDraft {
  omittedTools?: OmittedTool[];
  toolCatalogUnavailable?: true;
  localId?: string;
  form: IdentityPublicationForm;
}
export interface IdentityPublicationSource { id: string; name: string; userTags?: string[] }
export interface IdentityRevisionDraft extends PublicationDraft {
  selection?: IdentityContribution;
}

const initial = (): IdentityPublicationDraft => ({ form: { slug: '', name: '', summary: '', license: '', categories: [],
  harness: '', systemPrompt: '', tags: [] } });
const invalid = (message: string) => new MarketInstallError('PUBLICATION_IDENTITY_INVALID', message);
const publicText = (value: string | undefined) => value && publicTemplateValue(value) ? value : '';

export class MarketIdentityPublication extends MarketPublication<IdentityPublicationDraft> {
  constructor(home: string, host: PluginHostBridge) {
    super(home, host, 'publication-identity-draft.json', initial);
  }

  async sources(): Promise<IdentityPublicationSource[]> {
    const { resources } = await readIdentityCatalog(this.home, ['identity']);
    return resources.flatMap(row => {
      if (row.kind !== 'identity') return [];
      const rawUserTags = (row.document as Record<string, unknown> | undefined)?.userTags;
      const userTags = Array.isArray(rawUserTags)
        ? [...new Set(rawUserTags.filter((t): t is string => typeof t === 'string' && publicTemplateValue(t.trim())).map(t => t.trim()))]
        : [];
      return [{ id: row.id, name: publicText(row.name) || row.id, ...(userTags.length ? { userTags } : {}) }];
    });
  }

  private async publishedTools() {
    const data = await this.intakeData('market.submissions.templateIdentities').catch(() => undefined) as
      { skills?: string[]; mcps?: string[] } | undefined;
    const ids = (list: unknown, prefix: string) => new Set(Array.isArray(list)
      ? list.filter((id): id is string => typeof id === 'string').map(id => id.startsWith(prefix) ? id.slice(prefix.length) : id)
        .filter(isValidHikooId) : []);
    const skill = ids(data?.skills, 'skills/'), mcp = ids(data?.mcps, 'mcps/');
    return skill.size || mcp.size ? { skill, mcp } : undefined;
  }

  private async selectedTools(resources: Resource[], selections: Selection[]) {
    const tools: NonNullable<IdentityPublicationForm['tools']> = [], omittedTools: OmittedTool[] = [];
    if (!selections.length) return { tools };
    const published = await this.publishedTools();
    if (!published) return { tools, toolCatalogUnavailable: true as const };
    const { skillInstances, mcpInstances } = receiptState(await resourceSnapshot(this.home, receiptPath(this.home)));
    const resolved = resolveTools(resources, selections);
    const conflicts = new Set<string>();
    function omit(kind: Selection['kind'], id: string, reason: OmittedTool['reason']) {
      if (!omittedTools.some(row => row.kind === kind && row.id === id)) omittedTools.push({ kind, id, reason });
    }
    for (const { code, details } of resolved.issues) {
      if (code === 'TOOL_NOT_FOUND') omit(details.kind as Selection['kind'], String(details.id), 'missing');
      if (code === 'TOOL_CONFLICT' && Array.isArray(details.sources)) {
        for (const source of details.sources) conflicts.add(source);
      }
    }
    const add = (kind: 'skill' | 'mcp', localId: string) => {
      const copies = kind === 'skill' ? skillInstances : mcpInstances;
      const copy = Object.hasOwn(copies, localId) ? copies[localId] : undefined;
      const prefix = kind + 's/';
      const id = copy ? copy.localId === localId && copy.marketId?.startsWith(prefix) && copy.marketId.slice(prefix.length) : localId;
      if (!id || !published[kind].has(id)) return omit(kind, localId, 'local-only');
      if (!tools.some(row => row.kind === kind && row.id === id)) tools.push({ kind, id });
    };
    // Sources identify both direct selections and the originating combination for each resolved target.
    const sources = new Set([...resolved.tools.flatMap(row => row.sources), ...conflicts]);
    for (const source of sources) {
      const [kind, id] = source.split('/').at(-1)!.split(':');
      if (kind !== 'skill' && kind !== 'mcp') continue;
      if (conflicts.has(source)) omit(kind, id, 'conflict');
      else add(kind, id);
    }
    return { tools, ...(omittedTools.length && { omittedTools }) };
  }

  select(localId: string) {
    return this.change(async (draft, slot) => {
      if (draft.remote) throw invalid('请先返回草稿再更换本机身份。');
      const { resources } = await readIdentityCatalog(this.home, ['identity', 'harness', 'combination', 'skill', 'mcp']);
      const identity = resources.find(row => row.kind === 'identity' && row.id === localId);
      if (identity?.kind !== 'identity') throw invalid('找不到所选的本机身份。');
      const harness = resources.find(row => row.kind === 'harness' && row.id === identity.harness);
      const avatar = await resolvePublishableAvatar(this.home, identity.avatar, slot.owner?.origin);
      const model = publicText(identity.model);
      const reasoningEffort = typeof identity.reasoningEffort === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(identity.reasoningEffort.trim())
        ? identity.reasoningEffort.trim() : '';
      const { tools, ...status } = await this.selectedTools(resources, identity.tools ?? []);
      return this.save(slot, { localId, ...status, form: {
        slug: /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(localId) ? localId : '',
        name: publicText(identity.name), summary: publicText(identity.description), license: draft.form.license,
        categories: (identity.categories ?? []).filter(publicTemplateValue), tags: identity.tags.filter(publicTemplateValue),
        harness: harness?.kind === 'harness' ? harness.targetId : '', systemPrompt: publicText(identity.systemPrompt),
        ...(avatar ? { avatar, includeAvatar: true } : {}),
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(tools.length ? { tools } : {}),
      } });
    });
  }

  edit(form: IdentityPublicationForm) {
    return this.change(async (draft, slot) => {
      if (!draft.remote) return this.save(slot, { ...draft, form });
    });
  }

  preview(form: IdentityPublicationForm) {
    return this.change(async (draft, slot) => {
      if (draft.remote) throw invalid('请先返回草稿再修改。');
      const before = await this.save(slot, { ...draft, form });
      const slug = form.slug.trim(), name = form.name.trim(), summary = publicationPurpose(form.summary);
      const { categories, license, harness, systemPrompt, tags, tools } = form;
      const model = form.model?.trim() || undefined;
      const reasoningEffort = form.reasoningEffort?.trim() || undefined;
      const rawAvatar = form.includeAvatar === false ? undefined : (form.avatar?.trim() || undefined);
      const cleanTools = (tools ?? []).filter(t => (t.kind === 'skill' || t.kind === 'mcp') && t.id.trim());
      if (cleanTools.length) {
        const published = await this.publishedTools();
        if (!published || cleanTools.some(tool => !published[tool.kind].has(tool.id)))
          throw invalid('请核对公开工具目录并移除无法确认的依赖。');
      }
      let avatar: string | undefined;
      if (rawAvatar) {
        try {
          avatar = await resolveOrUploadPublicAvatar(
            this.home,
            dataUri => this.intakeData('market.avatars.upload', { body: { data_uri: dataUri } }),
            rawAvatar,
            slot.owner?.origin,
          );
        } catch (err) {
          throw invalid(err instanceof Error ? err.message : '上传公开头像失败。');
        }
        if (!avatar) {
          throw invalid('头像仅支持 512 KB 以内的 PNG、JPEG 或 WebP 位图。');
        }
      }
      if (model && (model.length > 128 || /\s/.test(model) || !publicTemplateValue(model)))
        throw invalid('推荐模型名称格式无效或包含非公开内容。');
      if (reasoningEffort && !/^[a-z0-9][a-z0-9-]{0,31}$/.test(reasoningEffort))
        throw invalid('推荐推理强度格式无效。');
      if (![slug, name, summary, systemPrompt, ...categories, ...tags].every(publicTemplateValue))
        throw invalid('请移除明文凭据或本机路径后再预览。');
      return this.previewSubmission(slot, before, { type: 'identity_template', slug, name, summary, license, categories,
        identity: {
          harness, systemPrompt, tags: [...new Set(tags.map(tag => tag.trim()).filter(Boolean))],
          ...(avatar ? { avatar } : {}),
          ...(model ? { model } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(cleanTools.length ? { tools: cleanTools } : {}),
        } },
      'identity-templates/' + slug);
    });
  }
}

export class MarketIdentityRevision extends MarketPublication<IdentityRevisionDraft> {
  constructor(home: string, host: PluginHostBridge, private readonly identities: Pick<MarketIdentities, 'contributionExport'>,
    private readonly catalog: Pick<MarketCatalog, 'identityBase'>) {
    super(home, host, 'publication-identity-revision.json', () => ({}));
  }

  stage(localId: string, previewId: string, selected: string[]) {
    return this.change(async (draft, slot) => {
      if (draft.remote) throw invalid('已有作者修订，请先到市场「投稿」查看原稿。');
      const selection = await this.identities.contributionExport(localId, previewId, selected);
      if (!selection.changes.every(change => publicTemplateValue(change.before) && publicTemplateValue(change.after)))
        throw invalid('请仅选择可公开且不含凭据的字段。');
      return this.save(slot, { selection });
    });
  }

  preview() {
    return this.change(async (draft, slot) => {
      if (draft.remote || !draft.selection) throw invalid('请先从本机身份模板副本选择作者修订。');
      const { selection } = draft;
      const archived = await this.catalog.identityBase({ id: selection.market_id, ...selection.base });
      const changes = revisionPurpose(selection.changes, sealedPurposeTemplate(archived, 'identity_template')?.description);
      return this.previewSubmission(slot, draft, { type: 'identity_template', identity_selection: { ...selection, changes } },
        selection.market_id);
    });
  }
}
