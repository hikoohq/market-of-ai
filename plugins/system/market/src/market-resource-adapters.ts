import { posix } from 'node:path';
import { isExecutionPermissionMode, JSON_RPC_ERRORS, type IdentityMarketRecommendations, type IdentitySupplyConfig, type PluginHostBridge } from '@hikoo-core/ai-law-contracts';
import { checkId, GATEWAY_PROTOCOL_ORDER, isPublicMarketSkillPath, type Document } from '@hikoo-core/ai-scroll-spec';
import {
  error, fields, identityMarketId, packageDocument, qualify, templateSource, text,
  type MarketSecretaryGovernance, type TemplateType, type VerifiedMarketPackage,
} from '@hikoo-plugins/system-shared';

const owners = {
  skill: ['tooling', 'skills', 'skill'],
  mcp: ['tooling', 'mcps', 'mcp'],
  identity_template: ['identities', 'identities', 'identity'],
  group_template: ['groups', 'templates', 'group-template'],
  secretary_template: ['groups', 'secretaries', 'secretary'],
} as const;
export type ResourceType = keyof typeof owners;
export const marketResourceKind = (type: ResourceType) => owners[type][2];
export type IdentityBindings = { harness?: string; targetId?: string; gateway?: string; accountId?: string };

export interface MarketResourceExportResult {
  danglingCombinations?: { id: string; name: string }[];
  exists: boolean;
  revision: string | null;
  document: Document | null;
  excludedFields: readonly string[];
  localBindings?: IdentityBindings & { supply?: IdentitySupplyConfig };
  localMeta?: { targetId?: string; cwd?: string; secretKeys: string[]; readOnlyNative?: boolean };
  readOnlyNative?: boolean;
}
export interface MarketResourceApplyResult { revision: string; warning?: string; secretKeys?: string[] }
export type ResourceApplyOptions = {
  confirmedCombinationIds?: string[];
  initialBindings?: { harness: string; gateway?: string; accountId?: string; native?: true };
  marketRecommendations?: IdentityMarketRecommendations;
  initialMemberHarnesses?: Record<string, string>;
  recommendedMemberHarnesses?: Record<string, string>;
  initialLocalOptions?: Omit<MarketSecretaryGovernance, 'permissionMode'> & { memory?: string };
  applyRecommendedPermissions?: boolean;
  applyRecommendedGovernance?: boolean;
  metadata?: { name?: string; description?: string; targetId?: string };
  workspace?: string;
};

export function exportMarketResource(host: PluginHostBridge, type: ResourceType, id: string) {
  const [capability, method] = owners[type];
  return host.callCapability<MarketResourceExportResult>(capability, `market.${method}.export`, { id: checkId(id) });
}

export async function checkMarketResourcesExist(host: PluginHostBridge, type: ResourceType, ids: readonly string[]) {
  const [capability, method] = owners[type];
  const unique = [...new Set(ids.map(checkId))];
  const results: Record<string, boolean | undefined> = Object.fromEntries(unique.map(id => [id, undefined]));
  for (let start = 0; start < unique.length; start += 500) {
    const page = unique.slice(start, start + 500);
    try {
      const response = await host.callCapability<{ exists?: Record<string, boolean> }>(capability, `market.${method}.exists`, { ids: page });
      if (response && Object.hasOwn(response, 'exists')) {
        const exists = response.exists;
        for (const id of page) if (exists && Object.hasOwn(exists, id) && typeof exists[id] === 'boolean') results[id] = exists[id];
        continue;
      }
    } catch (cause) {
      const { code, message } = (cause ?? {}) as { code?: unknown; message?: unknown };
      if (code !== 'NOT_SUPPORTED' && code !== 'METHOD_NOT_FOUND' && code !== JSON_RPC_ERRORS.METHOD_NOT_FOUND &&
        !(code === 'FORBIDDEN' && message === 'Method is not declared by this capability.')) continue;
    }
    await Promise.all(page.map(async id => {
      const result = await exportMarketResource(host, type, id).catch(() => undefined);
      if (typeof result?.exists === 'boolean') results[id] = result.exists;
    }));
  }
  return results;
}

export function applyMarketResource(host: PluginHostBridge, type: ResourceType, id: string, document: Document,
  expectedRevision: string | null, options?: ResourceApplyOptions) {
  const [capability, method] = owners[type];
  return host.callCapability<MarketResourceApplyResult>(capability, `market.${method}.apply`, { id, document, expectedRevision, ...options });
}

export async function exportMarketTemplate(host: PluginHostBridge, type: 'group_template' | 'secretary_template', id: string) {
  const result = await exportMarketResource(host, type, id);
  return result.exists && result.document ? { revision: result.revision, document: result.document } : null;
}

export function skillPackageFiles(pkg: VerifiedMarketPackage) {
  const entry = pkg.manifest.entrypoints.skill;
  if (!entry || posix.basename(entry) !== 'SKILL.md') throw error('INVALID_PACKAGE_ENTRY', 'Skill 入口必须是 SKILL.md。');
  const prefix = posix.dirname(entry) === '.' ? '' : posix.dirname(entry) + '/';
  return pkg.files.filter(file => file.path.startsWith(prefix)).flatMap(file => {
    const path = file.path.slice(prefix.length);
    if (file.path === 'manifest.json' || !isPublicMarketSkillPath(path)) return [];
    return [{ ...file, path }];
  });
}

export function packageResourceDocument(pkg: VerifiedMarketPackage, type: ResourceType): Document {
  if (type === 'skill') return { files: Object.fromEntries(skillPackageFiles(pkg).map(file => {
    if (file.mode === '120000') throw error('INVALID_SKILL', `工具库的 Skill 安装不支持符号链接：${file.path}`);
    return [file.path, { contentBase64: file.bytes.toString('base64'), mode: file.mode }];
  })) };
  if (type === 'group_template' || type === 'secretary_template') return templateSource(pkg, type);
  return packageDocument(pkg, pkg.manifest, type === 'mcp' ? 'mcp' : 'identity');
}

export type ResourceBindings = Readonly<Record<string, string>>;

export function identityRecommendations(release: VerifiedMarketPackage, source: Document, bindings: ResourceBindings): IdentityMarketRecommendations {
  const protocol = fields(release.manifest.gateway_requirements).protocol ?? source.gatewayProtocol;
  const preset = text(fields(release.manifest.model_tier_binding).recommended_config);
  return {
    harness: text(release.manifest.compat.target_id) ?? text(source.harness),
    model: text(source.model),
    reasoningEffort: text(source.reasoningEffort),
    gateway: (preset && Object.hasOwn(bindings, preset) ? bindings[preset] : undefined) ?? text(source.gateway),
    gatewayProtocol: GATEWAY_PROTOCOL_ORDER.find(value => value === protocol),
  };
}

export const dependenciesOf = (pkg: VerifiedMarketPackage) => {
  const ids = new Set(Object.values(pkg.manifest.dependencies).flat());
  return pkg.dependency_lock.filter(entry => ids.has(entry.id));
};

export function templateSeats(type: ResourceType | TemplateType, document: Document): Document[] {
  if (type === 'secretary_template') return [document];
  return type === 'group_template' && Array.isArray(document.members) ? document.members.map(fields) : [];
}

export function hasSelfFallback({ identity, fallbackIdentities }: Document): boolean {
  return typeof identity === 'string' && Array.isArray(fallbackIdentities) && fallbackIdentities.some(id =>
    typeof id === 'string' && identityMarketId(id) === identityMarketId(identity));
}

export function templateIdentityChain(source: Document) {
  const fallbacks = Array.isArray(source.fallbackIdentities) ? source.fallbackIdentities : [];
  return [source.identity, ...fallbacks].flatMap((value, position) => {
    if (position === 0 && !value) return [];
    const depMarketId = qualify('identity-templates', value);
    const templateIdentityId = String(value);
    const hints = fields(source.fallbackIdentityHints);
    const hint = position === 0 ? source.identityHint : hints[templateIdentityId] ?? hints[depMarketId];
    return [{ templateIdentityId, depMarketId, position, hint }];
  });
}

function applyBindings(document: Document, bindings: ResourceBindings, strict: boolean, omitted?: ReadonlySet<string>) {
  function ref(category: string, value: unknown, required = strict) {
    const id = qualify(category, value);
    if (Object.hasOwn(bindings, id)) return bindings[id];
    if (required) throw error('DEPENDENCY_NOT_LOCKED', `缺少已锁定的依赖 ${id}。`);
    return value;
  }
  function references(source: Document): Document {
    const result = { ...source };
    const chain = templateIdentityChain(source).filter(entry => !omitted?.has(entry.depMarketId));
    const primary = source.identity ? chain.shift() : undefined;
    if (source.identity) {
      delete result.identity;
      delete result.identityHint;
      if (primary) {
        if (strict && primary.position !== 0 && !Object.hasOwn(bindings, primary.depMarketId))
          throw error('DEPENDENCY_NOT_LOCKED', `替补身份「${primary.templateIdentityId}」没有已解析的安装落点，请保留主身份或改选。`);
        result.identity = ref('identity-templates', primary.templateIdentityId);
        if (primary.hint !== undefined) result.identityHint = primary.hint;
      }
    }
    const fallbacks = chain.map(entry => ({ id: ref('identity-templates', entry.templateIdentityId, false), hint: entry.hint }));
    delete result.fallbackIdentities;
    delete result.fallbackIdentityHints;
    if (fallbacks.length) result.fallbackIdentities = fallbacks.map(({ id }) => id);
    const hints = fallbacks.flatMap(({ id, hint }) => hint === undefined ? [] : [[String(id), hint]]);
    if (hints.length) result.fallbackIdentityHints = Object.fromEntries(hints);
    for (const key of ['tools', 'sharedTools']) {
      const selections = result[key];
      if (!Array.isArray(selections)) continue;
      result[key] = selections.map(value => {
        const tool = fields(value);
        if (tool.kind === 'skill' || tool.kind === 'mcp') return { ...tool, id: ref(tool.kind === 'skill' ? 'skills' : 'mcps', tool.id) };
        if (strict) throw error('INVALID_PACKAGE_REF', '市场工具依赖必须是 Skill 或 MCP。');
        return value;
      });
    }
    return result;
  }
  const mapped = references(document);
  if (Array.isArray(mapped.members)) mapped.members = mapped.members.map(member => references(fields(member)));
  return mapped;
}

export function boundDocument(type: ResourceType, id: string, source: Document, bindings: ResourceBindings,
  strict = true, omitted?: ReadonlySet<string>): Document {
  if (type === 'skill') return source;
  if (type === 'mcp') return { ...source, id };
  const { id: _sourceId, updatedAt: _timestamp, ...mapped } = applyBindings(source, bindings, strict, omitted);
  if (type === 'identity_template') {
    const { recommendedPermissionMode: _recommendation, permissionMode: _legacyPermission, marketRecommendations: _local, ...identity } = mapped;
    return { ...identity, id };
  }
  if (type === 'group_template' && Array.isArray(mapped.members)) {
    mapped.members = mapped.members.map(value => {
      const { permissionMode, ...member } = fields(value);
      if (permissionMode === undefined || permissionMode === 'inherit') return member;
      if (!isExecutionPermissionMode(permissionMode)) throw error('INVALID_PACKAGE_ENTRY', '项目组模板成员执行权限无效。');
      return { ...member, permissionMode };
    });
  }
  return mapped;
}

