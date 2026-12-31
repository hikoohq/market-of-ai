import { lstat, mkdir, mkdtemp, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { checkId, isProviderGateway, isPublicMarketSkillPath, object, putSkill, type Document, type GatewayEntryKind,
  type ModelGroupGateway, type ProviderGateway } from '@hikoo-core/ai-scroll-spec';
import type { VerifiedMarketPackage } from './market-catalog-format.js';
import type { MarketInstallErrorCode } from './error-registry.js';
import type { MarketAuthMode, MarketChange, MarketPackageType, MarketProtocol } from './market-install-contract.js';
import { MarketInstallError, readSnapshot, type FileSnapshot } from './market-install-files.js';
import { sealedSkillEntry } from './market-skill-types.js';

export const error = (code: MarketInstallErrorCode, message: string) => new MarketInstallError(code, message);
export const text = (value: unknown) => typeof value === 'string' ? value.trim() || undefined : undefined;
export const fields = (value: unknown): Document => value === undefined || value === null ? {} : object(value, 'Market package field');
export const localSlug = (id: string) => checkId(id.slice(id.lastIndexOf('/') + 1));
export const qualify = (category: string, id: unknown) => {
  if (typeof id !== 'string' || !id) throw error('INVALID_PACKAGE_REF', '资源载荷缺少依赖 ID。');
  return id.includes('/') ? id : `${category}/${id}`;
};

export const packageTypes = ['skill', 'mcp', 'identity_template', 'group_template', 'secretary_template',
  'provider_preset', 'harness_adapter', 'channel'] as const satisfies readonly MarketPackageType[];

export function safePackagePath(path: string) {
  return path.split('/').every(part => part && part !== '.' && part !== '..' && !/[\\:\x00]/.test(part));
}

function entryPath(manifest: Document, name: string) {
  const path = text(fields(manifest.entrypoints)[name]);
  if (!path || !safePackagePath(path)) throw error('INVALID_PACKAGE_ENTRY', `Market 包缺少有效的 ${name} 入口。`);
  return path;
}

export function packageDocument(pkg: VerifiedMarketPackage, manifest: Document, name: string) {
  const path = entryPath(manifest, name);
  const entry = pkg.files.find(file => file.path === path);
  if (!entry) throw error('INVALID_PACKAGE_ENTRY', `锁定包里缺少 ${path}。`);
  return object(JSON.parse(entry.bytes.toString('utf8')), name);
}

export async function prepareSkill(pkg: VerifiedMarketPackage, manifest: Document, id: string) {
  const entry = entryPath(manifest, 'skill');
  if (posix.basename(entry) !== 'SKILL.md') throw error('INVALID_PACKAGE_ENTRY', 'Skill 入口必须是 SKILL.md。');
  const prefix = posix.dirname(entry) === '.' ? '' : posix.dirname(entry) + '/';
  const temp = await mkdtemp(join(tmpdir(), 'hikoo-market-skill-'));
  try {
    const source = join(temp, 'source'), native = join(temp, 'native');
    for (const file of pkg.files) {
      if (file.path === 'manifest.json' || !file.path.startsWith(prefix)) continue;
      const local = file.path.slice(prefix.length);
      if (!safePackagePath(local)) throw error('INVALID_PACKAGE_ENTRY', 'Skill 含有不支持的附件路径。');
      if (!isPublicMarketSkillPath(local)) continue;
      const path = join(source, ...local.split('/'));
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      if (file.mode === '120000') await symlink(file.bytes.toString('utf8'), path);
      else await writeFile(path, file.bytes, { flag: 'wx', mode: file.mode === '100755' ? 0o700 : 0o600 });
    }
    const skill = await putSkill(native, id, { directory: source }, { targetId: id });
    if (skill.warnings.length) throw error('INVALID_SKILL', 'Skill 需要有效的 name 和 description frontmatter。');
    const snapshot = await readSnapshot(skill.root);
    if (snapshot?.kind !== 'directory') throw error('INVALID_SKILL', '无法准备 Skill 文件。');
    if (entry === sealedSkillEntry) {
      const payload = await readSnapshot(source, true);
      const sidecar = snapshot.files.find(file => file.path === '.hikoo-skill.json');
      if (payload?.kind !== 'directory' || !sidecar) throw error('INVALID_SKILL', '无法读取封存载荷。');
      return { skill, snapshot: { ...payload, files: [...payload.files, sidecar] } };
    }
    return { skill, snapshot };
  } finally { await rm(temp, { recursive: true, force: true }); }
}

export const workspaceMarker = '${WORKSPACE_DIR}';
export const requiresWorkspace = (document: Document) => (Array.isArray(document.args)
  && document.args.some(arg => typeof arg === 'string' && arg.includes(workspaceMarker)))
  || (typeof document.cwd === 'string' && document.cwd.includes(workspaceMarker));

export async function mcpWorkspace(workspace?: string): Promise<string> {
  if (!workspace || !isAbsolute(workspace)) throw error('WORKSPACE_REQUIRED', '请选择一个绝对路径指向的工作区目录。');
  try {
    const directory = await realpath(workspace);
    if (!(await stat(directory)).isDirectory()) throw new Error();
    return directory;
  } catch { throw error('WORKSPACE_REQUIRED', '所选工作区目录无法读取，请重新选择。'); }
}

export async function mcpDocument(raw: Document, id: string, workspace?: string): Promise<{ document: Document; resolvedWorkspace?: string }> {
  const document = structuredClone(raw);
  const resolvedWorkspace = requiresWorkspace(document) ? await mcpWorkspace(workspace) : undefined;
  if (resolvedWorkspace) {
    if (Array.isArray(document.args)) document.args = document.args.map(arg => typeof arg === 'string' ? arg.replaceAll(workspaceMarker, resolvedWorkspace) : arg);
    if (typeof document.cwd === 'string') document.cwd = document.cwd.replaceAll(workspaceMarker, resolvedWorkspace);
  }
  for (const field of ['env', 'headers']) {
    if (document[field] === undefined) continue;
    const bindings = object(document[field], field);
    document[field] = Object.fromEntries(Object.entries(bindings).map(([key, value]) => {
      if (value && typeof value === 'object' && Object.hasOwn(value, '$secret')) return [key, { $secret: `mcp/${id}/${key}` }];
      return [key, value];
    }));
  }
  return { document: { ...document, id }, resolvedWorkspace };
}

export type GatewayChoiceSource = {
  id: string; name: string; protocol?: MarketProtocol; authMode?: MarketAuthMode;
  entryKind?: GatewayEntryKind; configConfirmed?: boolean; apiKeyConfigured?: boolean; subscriptionAuthorized?: boolean;
  endpoints?: ProviderGateway['endpoints'];
  defaultModel?: string;
  routes?: ModelGroupGateway['routes']; virtualModels?: ModelGroupGateway['virtualModels'];
  document: Document; diskDigest?: string;
};

export function groupRoutes(group: Pick<GatewayChoiceSource, 'routes' | 'virtualModels' | 'defaultModel'>, modelId?: string) {
  if (group.virtualModels?.length) {
    return group.virtualModels
      .filter(model => model.exposed !== false && (modelId === undefined || model.id === modelId))
      .flatMap(model => model.routes);
  }
  const routes = group.routes ?? [];
  if (modelId === undefined || modelId === group.defaultModel) return routes;
  return routes.filter(route => route.model === undefined || route.model === modelId);
}

export const gatewayAuthMode = (g: GatewayChoiceSource): MarketAuthMode => g.authMode ?? 'api-key';
export const gatewayAuthorized = (g: GatewayChoiceSource, all: readonly GatewayChoiceSource[] = [], modelId?: string): boolean => g.entryKind === 'group'
  ? groupRoutes(g, modelId).some(route => route.enabled !== false && all.some(provider => provider.id === route.gatewayId
    && isProviderGateway(provider) && gatewayAuthorized(provider)))
  : g.configConfirmed === true && (gatewayAuthMode(g) === 'none'
    || (gatewayAuthMode(g) === 'subscription' ? g.subscriptionAuthorized === true : g.apiKeyConfigured === true));

const hidden = /^(?:env|headers|api.?key|authorization|credentials|password|token|proxyAuth|secret)$/i;
const previewTextLimit = 64 * 1024;
export function visibleMarketValue(value: unknown, key = ''): unknown {
  if (value === undefined) return;
  if (key.split(/[.\[\]]+/).some(part => hidden.test(part))) return '已配置';
  if (Array.isArray(value)) return value.map(row => visibleMarketValue(row));
  if (value && typeof value === 'object') {
    if (Object.hasOwn(value, '$secret')) return '密钥引用';
    return Object.fromEntries(Object.entries(value).map(([name, child]) => [name, visibleMarketValue(child, name)]));
  }
  if (typeof value === 'string' && value.length > previewTextLimit) return value.slice(0, previewTextLimit) + '\n…';
  return value;
}

export function documentDifferences(before: Document | undefined, after: Document): MarketChange['fields'] {
  return [...new Set([...Object.keys(before ?? {}), ...Object.keys(after)])].sort()
    .filter(key => !isDeepStrictEqual(before?.[key], after[key]))
    .map(key => ({ path: key, before: visibleMarketValue(before?.[key], key), after: visibleMarketValue(after[key], key) }));
}

export type IdentityProfileState = 'none' | 'empty' | 'populated' | 'unsafe';

export async function identityProfileState(home: string, id: string): Promise<IdentityProfileState> {
  const root = join(home, 'browsers', id);
  let info;
  try {
    info = await lstat(root);
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return 'none';
    throw e;
  }
  if (!info.isDirectory()) return 'unsafe';
  const queue = [root];
  while (queue.length > 0) {
    const dir = queue.pop()!;
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === '.DS_Store') continue;
      if (entry.isDirectory()) queue.push(join(dir, entry.name));
      else return 'populated';
    }
  }
  return 'empty';
}

export async function identityProfileExists(home: string, id: string) {
  return (await identityProfileState(home, id)) !== 'none';
}
