import { isDeepStrictEqual } from 'node:util';
import type { PluginHostBridge } from '@hikoo-core/ai-law-contracts';
import { checkId, getProviderNativeProtocols, isProviderGateway, type Document } from '@hikoo-core/ai-scroll-spec';
import type { MarketCatalog, VerifiedMarketPackage } from './market-catalog.js';
import {
  assignTemplateValue, error, fingerprint, qualify, publicTemplate, publicTemplateField, receiptPath, receiptState,
  resourceSnapshot, templateFields, templateReceiptKey, templateSource, templateValue, validPublicAvatarUrl, validTemplateField,
  type GatewayChoiceSource, type Installations, type McpValue, type TemplateContribution, type TemplateContributionPreview,
  type TemplateCopy, type TemplateFieldChange, type TemplateInstanceReceipt, type TemplateType,
} from '@hikoo-plugins/system-shared';
import { exportMarketTemplate, hasSelfFallback, templateSeats } from './market-resource-adapters.js';
import { instanceView } from './market-package-view.js';

const stale = () => error('LOCAL_RESOURCE_CHANGED', '本机副本或安装记录在预览后发生变化，请重新预览。');
const noBase = () => error('BASE_SNAPSHOT_UNAVAILABLE_OFFLINE', '无法核对该模板副本的封存基线。');
const hiddenText = '本机值已隐藏';

export async function providerResource(host: PluginHostBridge, id: string) {
  const { gateways } = await host.callCapability<{ gateways: GatewayChoiceSource[] }>('gateway', 'gateways.list', {});
  const row = gateways.find(row => row.id === id);
  if (row?.protocol && isProviderGateway(row)) return row;
}

function bindingsFor(state: Installations, row: TemplateInstanceReceipt, base: VerifiedMarketPackage) {
  if (row.bindings) return row.bindings;
  const bindings: Record<string, string> = {};
  for (const dependency of base.dependency_lock) {
    const copies = dependency.id.startsWith('identity-templates/') ? state.identityInstances :
      dependency.id.startsWith('skills/') ? state.skillInstances : dependency.id.startsWith('mcps/') ? state.mcpInstances : undefined;
    if (!copies) continue;
    const matches = Object.values(copies).filter(copy => copy.marketId === dependency.id && copy.base.version === dependency.version &&
      copy.base.commit === dependency.commit_sha && copy.base.content_sha256 === dependency.content_sha256);
    if (matches.length === 1) bindings[dependency.id] = matches[0].localId;
  }
  return bindings;
}

function localTemplate(type: TemplateType, native: Document, approved: Document, bindings: Record<string, string>, declaredTools: Set<string>) {
  const document: Document = publicTemplate(type, native), hidden = new Set<string>();
  if (type === 'provider_preset') {
    for (const field of ['description', 'categories', 'tags', 'capabilities']) {
      if (document[field] === undefined && approved[field] !== undefined) document[field] = approved[field];
    }
    const protocols = native.supportedProtocols as ReturnType<typeof getProviderNativeProtocols>;
    if (approved.protocolUpstreamUrls || protocols.length > 1) {
      const endpoints = native.endpoints as GatewayChoiceSource['endpoints'];
      document.protocolUpstreamUrls = Object.fromEntries(protocols.map(protocol =>
        [protocol, protocol === native.protocol ? native.defaultUpstreamUrl : endpoints?.[protocol]?.upstreamUrl]));
    }
  }
  function portable(category: string, value: unknown, prior: unknown[], field: string) {
    const matches = Object.keys(bindings).filter(key => key.startsWith(category + '/') && bindings[key] === value);
    const reference = matches[0];
    if (matches.length !== 1 || (category !== 'identity-templates' && !declaredTools.has(reference))) {
      hidden.add(field);
      return hiddenText;
    }
    return prior.find(id => typeof id === 'string' && id && qualify(category, id) === reference) ?? reference.split('/')[1];
  }
  function tools(value: unknown, before: unknown, field: string) {
    if (!Array.isArray(value)) return value;
    const prior = Array.isArray(before) ? before : [];
    return value.map(tool => {
      if (tool?.kind !== 'skill' && tool?.kind !== 'mcp') {
        hidden.add(field);
        return hiddenText;
      }
      const ids = prior.filter(row => row.kind === tool.kind).map(row => row.id);
      return { kind: tool.kind, id: portable(tool.kind + 's', tool.id, ids, field) };
    });
  }
  function portableChain(member: Document, before: Document, group: boolean) {
    if (group && member.tools !== undefined) member.tools = tools(member.tools, before.tools, 'members');
    if (member.identity !== undefined || before.identity !== undefined) {
      member.identity = portable('identity-templates', member.identity, [before.identity], group ? 'members' : 'identity');
    }
    if (!Array.isArray(member.fallbackIdentities)) return member;
    const prior = Array.isArray(before.fallbackIdentities) ? before.fallbackIdentities : [];
    const hints = member.fallbackIdentityHints as Record<string, unknown> | undefined;
    const fallbacks = member.fallbackIdentities.map((id: string) => [id,
      portable('identity-templates', id, prior, group ? 'members' : 'fallbackIdentities')] as const);
    member.fallbackIdentities = fallbacks.map(([, id]) => id);
    if (hints) {
      member.fallbackIdentityHints = Object.fromEntries(fallbacks.flatMap(([localId, upstreamId]) =>
        Object.hasOwn(hints, localId) ? [[upstreamId, hints[localId]]] : []));
      if (!group && hidden.has('fallbackIdentities')) hidden.add('fallbackIdentityHints');
    }
    return member;
  }
  if (document.sharedTools !== undefined) document.sharedTools = tools(document.sharedTools, approved.sharedTools, 'sharedTools');
  if (type === 'secretary_template') portableChain(document, approved, false);
  if (type === 'group_template' && Array.isArray(document.members)) {
    const prior = new Map((Array.isArray(approved.members) ? approved.members : []).map((row: Document) => [row.id, row]));
    document.members = document.members.map((member: Document) => portableChain(member, prior.get(member.id) ?? {}, true));
  }
  return { document, hidden };
}

function checkLead(doc: Document) {
  if (!Array.isArray(doc.members) || !doc.members.some(member => member?.id === doc.leadMemberId)) {
    throw error('TEMPLATE_LEAD_REQUIRED', '项目组领队必须仍在所选成员列表中。');
  }
}

export class MarketTemplates {
  private readonly receipts: string;
  constructor(private readonly home: string, private readonly catalog: Pick<MarketCatalog, 'templateBase'>,
    private readonly host: PluginHostBridge) { this.receipts = receiptPath(home); }

  async list(resourceType?: TemplateType, marketId?: string) {
    const state = receiptState(await resourceSnapshot(this.home, this.receipts));
    return Object.values(state.templateInstances).filter(row => (!resourceType || row.resourceType === resourceType) && (!marketId || row.marketId === marketId))
      .map(instanceView).sort((a, b) => a.localId.localeCompare(b.localId));
  }

  async publicationSource(copy: TemplateCopy) {
    const { native, revision } = await this.local(copy);
    if (!revision) return { native };
    const { type, document, hidden, dependencies } = revision;
    const source: Document = Object.fromEntries(templateFields[type].flatMap(field => {
      const value = templateValue(document, field);
      return value !== null && !hidden.has(field) && validTemplateField(type, field, value, dependencies, undefined, revision.declaredTools)
        ? [[field, value]] : [];
    }));
    if (type === 'group_template' || type === 'secretary_template') source.avatar = native.avatar;
    if (type === 'group_template' && Array.isArray(source.members) && Array.isArray(native.members)) {
      const avatars = new Map(native.members.map((row: Document) => [row.id, row.overrideAvatar]));
      source.members = source.members.map((row: Document) => ({ ...row, overrideAvatar: avatars.get(row.id) }));
    }
    return { native, source };
  }

  private async local(input: TemplateCopy, trustedOrigin?: string) {
    const localId = checkId(input.localId), type = input.resourceType, copy = { resourceType: type, localId };
    const [receipt, native] = await Promise.all([resourceSnapshot(this.home, this.receipts), this.export(type, localId)]);
    if (!native) throw error('TEMPLATE_INSTANCE_NOT_FOUND', '未找到所选模板副本。');
    const state = receiptState(receipt), instance = state.templateInstances[templateReceiptKey(type, localId)];
    const base = instance && await this.catalog.templateBase({ id: instance.marketId, ...instance.base }, type).catch(() => undefined);
    if (!instance || !base) return { native: native.document };
    const baseDoc = templateSource(base, type);
    const approved = publicTemplate(type, baseDoc), bindings = bindingsFor(state, instance, base);
    const declaredTools = new Set([...(base.manifest.dependencies.skills ?? []), ...(base.manifest.dependencies.mcps ?? [])]);
    const { document, hidden } = localTemplate(type, native.document, approved, bindings, declaredTools);
    if (typeof approved.avatar === 'string') {
      const avatar = approved.avatar.trim();
      if (document.avatar === approved.avatar) document.avatar = avatar;
      approved.avatar = avatar;
    }
    if (type === 'group_template' && Array.isArray(baseDoc.members)) {
      const avatars = new Map<unknown, string>();
      for (const { id, overrideAvatar } of baseDoc.members as Document[]) {
        if (typeof overrideAvatar !== 'string') continue;
        const avatar = overrideAvatar.trim();
        if (validPublicAvatarUrl(avatar, trustedOrigin)) avatars.set(id, avatar);
        else if (validPublicAvatarUrl(avatar)) {
          // A role change must not silently remove an already published hosted avatar.
          hidden.add('members');
        }
      }
      for (const members of [approved.members, document.members]) {
        if (!Array.isArray(members)) continue;
        for (const member of members) {
          const avatar = avatars.get(member.id);
          if (avatar) member.overrideAvatar = avatar;
        }
      }
    }
    const dependencies = new Set(base.manifest.dependencies.identity_templates ?? []);
    return { native: native.document, revision: { copy, type, instance, approved, document, hidden, dependencies, declaredTools } };
  }

  private async export(type: TemplateType, id: string): Promise<{ document: Document } | null> {
    if (type !== 'provider_preset') return exportMarketTemplate(this.host, type, id);
    const gateway = await providerResource(this.host, id);
    if (!gateway) return null;
    const { upstreamUrl, authMode, ...document } = gateway.document;
    return { document: { ...document, supportedProtocols: getProviderNativeProtocols(gateway),
      defaultUpstreamUrl: upstreamUrl, defaultAuthMode: authMode } };
  }

  private visible(field: string, value: McpValue, trustedOrigin?: string, hidden = false) {
    return hidden || !publicTemplateField(field, value, trustedOrigin) ? hiddenText : value;
  }

  private async contributionPlan(copy: TemplateCopy, trustedOrigin?: string) {
    const { revision: local } = await this.local(copy, trustedOrigin);
    if (!local) throw noBase();
    const changes = templateFields[local.type].flatMap(field => {
      const before = templateValue(local.approved, field), after = templateValue(local.document, field);
      return isDeepStrictEqual(before, after) ? [] : [{ path: [field], before, after }] satisfies TemplateFieldChange[];
    });
    const preview: TemplateContributionPreview = { localId: copy.localId, previewId: fingerprint([copy, local.instance.base, changes]),
      changes: changes.map(change => {
        const [field] = change.path;
        const hidden = local.hidden.has(field);
        return { path: change.path, id: fingerprint(change.path), before: this.visible(field, change.before, trustedOrigin),
          after: this.visible(field, change.after, trustedOrigin, hidden),
          selectable: !hidden && publicTemplateField(field, change.before, trustedOrigin)
            && validTemplateField(local.type, field, change.after, local.dependencies, trustedOrigin, local.declaredTools) };
      }) };
    return { local, preview, changes };
  }

  async contributionPreview(copy: TemplateCopy, trustedOrigin?: string) { return (await this.contributionPlan(copy, trustedOrigin)).preview; }

  async contributionExport(copy: TemplateCopy, previewId: string, selected: string[], trustedOrigin?: string): Promise<TemplateContribution> {
    const { local, preview, changes } = await this.contributionPlan(copy, trustedOrigin);
    if (previewId !== preview.previewId) throw stale();
    const allowed = new Set(preview.changes.filter(change => change.selectable).map(change => change.id)), chosen = new Set(selected);
    if (!chosen.size || selected.some(id => !allowed.has(id))) throw error('TEMPLATE_EXPORT_UNSAFE', '请选择可公开的改动。');
    const exported = changes.filter(change => chosen.has(fingerprint(change.path)));
    const proposed = { ...local.approved };
    for (const change of exported) assignTemplateValue(proposed, change.path[0], change.after);
    if (local.type === 'group_template' && exported.some(change => change.path[0] === 'members' || change.path[0] === 'leadMemberId'))
      checkLead(proposed);
    if (templateSeats(local.type, proposed).some(hasSelfFallback))
      throw error('TEMPLATE_EXPORT_UNSAFE', '所选改动会使替补身份与主身份重复，请一并选择对应的主备变更。');
    return { schema: 'hikoo-template-contribution-v1', resource_type: local.type, market_id: local.instance.marketId,
      local_id: local.copy.localId, base: local.instance.base, changes: exported };
  }

}
