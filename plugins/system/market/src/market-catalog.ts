import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { failedPrecondition, isVortexError, unavailable, type NetworkEgressEndpoint, type PluginLogger } from '@hikoo-core/ai-law-contracts';
import { marketCatalogCacheDir, marketPackageCacheDir, marketStateDir, validateMarketMirrorUrl } from '@hikoo-core/ai-scroll-spec';
import { communityBuildSchema, communityMaterialSchema, communityPublisherSchema, communityRevocationsSchema, communitySpkiSha256, readJsonFile, writeJsonAtomic, z,
  type SignedCommunityRevocations } from '@hikoo-core/ai-tide-core';
import { systemProxyFor } from '@hikoo-core/ai-tide-core/net';
import type { MarketCatalogItem, MarketPackageType, MarketPin } from '@hikoo-plugins/system-shared';
import {
  marketRepo, checkClosure, checkManifest, checkSuccessor, fullCommit, hash, manifestSchema, packageDigest, parseCatalogJson, parseCatalogSchema, pinSchema,
  readIndex, releaseKey, requireCatalog, withdrawn, mcpUpstreamSchema, skillForkSchema, skillUpstreamSchema,
  packageId, type MarketManifest, type MarketPackageFile, type MarketResolved, type CatalogIndex, type CatalogRelease, type VerifiedMarketPackage,
} from '@hikoo-plugins/system-shared';
import { sealedSkillEntry } from '@hikoo-plugins/system-shared';
import { deriveCardProfile, sealedIdentityAvatar, sealedIdentityName, sealedPurposeTemplate, type MarketCardProfile } from '@hikoo-plugins/system-shared';
import { isPurposeTemplate } from '@hikoo-plugins/system-shared';
import type { TemplateType } from '@hikoo-plugins/system-shared';
import { marketGitUnavailable } from './error-registry.js';

export type { MarketManifest, MarketPackageFile, MarketResolved, VerifiedMarketPackage } from '@hikoo-plugins/system-shared';
type InstallationItem = CatalogIndex['items'][number] & Pick<MarketCatalogItem, 'type' | 'upstream'>;
type CatalogItemWithProfile = InstallationItem & { card_profile?: MarketCardProfile };
type CatalogRef = { tip: string; revocations?: SignedCommunityRevocations;
  publishers: Map<string, Promise<z.infer<typeof communityPublisherSchema>>> };
export type { MarketPin } from '@hikoo-plugins/system-shared';

const exec = promisify(execFile);
const official = 'https://github.com/' + marketRepo + '.git';
const accepted = 'refs/hikoo/market/accepted';
const emptySha = '0'.repeat(40);
const utf8 = new TextDecoder('utf-8', { fatal: true });
// Match the Market intake package budget.
const maxPackageBytes = 100 * 1024 ** 2;
const memoryCacheEntries = 256;
const memoryCacheBytes = 64 * 1024 ** 2;
const diskCacheEntries = 512;
const diskPackageBytes = 32 * 1024 ** 2;
const frameMagic = Buffer.from('HPK1');
const frameHeader = z.object({ id: z.string(), version: z.string(), commit_sha: z.string(), content_sha256: z.string(),
  files: z.array(z.object({ path: z.string(), mode: z.string(), length: z.number().int().nonnegative() })),
});
const gitMissing = (error: unknown) => isVortexError(error) && error.details?.code === 'GIT_NOT_INSTALLED';
const missingClt = /^\s*(?:xcrun:\s*error:\s*(?:(?:invalid\s+)?active developer path|missing\s+DEVELOPER_DIR\s+path)|xcode-select:\s*note:\s*no developer tools were found|xcode-select\s+--install\s*$)/im;

async function runGit(dir: string, args: string[], env = process.env, signal?: AbortSignal): Promise<Buffer> {
  const maxBuffer = args[0] === 'cat-file' && args[1] === 'blob' ? maxPackageBytes : 64 * 1024 ** 2;
  const result = await exec('git', ['--no-replace-objects', '-C', dir, ...args], {
    encoding: 'buffer', maxBuffer, timeout: 90_000, windowsHide: true, signal,
    env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
  }).catch((error: NodeJS.ErrnoException & { stderr?: Buffer }) => {
    if (error.code === 'ENOENT' || (process.platform === 'darwin' && missingClt.test(String(error.stderr ?? '')))) {
      throw marketGitUnavailable();
    }
    throw error;
  });
  return result.stdout;
}

const git = (dir: string, ...args: string[]) => runGit(dir, args);

async function gitProxyEnv(source: string, endpoint?: () => Promise<NetworkEgressEndpoint | undefined>) {
  const route = await endpoint?.().catch(error => {
    if (isVortexError(error) && ['NOT_FOUND', 'UNAVAILABLE'].includes(error.code)) return undefined;
    throw error;
  });
  const proxy = route?.mode === 'direct' ? undefined
    : route ? { url: route.url, auth: undefined } : await systemProxyFor(new URL(source));
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:https?|all|no)_proxy$/i.test(key)) delete env[key];
  }
  if (proxy?.url) {
    const url = new URL(proxy.url);
    if (proxy.auth) {
      url.username = proxy.auth.username;
      url.password = proxy.auth.password;
    }
    Object.assign(env, { https_proxy: url.href, http_proxy: url.href });
  }
  return env;
}

async function readGitObject(dir: string, message: string, ...args: string[]): Promise<Buffer> {
  const bytes = await git(dir, ...args).catch(error => { if (gitMissing(error)) throw error; });
  requireCatalog(bytes, message);
  return bytes;
}

function safePath(name: string) {
  return !!name && !path.win32.isAbsolute(name) && !/[\\:\x00-\x1f\x7f]/.test(name) &&
    name.split('/').every(part => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
}
function checkLinks(files: MarketPackageFile[]) {
  const byPath = new Map(files.map(file => [file.path, file]));
  requireCatalog(byPath.size === files.length, 'Market 包含重复文件路径');
  const directories = new Set<string>();
  for (const file of files) {
    for (let dir = path.posix.dirname(file.path); dir !== '.'; dir = path.posix.dirname(dir)) {
      requireCatalog(!byPath.has(dir), 'Market 文件与目录路径冲突 ' + dir);
      directories.add(dir);
    }
  }
  for (const link of files.filter(file => file.mode === '120000')) {
    let components = link.path.split('/'), location = '', hops = 0;
    while (components.length) {
      location = path.posix.join(location, components.shift()!);
      const current = byPath.get(location);
      if (current?.mode === '120000') {
        const target = utf8.decode(current.bytes);
        requireCatalog(target && !path.win32.isAbsolute(target) && !/[\\:\x00-\x1f]/.test(target), 'Market 包内链接无效 ' + link.path);
        const destination = path.posix.join(path.posix.dirname(location), target);
        requireCatalog(safePath(destination) && ++hops <= 40, 'Market 包内链接越界或循环 ' + link.path);
        components = [...destination.split('/'), ...components];
        location = '';
      } else {
        requireCatalog(directories.has(location) || (current && !components.length), 'Market 包内链接目标不存在 ' + link.path);
      }
    }
  }
}

function decodePackageFrame(row: CatalogRelease, frame: Buffer): MarketPackageFile[] {
  requireCatalog(frame.length >= 8 && frame.subarray(0, 4).equals(frameMagic), 'Market 缓存帧头无效');
  let offset = 8 + frame.readUInt32BE(4);
  requireCatalog(offset <= frame.length, 'Market 缓存帧头不完整');
  const header = frameHeader.parse(JSON.parse(utf8.decode(frame.subarray(8, offset))));
  requireCatalog(header.id === row.id && header.version === row.version && header.commit_sha === row.commit_sha &&
    header.content_sha256 === row.content_sha256, 'Market 缓存帧不匹配封存发行');
  const files = header.files.map(({ path, mode, length }) => {
    requireCatalog(length <= frame.length - offset, 'Market 缓存文件不完整 ' + path);
    const bytes = frame.subarray(offset, offset + length);
    offset += length;
    return { path, mode, bytes };
  });
  requireCatalog(offset === frame.length, 'Market 缓存帧存在多余数据');
  return files;
}

function verifyPackageFiles(row: CatalogRelease, files: MarketPackageFile[]): VerifiedMarketPackage {
  for (const file of files) {
    requireCatalog(/^(100644|100755|120000)$/.test(file.mode) && safePath(file.path), row.id + ' 包含不支持的文件对象或路径');
  }
  requireCatalog(packageDigest(files, row.dependency_lock) === row.content_sha256, releaseKey(row) + ' 的文件或 dependency_lock 摘要不匹配');
  checkLinks(files);
  const regular = new Map(files.filter(f => f.mode !== '120000').map(f => [f.path, f]));
  const data = regular.get('manifest.json');
  requireCatalog(data, row.id + ' 缺少普通文件 manifest.json');
  const manifest = parseCatalogJson(manifestSchema, data.bytes, '市场资源清单');
  requireCatalog(manifest.id === row.id && manifest.version === row.version, releaseKey(row) + ' 的包内 id 或 version 不匹配');
  checkManifest(manifest);
  if (manifest.type === 'skill' && manifest.entrypoints.skill === sealedSkillEntry) {
    const payload = files.filter(f => f.path.startsWith('payload/')).map(f => ({ ...f, path: f.path.slice(8) }));
    requireCatalog(regular.has('readme.md') && files.length === payload.length + 2, row.id + ' 的包元数据与 Skill payload 未隔离');
    checkLinks(payload);
    const upstream = manifest.upstream === undefined ? undefined : parseCatalogSchema(skillUpstreamSchema, manifest.upstream, 'Skill upstream');
    const fork = manifest.forked_from === undefined ? undefined : parseCatalogSchema(skillForkSchema, manifest.forked_from, 'Skill forked_from');
    requireCatalog(isDeepStrictEqual(upstream, row.upstream) && isDeepStrictEqual(fork, row.forked_from) &&
      (!upstream || packageDigest(payload, []) === upstream.subtree_sha256), row.id + ' 的封存来源或 payload 摘要不一致');
  } else if (manifest.type === 'mcp' && ((manifest.upstream && typeof manifest.upstream === 'object' && 'origin' in manifest.upstream) || row.upstream)) {
    const upstream = parseCatalogSchema(mcpUpstreamSchema, manifest.upstream, 'MCP upstream');
    const fork = manifest.forked_from === undefined ? undefined : parseCatalogSchema(skillForkSchema, manifest.forked_from, 'MCP forked_from');
    requireCatalog(isDeepStrictEqual(upstream, row.upstream) && isDeepStrictEqual(fork, row.forked_from), row.id + ' 的 MCP 封存来源与发行不符');
  }
  const source = manifest.owner_github === 'official' ? 'official' : 'community';
  requireCatalog(!row.source || source === row.source, row.id + ' 的包来源与发行不符');
  for (const name of Object.values(manifest.entrypoints)) {
    const rel = path.posix.normalize(name);
    requireCatalog(safePath(rel) && regular.has(rel), row.id + ' 入口缺少包内普通文件 ' + name);
  }
  return { ...row, source, manifest, files };
}

/** The accepted Git ref moves after a complete catalog validation. */
export class MarketCatalog {
  private readonly cache: string;
  private readonly packageCache: string;
  private readonly refreshState: string;
  private readonly lifetime = new AbortController();
  private readonly source: string;
  private readonly documents = new Map<string, CatalogIndex>();
  private readonly projections = new WeakMap<CatalogIndex, Map<string, Promise<CatalogItemWithProfile>>>();
  private readonly refs = new WeakMap<CatalogIndex, CatalogRef>();
  private readonly packages = new Map<string, { pkg: VerifiedMarketPackage; bytes: number }>();
  private readonly inFlightPackages = new Map<string, Promise<VerifiedMarketPackage>>();
  private packageBytes = 0;
  private pruning = Promise.resolve();
  private initializing?: Promise<void>;
  private refreshing?: Promise<CatalogIndex>;

  constructor(homeDir: string, source = process.env.HIKOO_MARKET_REPO || official,
    private readonly verifyRevocations?: (value: SignedCommunityRevocations) => Promise<unknown>,
    private readonly egressEndpoint?: () => Promise<NetworkEgressEndpoint | undefined>,
    private readonly options: { now?: () => number; onRefreshed?: (tip: string) => void; logger?: Pick<PluginLogger, 'warn'>;
      mirrorUrl?: () => Promise<string | undefined> } = {}) {
    requireCatalog(source === official || path.isAbsolute(source), 'HIKOO_MARKET_REPO 必须为只读 Git 检出或 Market 官方地址');
    this.cache = marketCatalogCacheDir(homeDir);
    this.packageCache = marketPackageCacheDir(homeDir);
    this.refreshState = path.join(marketStateDir(homeDir), 'catalog-refresh-state.json');
    this.source = source;
  }

  private async initialize() {
    try { await access(path.join(this.cache, 'HEAD')); } catch {
      await mkdir(this.cache, { recursive: true });
      await git(this.cache, 'init', '--bare', '--quiet', '.');
    }
  }
  private async current() {
    // A loose ref is atomic and lets local reads see refreshes made by another process.
    const loose = await readFile(path.join(this.cache, accepted), 'utf8').catch(() => undefined);
    if (loose && fullCommit.safeParse(loose.trim()).success) return loose.trim();
    return (await git(this.cache, 'for-each-ref', '--format=%(objectname)', accepted)).toString().trim();
  }
  private async localTip() {
    try { await access(path.join(this.cache, 'HEAD')); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    return this.current();
  }
  private async document(commit: string): Promise<CatalogIndex> {
    const known = this.documents.get(commit);
    if (known) return known;
    const read = (file: string) => readGitObject(this.cache, `缺少必需的 ${file}`, 'cat-file', 'blob', commit + ':' + file);
    const [index, taxonomy] = await Promise.all(['manifest.json', 'taxonomy.json'].map(read));
    const value = readIndex(index, taxonomy);
    let revocations: SignedCommunityRevocations | undefined;
    if (value.revocations) {
      const [bytes, signature] = await Promise.all(['revocations.json', 'revocations.json.sig'].map(read));
      const { sha256, ...registered } = value.revocations;
      requireCatalog(hash(bytes) === sha256 && signature.length === 64 &&
        isDeepStrictEqual(registered, parseCatalogJson(communityRevocationsSchema, bytes, '市场吊销清单')),
      'Market 目录和签名吊销载荷不一致');
      revocations = { catalogHeadSha: commit, payload: bytes.toString('base64'), signature: signature.toString('base64') };
    }
    this.refs.set(value, { tip: commit, revocations, publishers: new Map() });
    this.documents.clear();
    this.documents.set(commit, value);
    return value;
  }
  private async refresh(): Promise<CatalogIndex> {
    const incoming = 'refs/hikoo/market/incoming/' + randomUUID();
    const remote = this.source === official;
    const sourceRef = remote ? 'refs/heads/main' : 'HEAD';
    const { signal } = this.lifetime;
    try {
      // Fetch into a private ref so simultaneous processes cannot change each other's candidate.
      const source = remote ? validateMarketMirrorUrl(await this.options.mirrorUrl?.()) ?? official : this.source;
      const env = remote ? await gitProxyEnv(source, this.egressEndpoint) : undefined;
      await runGit(this.cache, ['-c', 'gc.auto=0', 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules',
        '--', source, sourceRef + ':' + incoming], env, signal);
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (gitMissing(error)) throw error;
      throw unavailable('市场目录拉取失败，请检查网络连接或目录源后重试。', { code: 'MARKET_CATALOG_FETCH_FAILED', userFacing: true });
    }
    try {
      const commit = await readGitObject(this.cache, '市场目录提交对象无效', 'rev-parse', '--verify', incoming + '^{commit}');
      const tip = parseCatalogSchema(fullCommit, commit.toString().trim(), '市场目录提交');
      const candidate = await this.document(tip);
      let changed = false;
      // Compare-and-swap the ref. A competing sync may already have advanced the accepted revision.
      for (;;) {
        const prior = await this.current();
        if (prior === tip) break;
        if (prior) checkSuccessor(await this.document(prior), candidate);
        const revocations = this.refs.get(candidate)?.revocations;
        if (revocations) await this.verifyRevocations?.(revocations);
        signal.throwIfAborted();
        try {
          await git(this.cache, 'update-ref', accepted, tip, prior || emptySha);
          this.documents.clear();
          this.documents.set(tip, candidate);
          changed = true;
          break;
        } catch (error) {
          if (prior === await this.current()) throw error;
        }
      }
      if (!signal.aborted) {
        await writeJsonAtomic(this.refreshState, { lastRefreshedAtMs: (this.options.now ?? Date.now)(), tip })
          .catch(error => this.options.logger?.warn('市场目录刷新时间未能保存。', { reason: String(error) }));
        if (changed && !signal.aborted) this.options.onRefreshed?.(tip);
      }
      return candidate;
    } finally {
      await git(this.cache, 'update-ref', '-d', incoming);
    }
  }
  private async snapshot(refresh: boolean, useLocal?: (index: CatalogIndex) => boolean): Promise<CatalogIndex> {
    this.lifetime.signal.throwIfAborted();
    this.initializing ??= this.initialize().finally(() => { this.initializing = undefined; });
    await this.initializing;
    this.lifetime.signal.throwIfAborted();
    if (!refresh) {
      const tip = await this.current();
      if (tip) {
        const index = await this.document(tip);
        if (!useLocal || useLocal(index)) return index;
      }
    }
    this.lifetime.signal.throwIfAborted();
    if (!this.refreshing) this.refreshing = this.refresh().finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }
  async lastRefreshedAtMs(): Promise<number | undefined> {
    const saved = await readJsonFile<{ lastRefreshedAtMs?: number }>(this.refreshState).catch(() => undefined);
    const last = saved?.lastRefreshedAtMs;
    return typeof last === 'number' && Number.isFinite(last) && last >= 0 && await this.localTip() ? last : undefined;
  }

  async refreshRemote(): Promise<void> {
    await this.snapshot(true);
  }

  async dispose(): Promise<void> {
    this.lifetime.abort();
    await this.refreshing?.catch(() => {});
  }

  async list(refresh = false, types?: readonly MarketPackageType[]) {
    return this.listIndex(await this.snapshot(refresh), types);
  }

  async listLocal() {
    const tip = await this.localTip();
    if (tip) return this.listIndex(await this.document(tip));
  }

  private async listIndex(index: CatalogIndex, types?: readonly MarketPackageType[]) {
    const items = await this.projectItems(index, types);
    return structuredClone({ ...index, items, item_count: items.length,
      releases: index.releases.filter(row => packageId.safeParse(row.id).success),
      rollbacks: index.rollbacks.filter(row => packageId.safeParse(row.id).success) });
  }

  async acceptedIndex(refresh = false): Promise<CatalogIndex> {
    return structuredClone(await this.snapshot(refresh));
  }

  async acceptedPackage(id: string, refresh = false): Promise<{ item: CatalogIndex['items'][number]; pkg: VerifiedMarketPackage } | null> {
    const root = await this.snapshot(refresh);
    const item = root.items.find(row => row.id === id);
    if (!item) return null;
    const release = root.releases.find(row => releaseKey(row) === releaseKey(item) && row.commit_sha === item.commit_sha);
    if (!release || withdrawn(release, root.rollbacks)) return null;
    const pkg = await this.readPackage(release);
    return { item: structuredClone(item), pkg };
  }

  // Catalog rows and names are tied to the same verified release and dependency lock.
  private async projectItems(index: CatalogIndex, types?: readonly MarketPackageType[]): Promise<CatalogItemWithProfile[]> {
    let projections = this.projections.get(index);
    if (!projections) this.projections.set(index, projections = new Map());
    const releases = new Map(index.releases.map(row => [releaseKey(row), row]));
    const packages = new Map<CatalogRelease, Promise<VerifiedMarketPackage>>();
    const packageAt = (release: CatalogRelease) => {
      let sealed = packages.get(release);
      if (!sealed) {
        sealed = this.readPackage(release);
        packages.set(release, sealed);
      }
      return sealed;
    };
    const items: CatalogItemWithProfile[] = [];
    for (const row of index.items) {
      if (row.type === 'scenario' || row.type === 'judge' || types && !types.includes(row.type)) continue;
      let projection = projections.get(row.id);
      if (!projection) {
        projection = this.projectItem({ ...row, type: row.type }, releases, packageAt);
        projections.set(row.id, projection);
      }
      items.push(await projection);
    }
    return items;
  }

  private async projectItem(row: CatalogIndex['items'][number] & Pick<MarketCatalogItem, 'type'>, releases: Map<string, CatalogRelease>,
    packageAt: (release: CatalogRelease) => Promise<VerifiedMarketPackage>): Promise<CatalogItemWithProfile> {
    const { card_profile: _unverified, upstream: rawUpstream, ...metadata } = row;
    const item: InstallationItem = metadata;
    const release = releases.get(releaseKey(row));
    if (row.type === 'skill' || row.type === 'mcp') {
      if (release?.upstream) item.upstream = release.upstream;
    } else if (rawUpstream && typeof rawUpstream === 'object' && !Array.isArray(rawUpstream)) {
      item.upstream = rawUpstream as Record<string, unknown>;
    }
    let profile: MarketCardProfile | undefined;
    if (isPurposeTemplate(item.type)) {
      try {
        requireCatalog(release && release.commit_sha === item.commit_sha && release.content_sha256 === item.content_sha256,
          '卡片对应的活动版本与发行记录不一致');
        const pkg = await packageAt(release);
        requireCatalog(pkg.manifest.type === item.type, '卡片资源类型与封存原件不一致');
        checkClosure(release, pkg.manifest, releases);
        const lockedIdentity = async (id: string) => {
          const pin = release.dependency_lock.find(dep => dep.id === id);
          const locked = pin && releases.get(releaseKey(pin));
          if (locked && locked.commit_sha === pin.commit_sha && locked.content_sha256 === pin.content_sha256)
            return packageAt(locked).catch(() => undefined);
        };
        let models: Map<string, string> | undefined;
        if (pkg.manifest.type === 'group_template') {
          const lockedModels = await Promise.all((pkg.manifest.dependencies.identity_templates ?? []).map(async id => {
            const identity = await lockedIdentity(id);
            const model = identity && sealedPurposeTemplate(identity, 'identity_template')?.model;
            return typeof model === 'string' && model.trim() ? [id, model] as const : undefined;
          }));
          models = new Map(lockedModels.filter(row => row !== undefined));
        }
        profile = deriveCardProfile(pkg, models);
        if (profile?.kind === 'secretary_template') {
          const identity = await lockedIdentity(profile.identity_id);
          if (identity) {
            profile.identity_name = sealedIdentityName(identity);
            if (!profile.avatar) {
              const depAvatar = sealedIdentityAvatar(identity);
              if (depAvatar) profile.avatar = depAvatar;
            }
          }
        }
      } catch {
        // The basic catalog remains usable when a sealed composition cannot be verified.
        profile = undefined;
      }
    }
    return profile ? { ...item, card_profile: profile } : item;
  }
  private async readGitPackage(row: CatalogRelease): Promise<VerifiedMarketPackage> {
    const failure = `${releaseKey(row)} 的封存包对象缺失或不可读`;
    const tree = await readGitObject(this.cache, failure, 'ls-tree', '-r', '-z', row.commit_sha, '--', row.id);
    const prefix = row.id + '/';
    const entries = utf8.decode(tree).split('\0').filter(Boolean).map(line => {
      const tab = line.indexOf('\t');
      const [mode, type, oid] = line.slice(0, tab).split(' ');
      const name = line.slice(tab + 1);
      requireCatalog(tab >= 0 && type === 'blob' && fullCommit.safeParse(oid).success && name.startsWith(prefix),
        row.id + ' 包含不支持的文件对象或路径');
      return { mode, oid, path: name.slice(prefix.length) };
    });
    const files: MarketPackageFile[] = [];
    for (let i = 0; i < entries.length; i += 8) {
      files.push(...await Promise.all(entries.slice(i, i + 8).map(async f => ({
        path: f.path, mode: f.mode, bytes: await readGitObject(this.cache, failure, 'cat-file', 'blob', f.oid),
      }))));
    }
    return verifyPackageFiles(row, files);
  }

  private async readDiskPackage(row: CatalogRelease, file: string): Promise<VerifiedMarketPackage | undefined> {
    try {
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await handle.stat();
        requireCatalog(info.isFile() && info.size <= diskPackageBytes, 'Market 缓存文件类型或大小无效');
        return verifyPackageFiles(row, decodePackageFrame(row, await handle.readFile()));
      } finally {
        await handle.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') await unlink(file).catch(() => undefined);
    }
  }

  private async writeDiskPackage(pkg: VerifiedMarketPackage, file: string, bytes: number) {
    if (bytes > diskPackageBytes) return;
    const { id, version, commit_sha, content_sha256, files } = pkg;
    const header = Buffer.from(JSON.stringify({ id, version, commit_sha, content_sha256,
      files: files.map(({ path, mode, bytes }) => ({ path, mode, length: bytes.length })),
    }));
    if (bytes + 8 + header.length > diskPackageBytes) return;
    const prefix = Buffer.alloc(8);
    frameMagic.copy(prefix);
    prefix.writeUInt32BE(header.length, 4);
    const temp = path.join(this.packageCache, '.tmp-' + randomUUID());
    try {
      await mkdir(this.packageCache, { recursive: true, mode: 0o700 });
      await writeFile(temp, Buffer.concat([prefix, header, ...files.map(file => file.bytes)]), { flag: 'wx', mode: 0o600 });
      await rename(temp, file);
    } catch {
      await unlink(temp).catch(() => undefined);
      return;
    }
    this.pruning = this.pruning.then(() => this.pruneDiskCache()).catch(() => undefined);
  }

  private async pruneDiskCache() {
    const files = (await readdir(this.packageCache, { withFileTypes: true }))
      .filter(entry => entry.isFile() && /^[a-f0-9]{64}\.hpk$/.test(entry.name));
    if (files.length <= diskCacheEntries) return;
    const entries = await Promise.all(files.map(async ({ name }) => {
      const file = path.join(this.packageCache, name);
      const info = await stat(file).catch(() => undefined);
      return { file, mtime: info?.mtimeMs ?? 0 };
    }));
    entries.sort((a, b) => a.mtime - b.mtime);
    await Promise.all(entries.slice(0, entries.length - diskCacheEntries).map(({ file }) => unlink(file).catch(() => undefined)));
  }

  private async loadPackage(key: string, row: CatalogRelease) {
    const file = path.join(this.packageCache, row.content_sha256 + '.hpk');
    const disk = await this.readDiskPackage(row, file);
    const pkg = disk ?? await this.readGitPackage(row);
    const bytes = pkg.files.reduce((total, file) => total + file.bytes.length, 0);
    if (!disk) await this.writeDiskPackage(pkg, file, bytes);
    if (bytes <= memoryCacheBytes) {
      this.packages.set(key, { pkg, bytes });
      this.packageBytes += bytes;
      for (const [oldestKey, oldest] of this.packages) {
        if (this.packages.size <= memoryCacheEntries && this.packageBytes <= memoryCacheBytes) break;
        this.packages.delete(oldestKey);
        this.packageBytes -= oldest.bytes;
      }
    }
    return pkg;
  }

  private async readPackage(row: CatalogRelease): Promise<VerifiedMarketPackage> {
    const key = [row.id, row.version, row.commit_sha, row.content_sha256].join('\0');
    const cached = this.packages.get(key);
    let pkg: VerifiedMarketPackage;
    if (cached) {
      this.packages.delete(key);
      this.packages.set(key, cached);
      pkg = cached.pkg;
    } else {
      const pending = this.inFlightPackages.get(key) ??
        this.loadPackage(key, row).finally(() => { this.inFlightPackages.delete(key); });
      this.inFlightPackages.set(key, pending);
      pkg = await pending;
    }
    const { manifest, files, source } = pkg;
    requireCatalog(!row.source || source === row.source, row.id + ' 的包来源与发行不符');
    const { communityMaterial: _unverified, ...release } = row;
    // Callers own their metadata and share the sealed file bytes.
    return { ...structuredClone({ ...release, manifest }), source, files: files.map(file => ({ ...file })) };
  }

  private async communityPackage(verified: VerifiedMarketPackage, root: CatalogIndex) {
    const release = verified.community, ref = this.refs.get(root), manifest = verified.manifest;
    requireCatalog(release && ref?.revocations, '社区可执行发行缺少经审核的身份或吊销信息');
    requireCatalog(release.native_plugin_id === manifest.native_plugin_id && release.owner_github_id === manifest.owner_github_id &&
      release.owner_namespace_slug === manifest.owner_namespace_slug && release.target_id === manifest.compat.target_id,
    '社区插件的封存身份与目录记录不符');
    const owner = release.owner_github_id;
    let publisher = ref.publishers.get(owner);
    if (!publisher) {
      publisher = readGitObject(this.cache, '缺少社区发布者登记册 ' + owner, 'cat-file', 'blob', ref.tip + ':publishers/' + owner + '.json')
        .then(bytes => parseCatalogJson(communityPublisherSchema, bytes, '市场发布者登记册'))
        .catch(error => { ref.publishers.delete(owner); throw error; });
      ref.publishers.set(owner, publisher);
    }
    const registry = await publisher;
    const key = registry.keys.find(row => row.spki_sha256 === release.signer_spki_sha256);
    const pem = verified.files.find(file => file.path === manifest.entrypoints.publisher_key && file.mode !== '120000')?.bytes;
    requireCatalog(registry.owner_github_id === release.owner_github_id && registry.owner_namespace_slug === release.owner_namespace_slug &&
      key && pem && utf8.decode(pem).trim() === key.spki_pem.trim() && communitySpkiSha256(key.spki_pem) === release.signer_spki_sha256,
    '社区发行公钥与发布者登记不符');
    return parseCatalogSchema(communityMaterialSchema, { pin: { id: verified.id, version: verified.version, commit: verified.commit_sha },
      release, publisherPem: key.spki_pem, publisherKeyStatus: key.status, ownerGithub: registry.owner_github,
      build: parseCatalogSchema(communityBuildSchema, manifest.provenance, '社区发行构建信息'),
      egressHosts: manifest.compat.egress_hosts, revocations: ref.revocations }, '社区发行校验材料');
  }

  /** Withdrawal does not make an installed merge ancestor unreadable. */
  async approvedBase(input: MarketPin & { content_sha256: string }, type: 'skill' | 'mcp' | 'identity_template' | TemplateType): Promise<VerifiedMarketPackage> {
    const pin = pinSchema.parse(input);
    const find = (index: CatalogIndex) => index.releases.find(row => releaseKey(row) === releaseKey(pin) && row.commit_sha === pin.commit);
    const row = find(await this.snapshot(false, index => !!find(index)));
    requireCatalog(row && row.content_sha256 === input.content_sha256, '未找到匹配安装记录的 Market 封存版本');
    const pkg = await this.readPackage(row);
    requireCatalog(pkg.manifest.type === type, '安装记录的基线与资源类型不一致');
    return pkg;
  }
  skillBase(input: MarketPin & { content_sha256: string }) { return this.approvedBase(input, 'skill'); }
  mcpBase(input: MarketPin & { content_sha256: string }) { return this.approvedBase(input, 'mcp'); }
  identityBase(input: MarketPin & { content_sha256: string }) { return this.approvedBase(input, 'identity_template'); }
  templateBase(input: MarketPin & { content_sha256: string }, type: TemplateType) { return this.approvedBase(input, type); }
  async resolve(input: MarketPin, { refresh = false }: { refresh?: boolean } = {}): Promise<MarketResolved> {
    const pin = pinSchema.parse(input);
    const key = releaseKey(pin);
    const root = await this.snapshot(refresh, index => withdrawn(pin, index.rollbacks) || (
      index.items.some(item => item.id === pin.id) &&
      index.releases.some(row => releaseKey(row) === key && row.commit_sha === pin.commit)));
    requireCatalog(!withdrawn(pin, root.rollbacks), key + ' 已撤回');
    const active = new Map(root.items.map(item => [item.id, item]));
    const releases = new Map(root.releases.map(row => [releaseKey(row), row]));
    requireCatalog(active.has(pin.id), 'Market id 未上架或已下架 ' + pin.id);
    const selected = releases.get(key);
    requireCatalog(selected, 'Market version 未发行 ' + key);
    if (selected.commit_sha !== pin.commit) {
      throw failedPrecondition('Market commit 与封存版本不匹配 ' + key + '。', { code: 'PIN_MISMATCH', userFacing: true });
    }
    const packages = new Map<string, VerifiedMarketPackage>(), visiting = new Set<string>();
    const visit = async (row: CatalogRelease): Promise<void> => {
      const existing = packages.get(row.id);
      if (existing) {
        requireCatalog(existing.version === row.version && existing.commit_sha === row.commit_sha, 'Market 依赖版本冲突 ' + row.id);
        return;
      }
      requireCatalog(!visiting.has(row.id), 'Market 循环依赖 ' + row.id);
      requireCatalog(!withdrawn(row, root.rollbacks), releaseKey(row) + ' 已撤回');
      requireCatalog(active.has(row.id), row.id + ' 已下架');
      visiting.add(row.id);
      const verified = await this.readPackage(row);
      if (verified.source === 'community' && ['channel', 'harness_adapter'].includes(verified.manifest.type)) {
        requireCatalog(row.id === pin.id && row.dependency_lock.length === 0, '普通资源不可隐式采用社区可执行插件');
        verified.communityMaterial = await this.communityPackage(verified, root);
      }
      const latest = active.get(row.id)!;
      if (latest.version === row.version) {
        requireCatalog(latest.source === verified.source && latest.type === verified.manifest.type &&
          latest.owner_github === verified.manifest.owner_github && isDeepStrictEqual(latest.dependencies, verified.manifest.dependencies) &&
          isDeepStrictEqual(latest.compat, verified.manifest.compat) && isDeepStrictEqual(latest.entrypoints, verified.manifest.entrypoints),
          row.id + ' 的包描述与活动索引不一致');
      }
      checkClosure(row, verified.manifest, releases);
      const pins = new Map(row.dependency_lock.map(dep => [dep.id, dep]));
      for (const id of new Set(Object.values(verified.manifest.dependencies).flat())) await visit(releases.get(releaseKey(pins.get(id)!))!);
      visiting.delete(row.id);
      packages.set(row.id, verified);
    };
    await visit(selected);
    return { catalog_revision: root.catalog_revision, packages: [...packages.values()] };
  }
}
