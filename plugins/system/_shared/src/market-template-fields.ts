import { join, posix } from 'node:path';
import { isValidHikooId, type PluginHostBridge } from '@hikoo-core/ai-law-contracts';
import { directories, object, type Document } from '@hikoo-core/ai-scroll-spec';
import { hash, type VerifiedMarketPackage } from './market-catalog-format.js';
import { unsafeContributionText } from './market-contribution.js';
import { resourceSnapshot } from './market-install-files.js';
import { error, packageDocument } from './market-install-resources.js';
import type { McpValue } from './market-mcp-types.js';
import { providerCapabilities, providerProtocols, templateEntries, templateFields, type TemplateContribution, type TemplateCopy, type TemplateType } from './market-template-types.js';

export const identityMarketId = (value: string) => value.startsWith('identity-templates/') ? value : 'identity-templates/' + value;
export const templateSource = (pkg: VerifiedMarketPackage, type: TemplateType) => packageDocument(pkg, pkg.manifest, templateEntries[type]);
const pick = (doc: Document, keys: readonly string[]) => Object.fromEntries(keys.flatMap(key =>
  Object.hasOwn(doc, key) && doc[key] !== undefined ? [[key, doc[key]]] : []));
const revisionRoleFields = ['id', 'name', 'role', 'identity', 'identityHint', 'fallbackIdentities', 'fallbackIdentityHints', 'instructions', 'tools'] as const;
export const roleFields = [...revisionRoleFields, 'overrideAvatar'] as const;

export function publicTemplate(type: TemplateType, source: Document) {
  const result = pick(source, templateFields[type]);
  if (type === 'group_template' && Array.isArray(result.members)) {
    result.members = result.members.map(raw => pick(object(raw, '模板成员'), revisionRoleFields));
  }
  if (type === 'provider_preset' && result.capabilities) {
    result.capabilities = pick(object(result.capabilities, '供应商能力'), providerCapabilities);
  }
  return result;
}

export const templateValue = (doc: Document, field: string) => (doc[field] ?? null) as McpValue;
export function assignTemplateValue(doc: Document, field: string, value: McpValue) {
  if (value === null) delete doc[field];
  else doc[field] = value;
}

function safeText(value: string) {
  return !unsafeContributionText(value) && !/\bBearer\s+[\w.+/=-]{8,}|(?:^|\n)\s*(?:Authorization|X-API-Key|Cookie)\s*:\s*(?![<$])\S+/i.test(value);
}

export function publicTemplateValue(value: McpValue): boolean {
  if (typeof value === 'string') return safeText(value);
  if (Array.isArray(value)) return value.every(publicTemplateValue);
  return !value || typeof value !== 'object' || Object.entries(value).every(([key, entry]) => safeText(key) && publicTemplateValue(entry));
}

const required = {
  group_template: ['name', 'leadMemberId', 'rules', 'members'],
  secretary_template: ['name', 'identity', 'bio', 'soul', 'memory'],
  provider_preset: ['name', 'supportedProtocols', 'defaultAuthMode', 'capabilities'],
};
function publicDestination(value: McpValue) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || /[?#\\\s]/u.test(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.username || url.password) return false;
  try {
    const path = posix.normalize(decodeURIComponent(url.pathname));
    return safeText(path) && !/^\/[a-z]:[\\/]/i.test(path);
  } catch { return false; }
}

const MAX_PUBLIC_AVATAR_BYTES = 512 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const HOSTED_AVATAR_PATH = /^\/api\/market\/avatars\/[0-9a-f]{64}\.(?:png|jpg|webp)$/;

export function validPublicAvatarUrl(value: unknown, trustedOrigin?: string): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (value !== trimmed || !trimmed || trimmed.length > 512 || /[?#\\\s]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password || trimmed !== `${parsed.origin}${parsed.pathname}`
      || !HOSTED_AVATAR_PATH.test(parsed.pathname)) return false;
    if (trustedOrigin !== undefined && parsed.origin !== new URL(trustedOrigin).origin) return false;
    return parsed.protocol === 'https:' || (trustedOrigin !== undefined && parsed.protocol === 'http:'
      && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost'));
  } catch {
    return false;
  }
}

export function validPublicAvatarDataURI(value: unknown): boolean {
  if (typeof value !== 'string' || !value.startsWith('data:')) return false;
  const comma = value.indexOf(',');
  if (comma < 0) return false;
  const meta = value.slice(5, comma).toLowerCase();
  if (!meta.endsWith(';base64')) return false;
  const mime = meta.slice(0, -';base64'.length);
  if (mime !== 'image/png' && mime !== 'image/jpeg' && mime !== 'image/webp') return false;
  const b64 = value.slice(comma + 1);
  if (!b64.length || b64.length > Math.ceil(MAX_PUBLIC_AVATAR_BYTES / 3) * 4) return false;
  const data = Buffer.from(b64, 'base64');
  if (!data.length || data.length > MAX_PUBLIC_AVATAR_BYTES || data.toString('base64') !== b64) return false;
  if (mime === 'image/png') return data.length >= 8 && data.subarray(0, 8).equals(PNG_MAGIC);
  if (mime === 'image/jpeg') return data.length >= 3 && data.subarray(0, 3).equals(JPEG_MAGIC);
  return data.length >= 12 && data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP';
}

function validToolRefList(value: unknown, declared?: Set<string>): boolean {
  if (!Array.isArray(value) || value.length > 32) return false;
  return value.every(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const rec = entry as Record<string, unknown>;
    if (rec.kind !== 'skill' && rec.kind !== 'mcp') return false;
    const rawId = typeof rec.id === 'string' ? rec.id.trim() : '';
    const slug = rec.kind === 'skill' ? rawId.replace(/^skills\//, '') : rawId.replace(/^mcps\//, '');
    return isValidHikooId(slug) && (!declared || declared.has(rec.kind + 's/' + slug));
  });
}

export function publicTemplateField(field: string, value: McpValue, trustedOrigin?: string) {
  if (field === 'avatar') return value === null || validPublicAvatarUrl(value, trustedOrigin);
  if (field === 'members' && value !== null && (!Array.isArray(value) || !value.every(row =>
    row && typeof row === 'object' && !Array.isArray(row)
      && (row.overrideAvatar === undefined || validPublicAvatarUrl(row.overrideAvatar, trustedOrigin))))) return false;
  if (field === 'protocolUpstreamUrls') {
    return value === null || (Boolean(value && typeof value === 'object' && !Array.isArray(value))
      && Object.entries(value as Record<string, unknown>).every(([k, v]) => providerProtocols.some(p => p === k) && publicDestination(v as McpValue)));
  }
  return publicTemplateValue(value) && (field !== 'defaultUpstreamUrl' || value === null || publicDestination(value));
}

export function checkTemplateContributionAvatars(selection: TemplateContribution, trustedOrigin?: string) {
  for (const { path: [field], before, after } of selection.changes) {
    if ((field === 'avatar' || field === 'members')
      && (!publicTemplateField(field, before, trustedOrigin) || !publicTemplateField(field, after, trustedOrigin))) {
      throw error('TEMPLATE_EXPORT_UNSAFE', '头像须使用当前市场托管地址，请重新选择改动。');
    }
  }
}

function validIdentityHint(value: unknown): boolean {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && Object.entries(value).every(([key, child]) => ['name', 'harness', 'model', 'reasoningEffort'].includes(key)
      && typeof child === 'string' && child.trim()));
}

function validIdentityList(value: unknown, knownIdentity: (value: unknown) => boolean): value is string[] {
  return Array.isArray(value) && value.every(knownIdentity) && new Set(value.map(identityMarketId)).size === value.length;
}

function validFallbackHints(value: unknown, knownIdentity: (value: unknown) => boolean): boolean {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && Object.entries(value).every(([id, hint]) => knownIdentity(id) && validIdentityHint(hint)));
}

export function validTemplateField(type: TemplateType, field: string, value: McpValue, dependencies: Set<string>, trustedOrigin?: string,
  declaredTools?: Set<string>) {
  if (!templateFields[type].includes(field) || !publicTemplateField(field, value, trustedOrigin)) return false;
  if (value === null) return !required[type].includes(field);
  if (field === 'categories' || field === 'tags') return Array.isArray(value) && value.every(label => typeof label === 'string' && label.trim());
  const knownIdentity = (candidate: unknown) => typeof candidate === 'string' && dependencies.has(identityMarketId(candidate));
  if (field === 'identity') return knownIdentity(value);
  if (field === 'identityHint') return validIdentityHint(value);
  if (field === 'fallbackIdentities') return validIdentityList(value, knownIdentity);
  if (field === 'fallbackIdentityHints') return validFallbackHints(value, knownIdentity);
  if (field === 'fallback') return Boolean(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.entries(value).every(([key, child]) => key === 'mode' ? child === 'prompt' || child === 'auto'
      : key === 'maxWaitHours' && typeof child === 'number' && Number.isFinite(child) && child >= 0));
  if (field === 'leadMemberId') return isValidHikooId(value);
  if (field === 'members') {
    if (!Array.isArray(value) || !value.length) return false;
    const ids = new Set<string>();
    return value.every(row => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
      if (!Object.keys(row).every(key => roleFields.some(field => key === field)) || !isValidHikooId(row.id) ||
        ['user', 'system', 'secretary'].includes(row.id) || ids.has(row.id) || typeof row.name !== 'string' || !row.name.trim() ||
        typeof row.role !== 'string' || !knownIdentity(row.identity) ||
        (row.identityHint !== undefined && !validIdentityHint(row.identityHint)) ||
        (row.fallbackIdentities !== undefined && !validIdentityList(row.fallbackIdentities, knownIdentity)) ||
        (row.fallbackIdentityHints !== undefined && !validFallbackHints(row.fallbackIdentityHints, knownIdentity)) ||
        (row.instructions !== undefined && typeof row.instructions !== 'string') ||
        (row.tools !== undefined && !validToolRefList(row.tools, declaredTools))) return false;
      ids.add(row.id);
      return true;
    });
  }
  if (field === 'patrol') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const rec = value as Record<string, unknown>;
    return (rec.enabled === undefined || typeof rec.enabled === 'boolean')
      && (rec.memberId === undefined || isValidHikooId(rec.memberId))
      && (rec.intervalMinutes === undefined || (typeof rec.intervalMinutes === 'number' && rec.intervalMinutes >= 1 && rec.intervalMinutes <= 1440));
  }
  if (field === 'idleWatch') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const rec = value as Record<string, unknown>;
    if (rec.lanes !== undefined) {
      if (!Array.isArray(rec.lanes)) return false;
      const validLanes = rec.lanes.every(lane =>
        Boolean(lane && typeof lane === 'object' && !Array.isArray(lane))
        && typeof (lane as Record<string, unknown>).id === 'string'
        && Array.isArray((lane as Record<string, unknown>).memberIds)
        && ((lane as Record<string, unknown>).memberIds as unknown[]).every(id => isValidHikooId(id)),
      );
      if (!validLanes) return false;
    }
    return true;
  }
  if (field === 'orgChart') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const rec = value as Record<string, unknown>;
    return Boolean(rec.top && typeof rec.top === 'object' && !Array.isArray(rec.top))
      && Array.isArray(rec.squads)
      && Boolean(rec.nodes && typeof rec.nodes === 'object' && !Array.isArray(rec.nodes));
  }
  if (field === 'supportedProtocols') return Array.isArray(value) && value.length > 0 && new Set(value).size === value.length &&
    value.every(protocol => providerProtocols.some(allowed => allowed === protocol));
  if (field === 'defaultUpstreamUrl' || field === 'protocolUpstreamUrls' || field === 'avatar') return true;
  if (field === 'defaultModel') return typeof value === 'string' && value.length > 0 && value.length <= 128 && !/\s/.test(value);
  if (field === 'sharedTools') return validToolRefList(value, declaredTools);
  if (field === 'leadDispatchOnly' || field === 'allowNonLeadSecretaryContact' || field === 'dispatchOnly') return typeof value === 'boolean';
  if (field === 'patrolIntervalMinutes') return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1440;
  if (field === 'recommendedGovernance') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const rec = value as Record<string, unknown>;
    for (const [k, v] of Object.entries(rec)) {
      if (k === 'approvalMode') {
        if (v !== 'manual' && v !== 'auto-routine' && v !== 'auto-all') return false;
      } else if (k === 'permissions') {
        if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
        for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
          if (!['workspaceAndRepos', 'groupOperations', 'channelsAndPlugins'].includes(pk) || typeof pv !== 'boolean') return false;
        }
      } else return false;
    }
    return true;
  }
  if (field === 'models') {
    if (!Array.isArray(value) || value.length > 128) return false;
    return value.every(entry => {
      if (typeof entry === 'string') return entry.length > 0 && entry.length <= 128 && !/\s/.test(entry);
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
      const rec = entry as Record<string, unknown>;
      return typeof rec.id === 'string' && rec.id.length > 0 && rec.id.length <= 128 && !/\s/.test(rec.id);
    });
  }
  if (field === 'defaultAuthMode') return value === 'api-key' || value === 'none' || value === 'subscription';
  if (field === 'capabilities') return typeof value === 'object' && !Array.isArray(value) &&
    Object.entries(value).every(([key, enabled]) => providerCapabilities.some(allowed => allowed === key) && typeof enabled === 'boolean');
  return typeof value === 'string' && (!['name', 'description'].includes(field) || !!value.trim());
}

export async function nativeTemplateSnapshot(
  home: string,
  host: PluginHostBridge,
  { resourceType, localId }: TemplateCopy,
): Promise<{ revision: string; document: Document } | null> {
  if (resourceType === 'secretary_template') {
    const current = await host.callCapability<{ revision: string; document: Document } | null>(
      'groups',
      'market.secretaries.inspect',
      { id: localId },
    );
    if (!current) return null;
    const { memory: _runtimeMemory, ...document } = current.document;
    return { revision: current.revision, document };
  }
  const group = resourceType === 'group_template';
  const path = join(home, group ? 'templates/groups' : directories.gateway, localId + '.json');
  const stored = await resourceSnapshot(home, path);
  if (!stored) return null;
  if (stored.kind !== 'file') throw error('LOCAL_RESOURCE_UNSAFE', '模板副本须为本机普通文件。');
  return group
    ? { revision: hash(stored.bytes), document: object(JSON.parse(stored.bytes.toString('utf8')), '本机项目组模板') }
    : { revision: hash(stored.bytes), document: {} };
}
