import { isUtf8 } from 'node:buffer';
import { isDeepStrictEqual as equal } from 'node:util';
import { isNativeHarnessAccountId, isValidHikooId, isVortexError, resolveIdentityNameTemplate, type CoreIdentityItem, type HarnessAccountAuthStatusResult,
  type HarnessListModelsResult, type HarnessModelCatalogEntry, type PluginHostBridge } from '@hikoo-core/ai-law-contracts';
import { checkId, collectGroupModels, collectProviderModels, getGatewayIngressProtocols, isProviderGateway,
  type Document, type Gateway, type ProviderGateway } from '@hikoo-core/ai-scroll-spec';
import {
  compareVersion, documentDifferences, error, fields, fingerprint, gatewayAuthMode, gatewayAuthorized, hash, identityProfileState,
  identityReceipt, localSlug, mcpReceipt, mcpWorkspace, pendingReceiptKey, publishedPurpose, requiresWorkspace, skillReceipt, templateReceipt,
  templateReceiptKey, templateSource, text, visibleMarketValue, MarketInstallError, type GatewayChoiceSource, type IdentityInstanceReceipt, type Installations, type MarketChange,
  type MarketDependencyChange, type MarketEffectiveOptions, type MarketExecutionStepResult, type MarketHarness,
  type MarketIdentityCandidateRank, type MarketIdentityHintView, type MarketIdentitySelectionPlan, type MarketInstallOptions,
  type MarketIssue, type MarketLocalReadyIdentityOption, type MarketLocalReadyRouteOption, type MarketPreviewPackage, type MarketProtocol,
  type MarketRouteDefaultSuggestion, type MarketSeatIdentityEntry, type MarketTemplateIdentityBindingChoice,
  type MarketAdoptedType, type MarketRelease, type MarketResourceRef, type MarketReview, type MarketUpgradeCompatibility, type MarketUpgradeItem, type MergeChoice, type MergeFieldItem,
  type PendingInstallation, type PendingInstallations,
  type VerifiedMarketPackage,
} from '@hikoo-plugins/system-shared';
import { forgetAdoptedCopy, pruneMissingPresets } from './market-adopted.js';
import type { MarketCatalog } from './market-catalog.js';
import { checkModel, checkReasoningEffort, clampReasoningEffort, modelFields, modelMatchScore, supportedReasoningEfforts,
  type AdapterCapabilities } from './market-compat-check.js';
import { prepareMarketPlugin } from './market-install-plugins.js';
import type { MarketInstallStep } from './market-install-steps.js';
import { preparePreset, type SubscriptionTarget } from './market-install-presets.js';
import { omitMarketFields, threeWayMerge } from './market-merge-engine.js';
import { normalizeMcpForMarket } from './market-mcp-diff.js';
import { describeFallback, describeIdentityHint, describeMcpSource, describePackage, instanceView, packageView } from './market-package-view.js';
import {
  applyMarketResource, boundDocument, dependenciesOf, exportMarketResource, hasSelfFallback, identityRecommendations, marketResourceKind,
  packageResourceDocument, skillPackageFiles, templateIdentityChain, templateSeats, type IdentityBindings, type MarketResourceExportResult,
  type ResourceApplyOptions, type ResourceType,
} from './market-resource-adapters.js';

type Registration = MarketHarness & { available?: boolean; granted?: boolean; defaultModel?: string; capabilities?: AdapterCapabilities };
type MarketHarnesses = { harnesses: Registration[]; adapters?: { targetId: string; capabilities?: AdapterCapabilities }[] };
type MarketGateway = GatewayChoiceSource & Pick<Partial<ProviderGateway>, 'models' | 'upstreamUrl'> & {
  enabled?: boolean;
  cachedModelsMeta?: { count: number };
  cachedModelsByProtocol?: Partial<Record<MarketProtocol, { models: Array<{ id: string; displayName?: string }> }>>;
};
type IdentityChoice = Exclude<MarketTemplateIdentityBindingChoice, { mode: 'install-new' }>;
type PlannedIdentity = { id: string; reuse?: boolean; installFor?: string; binding?: IdentityChoice; legacy?: boolean };
type Selection = MarketIdentitySelectionPlan['identities'][number];
type LocalIdentity = Pick<CoreIdentityItem, 'id' | 'name' | 'harnessId' | 'model' | 'reasoningEffort'> &
  Partial<Pick<CoreIdentityItem, 'default' | 'pendingSetup' | 'gateway' | 'gatewayName' | 'fromMarket' | 'issues'>>;
export type ReceiptWriter = (update: (state: Installations) => void) => Promise<void>;
type Package = MarketPreviewPackage;
type IdentityPreview = NonNullable<Package['identity']>;
type TargetRelease = Pick<Package, 'id' | 'version' | 'commit' | 'content_sha256'>;
type PlannedReceipt = IdentityInstanceReceipt & { pendingCommit?: true; workspace?: string };
const pin = (pkg: TargetRelease) => ({ version: pkg.version, commit: pkg.commit, content_sha256: pkg.content_sha256 });
const sameRelease = (base: ReturnType<typeof pin> | undefined, pkg: TargetRelease) => base?.version === pkg.version &&
  base.commit === pkg.commit && base.content_sha256 === pkg.content_sha256;

function compatibleGatewayProtocols(gateway: GatewayChoiceSource | undefined, caps: AdapterCapabilities | undefined) {
  if (!gateway) return;
  const declared = caps?.supportedModelProtocols;
  return declared && getGatewayIngressProtocols(gateway).filter(value => declared.includes(value));
}

const harnessReady = (row: Registration) => row.available === true && row.granted !== false;

function modelDetails(catalog: HarnessListModelsResult | undefined, id: string | undefined) {
  if (!id) return;
  const exact = catalog?.models.find(row => row.id === id);
  if (exact) return exact;
  const matches = catalog?.models.filter(row => modelMatchScore(row.id, id) > 0);
  return matches?.length === 1 ? matches[0] : undefined;
}

function directRoute(local: MarketResourceExportResult): (IdentityBindings & { lockedModel?: string }) | undefined {
  const { supply, ...bindings } = local.localBindings ?? {};
  if (!supply) return bindings;
  if (supply.mode !== 'locked-whitelist' || supply.whitelist?.length !== 1) return;
  const [entry] = supply.whitelist;
  if (entry.startsWith('gw:')) {
    const [, gateway, ...model] = entry.split(':');
    return { ...bindings, gateway, lockedModel: model.join(':') };
  }
  const accountId = entry.slice('acct:'.length);
  return { ...bindings, accountId: isNativeHarnessAccountId(accountId) ? undefined : accountId };
}

function preservesHistoricalChoice(requested: IdentityChoice | undefined, historical: IdentityChoice) {
  if (!requested) return true;
  if (requested.mode === 'pending') return historical.mode === 'pending';
  return requested.mode === 'new-bind' && historical.mode === 'new-bind' && requested.harnessId === historical.harnessId &&
    equal(requested.supply ?? { mode: 'native' }, historical.supply) &&
    (!requested.modelChoice || equal(requested.modelChoice, historical.modelChoice)) &&
    (requested.reasoningEffortChoice === undefined || requested.reasoningEffortChoice === historical.reasoningEffortChoice);
}

const tiers: MarketIdentityCandidateRank['tier'][] = ['same-origin', 'same-model-exact', 'same-model-diff', 'other-ready'];

function rankedIdentities(rows: MarketLocalReadyIdentityOption[], depMarketId: string, hint?: MarketIdentityHintView) {
  const canonical = localSlug(depMarketId);
  return rows.map(row => {
    const score = modelMatchScore(row.model, hint?.model);
    const sameEngine = Boolean(hint?.harness && (row.harnessId === hint.harness || row.targetId === hint.harness));
    const exactEffortMatch = row.reasoningEffort?.toLowerCase() === hint?.reasoningEffort?.toLowerCase();
    const tier = row.marketId === depMarketId ? 'same-origin' : !score ? 'other-ready'
      : sameEngine && exactEffortMatch ? 'same-model-exact' : 'same-model-diff';
    const rank: MarketIdentityCandidateRank = { localId: row.localId, tier, sameEngine, exactEffortMatch,
      recommendedEffort: hint?.reasoningEffort };
    return { score, rank };
  }).sort((a, b) => tiers.indexOf(a.rank.tier) - tiers.indexOf(b.rank.tier) || b.score - a.score ||
    Number(b.rank.localId === canonical) - Number(a.rank.localId === canonical)).map(({ rank }) => rank);
}

function suggestRoute(routes: readonly MarketLocalReadyRouteOption[], hint?: MarketIdentityHintView): MarketRouteDefaultSuggestion | undefined {
  let best: { route: MarketLocalReadyRouteOption; model?: MarketLocalReadyRouteOption['models'][number]; score: number } | undefined;
  for (const route of routes) {
    if (!best) best = { route, model: route.models[0], score: 0 };
    for (const model of route.models) {
      const score = modelMatchScore(model.id, hint?.model);
      if (score > best.score) best = { route, model, score };
    }
  }
  if (!best) return;
  const { route, model, score } = best;
  const effort = clampReasoningEffort(hint?.reasoningEffort, model?.supportedEfforts ?? route.engineEfforts);
  return { routeKey: route.routeKey, model: model?.id, reasoningEffort: effort.value, effortClamped: effort.clamped,
    recommendedEffort: hint?.reasoningEffort, sameModel: score > 0 };
}

export function resourceReceiptRows(state: Installations, type: ResourceType) {
  switch (type) {
    case 'identity_template': return state.identityInstances;
    case 'skill': return state.skillInstances;
    case 'mcp': return state.mcpInstances;
    default: return state.templateInstances;
  }
}

const resourceKey = (type: ResourceType, id: string) =>
  type === 'group_template' || type === 'secretary_template' ? templateReceiptKey(type, id) : id;

function previewValue(path: string, value: unknown): unknown {
  if (value === undefined) return undefined;
  if (path === 'files' || path.startsWith('files.')) {
    // Edits are leaf fields. Added and removed files arrive as whole records.
    const content = path.endsWith('.contentBase64') && typeof value === 'string' ? value : fields(value).contentBase64;
    if (typeof content === 'string') {
      const bytes = Buffer.from(content, 'base64');
      if ((path === 'files.SKILL\\.md.contentBase64' || path === 'files.SKILL\\.md') && !bytes.includes(0) && isUtf8(bytes))
        return visibleMarketValue(bytes.toString('utf8'), path);
      return bytes.length + ' B · SHA-256 ' + hash(bytes).slice(0, 8);
    }
    if (value && typeof value === 'object') return '文件内容';
  }
  return visibleMarketValue(value, path);
}

function previewField(field: MergeFieldItem): MergeFieldItem {
  return { ...field, base: previewValue(field.path, field.base), local: previewValue(field.path, field.local),
    upstream: previewValue(field.path, field.upstream) };
}

function appliedFieldChanges(fields: MergeFieldItem[], choices: Record<string, MergeChoice>, candidate: Document): MarketChange['fields'] {
  return fields.flatMap(({ id, path, local, upstream, defaultChoice }) => {
    // The compatibility check can adjust the merged model and reasoning effort.
    const choice = (Object.hasOwn(choices, id) ? choices[id] : undefined) ?? defaultChoice;
    const after = modelFields.some(field => field === path) ? candidate[path]
      : choice === 'use-upstream' ? upstream : local;
    return equal(local, after) ? [] : [{ path, before: previewValue(path, local), after: previewValue(path, after) }];
  });
}

export class MarketInstallPlan {
  readonly packages: Package[] = [];
  readonly reviews: MarketReview[] = [];
  readonly issues: MarketIssue[] = [];
  readonly changes: MarketChange[] = [];
  readonly upgrades: MarketUpgradeItem[] = [];
  readonly steps: MarketInstallStep[] = [];
  readonly revisions: Array<[MarketResourceRef, string | null, ResourceApplyOptions?]> = [];
  readonly providerSelections: NonNullable<MarketEffectiveOptions['providers']> = {};
  readonly dependencyChanges: MarketDependencyChange[] = [];
  readonly plannedGateways = new Set<string>();
  readonly gatewayRows: MarketGateway[] = [];
  seatIdentityPlan?: MarketIdentitySelectionPlan;
  prunedReceipts = false;
  private readonly claimed = new Map<string, string>();
  private readonly exports = new Map<string, Promise<MarketResourceExportResult>>();
  private readonly identityTargets = new Map<string, PlannedIdentity>();
  private readonly omitted = new Set<string>();
  private readonly modelCatalogs = new Map<string, Promise<HarnessListModelsResult | undefined>>();
  private readonly keptCopies = new Map<string, string>();
  private readonly toolCopies = new Map<string, Set<string>>();
  private readonly parentTools = new Map<string, Map<string, string>>();
  private readonly seats = new Map<string, string[]>();
  private registrations?: Promise<MarketHarnesses>;
  private loadingGateways?: Promise<void>;
  private workspace?: string;

  constructor(
    readonly home: string, readonly host: PluginHostBridge, readonly options: MarketInstallOptions,
    readonly subscriptionTargets: SubscriptionTarget[], readonly state: Installations,
    private readonly catalog: Pick<MarketCatalog, 'approvedBase'>, private readonly commit: ReceiptWriter,
    private readonly allowCommunity: boolean,
    private readonly pending: PendingInstallations,
    private readonly writePending: (type: MarketAdoptedType, id: string, row?: PendingInstallation) => Promise<boolean>,
  ) {}

  issue(pkg: Pick<Package, 'id'>, code: string, message: string, field?: string,
    options?: Pick<MarketIssue, 'suggestedLocalId' | 'localIdOptions'>) {
    this.issues.push({ code, message, packageId: pkg.id, field, retryable: code !== 'RESOURCE_NOT_SUPPORTED', ...options });
  }

  claim(pkg: Package, target: MarketResourceRef, reuse = false) {
    const key = target.kind + ':' + target.id;
    const owner = this.claimed.get(key);
    if (owner && !reuse) throw error('LOCAL_ID_COLLISION', pkg.id + ' 与 ' + owner + ' 选了同一本机 ID ' + target.id);
    if (!owner) this.claimed.set(key, pkg.id);
    pkg.targets.push(target);
  }

  change(pkg: Package, target: MarketResourceRef, action: MarketChange['action'], updates: MarketChange['fields'] = []) {
    const change: MarketChange = { packageId: pkg.id, target, action, confirmed: true, fields: updates };
    this.changes.push(change);
    return change;
  }

  review(pkg: Package, target: string, kind: MarketReview['kind'], label: string, value: string, scope?: unknown) {
    const confirmationId = fingerprint([pkg.id, pkg.commit, target, kind, value, scope]);
    const confirmed = this.options.confirmations?.includes(confirmationId) ?? false;
    const row = { confirmationId, packageId: pkg.id, kind, label, value, confirmed };
    if (!this.reviews.some(item => item.confirmationId === confirmationId)) this.reviews.push(row);
    return row;
  }

  private snapshot(type: ResourceType, id: string) {
    const key = type + '/' + id;
    let result = this.exports.get(key);
    if (!result) {
      result = exportMarketResource(this.host, type, id).then(local => {
        if (local.exists === false) this.prunedReceipts = forgetAdoptedCopy(this.state, type, id) || this.prunedReceipts;
        return local;
      });
      this.exports.set(key, result);
    }
    return result;
  }

  step(pkg: Package, ref: MarketResourceRef, action: MarketExecutionStepResult['action'],
    fromVersion?: string, run?: MarketInstallStep['run'], reason?: string) {
    this.steps.push({ result: { packageId: pkg.id, type: pkg.type, name: pkg.name, localId: ref.id, action, fromVersion,
      toVersion: pkg.version, reason }, run });
  }

  private async alternative(ref: MarketResourceRef, occupied: (id: string) => Promise<boolean>) {
    const stem = ref.id.replace(/-\d+$/, '') || ref.id;
    for (let index = 2; ; index++) {
      const suffix = '-' + index;
      const id = stem.slice(0, 64 - suffix.length).replace(/-+$/, '') + suffix;
      if (!this.claimed.has(ref.kind + ':' + id) && !await occupied(id)) return id;
    }
  }

  private reuse(pkg: Package, ref: MarketResourceRef, fromVersion?: string) {
    this.claim(pkg, ref, true);
    this.change(pkg, ref, 'reuse');
    this.step(pkg, ref, 'reuse', fromVersion, undefined, '复用本机资源。');
  }

  async collision(pkg: Package, ref: MarketResourceRef, occupied: (id: string) => Promise<boolean>, baseId = ref.id) {
    const copyOnly = this.identityTargets.get(pkg.id)?.legacy === false;
    if (!copyOnly && this.options.keepExisting?.includes(pkg.id)) return this.reuse(pkg, ref);
    this.changes.push({ packageId: pkg.id, target: ref, action: 'replace', confirmed: false, fields: [], collision: true,
      canKeepExisting: !copyOnly, suggestedLocalId: await this.alternative({ ...ref, id: baseId }, occupied) });
  }

  private pendingFor<Type extends MarketAdoptedType>(type: Type, pkg: TargetRelease) {
    return Object.entries(this.pending).flatMap(([key, row]) => row?.resourceType === type && row.marketId === pkg.id &&
      isValidHikooId(row.localId) && key === pendingReceiptKey(type, row.localId) && sameRelease(row.base, pkg)
      ? [{ ...row, resourceType: type, pendingCommit: true as const }] : []);
  }

  pendingGateways(pkg: Package) {
    return this.pendingFor('provider_preset', pkg).filter(row => {
      if (this.state.templateInstances[templateReceiptKey('provider_preset', row.localId)]) return false;
      const actual = this.gatewayRows.find(gateway => gateway.id === row.localId && !this.plannedGateways.has(gateway.id));
      return actual?.document && fingerprint(actual.document) === row.expectedDigest;
    });
  }

  private async applyFirstInstall<T>(row: Omit<PendingInstallation, 'createdAt'>,
    apply: () => Promise<T>, exists: () => Promise<boolean>): Promise<T> {
    const { resourceType, localId } = row;
    await this.writePending(resourceType, localId, { ...row, createdAt: new Date().toISOString() });
    try { return await apply(); }
    catch (cause) {
      const rejectedBeforeWrite = isVortexError(cause) && cause.code === 'CONFLICT';
      if (rejectedBeforeWrite || !await exists().catch(() => true))
        await this.writePending(resourceType, localId).catch(() => undefined);
      throw cause;
    }
  }

  async placeGateway(pkg: Package, ref: MarketResourceRef, current: GatewayChoiceSource | undefined,
    occupied: (id: string) => Promise<boolean>, baseId: string, create: () => Promise<unknown>, proposed: Document) {
    const key = templateReceiptKey('provider_preset', ref.id), prev = this.state.templateInstances[key];
    const installed = this.state.packages[pkg.id];
    const own = prev?.marketId === pkg.id || installed?.targets.some(target => target.kind === 'gateway' && target.id === ref.id);
    const pending = current && !own ? this.pendingGateways(pkg).find(row => row.localId === ref.id) : undefined;
    if (current && !own && !pending) return this.collision(pkg, ref, occupied, baseId);
    this.claim(pkg, ref);
    if (current && !pending) {
      this.change(pkg, ref, 'reuse');
      this.step(pkg, ref, 'reuse', prev?.base.version ?? installed?.version);
      return;
    }
    this.change(pkg, ref, pending ? 'reuse' : 'create', pending ? [] : documentDifferences(undefined, proposed));
    if (!current) this.plannedGateways.add(ref.id);
    this.step(pkg, ref, 'install', undefined, async () => {
      const find = async () => (await this.host.callCapability<{ gateways: MarketGateway[] }>('gateway', 'gateways.list', {}))
        .gateways.find(row => row.id === ref.id);
      if (pending) {
        const latest = await find();
        if (!latest?.document || fingerprint(latest.document) !== pending.expectedDigest)
          throw error('LOCAL_RESOURCE_CHANGED', '本机资源已变化，请重新预览。');
      } else {
        await this.applyFirstInstall({ resourceType: 'provider_preset', localId: ref.id, marketId: pkg.id,
          base: pin(pkg), expectedDigest: fingerprint(proposed) }, create, async () => Boolean(await find()));
      }
      await this.commit(state => {
        const base = pin(pkg);
        const targets = state.packages[pkg.id]?.targets.filter(target => target.id !== ref.id) ?? [];
        state.packages[pkg.id] = { ...base, targets: [...targets, ref], choices: {
          provider: this.providerSelections[pkg.id] ?? state.packages[pkg.id]?.choices?.provider,
          routes: this.options.routes?.[pkg.id] ?? state.packages[pkg.id]?.choices?.routes, defaultGatewayId: pkg.defaultGatewayId,
        } };
        state.templateInstances[key] = { resourceType: 'provider_preset', marketId: pkg.id, localId: ref.id, base };
      });
      await this.writePending('provider_preset', ref.id);
      return undefined;
    });
  }

  private async plugin(pkg: Package, release: VerifiedMarketPackage, type: 'channel' | 'harness_adapter') {
    if (release.community && !this.allowCommunity) {
      this.issue(pkg, 'COMMUNITY_MARKET_HIDDEN', '请在桌面设置中开启显示社区可执行插件后再预览。');
      return;
    }
    const native = await prepareMarketPlugin(this.home, this.host, release, type), info = native.release;
    pkg.pluginRelease = info;
    pkg.communityPluginRelease = native.community;
    const target = { kind: 'plugin', id: info.pluginId } as const;
    this.claim(pkg, target);
    if (!native.accepted) {
      const code = native.community?.revocationStatus === 'critical' ? 'RELEASE_REVOKED_CRITICAL'
        : native.community?.revocationStatus === 'yank' ? 'RELEASE_YANKED'
        : native.community && native.community.publisherKeyStatus !== 'active' ? 'PUBLISHER_KEY_INACTIVE'
        : native.community?.isolationSupport === 'unsupported' ? 'COMMUNITY_SANDBOX_UNSUPPORTED'
          : native.community?.trustIntent ? 'COMMUNITY_TRUST_REQUIRED'
            : info.action === 'downgrade-blocked' ? 'PLUGIN_ROLLBACK_REQUIRED' : 'PLUGIN_VERIFICATION_FAILED';
      const messages = {
        RELEASE_REVOKED_CRITICAL: '此版本因严重安全问题被撤销，无法安装。',
        RELEASE_YANKED: '此版本已撤回，请选择其他版本。',
        PUBLISHER_KEY_INACTIVE: '发布者的签名密钥已停用，请选择使用有效密钥签名的版本。',
        COMMUNITY_SANDBOX_UNSUPPORTED: '当前系统无法提供此社区插件所需的运行隔离。',
        COMMUNITY_TRUST_REQUIRED: native.community?.localTrustStatus === 'key-rotated'
          ? '发布者已更换签名密钥，请复核发布者信任后再安装。'
          : '请先复核并信任此发布者，再安装社区插件。',
        PLUGIN_ROLLBACK_REQUIRED: '本机已安装较新版本。请在本机处理版本回退后重试。',
        PLUGIN_VERIFICATION_FAILED: native.reasons.join(' ') || '宿主未能验证此插件归档。',
      };
      this.issue(pkg, code, messages[code]);
      return;
    }
    const needsInstall = !native.same || native.recoveryPending;
    const confirmed = !needsInstall || !native.community || this.review(pkg, target.id, 'auth', '允许执行该社区插件',
      info.pluginId + ' @ ' + info.version, [native.expectedActive, info.archiveSha256, native.community.catalogPublisherSpkiSha256]).confirmed;
    this.change(pkg, target, native.same ? 'reuse' : native.expectedActive ? 'replace' : 'create',
      native.same ? [] : documentDifferences({ version: info.activeVersion, target: info.activeTarget }, { version: info.version, target: info.target }));
    if (!needsInstall && sameRelease(this.state.packages[pkg.id], pkg)) {
      this.step(pkg, target, 'reuse', info.activeVersion);
      return;
    }
    this.step(pkg, target, info.activeVersion ? 'upgrade' : 'install', info.activeVersion, async () => {
      if (needsInstall) await native.install(type === 'harness_adapter' && confirmed);
      await this.commit(state => { state.packages[pkg.id] = { ...pin(pkg), targets: [target] }; });
      return undefined;
    });
  }

  private harnessCatalog(): Promise<MarketHarnesses> {
    return this.registrations ??= this.host.callCapability<MarketHarnesses>('hikoo.core', 'harnesses.list', {}, { pluginId: 'vortex.core' })
      .catch(() => ({ harnesses: [] }));
  }

  private loadGateways() {
    return this.loadingGateways ??= this.host.callCapability<{ gateways: MarketGateway[] }>('gateway', 'gateways.list', {})
      .then(({ gateways = [] }) => {
        this.gatewayRows.push(...gateways);
        if (pruneMissingPresets(this.state, gateways)) this.prunedReceipts = true;
      }, () => undefined);
  }

  private async selectedHarness(pkg: Package, key: string, requested = this.options.harnesses?.[key]) {
    if (!requested) return;
    const { harnesses } = await this.harnessCatalog();
    const harness = harnesses.find(row => row.id === requested && harnessReady(row));
    if (!harness) this.issue(pkg, 'HARNESS_UNAVAILABLE', '所选引擎 ' + requested + ' 当前不可用。', key);
    return harness;
  }

  private async capabilities(bindings: IdentityBindings) {
    if (!bindings.targetId && !bindings.harness) return;
    const { harnesses, adapters } = await this.harnessCatalog();
    const harness = harnesses.find(row => row.id === bindings.harness);
    const target = bindings.targetId ?? harness?.targetId;
    return harness?.capabilities ?? adapters?.find(adapter => adapter.targetId === target)?.capabilities;
  }

  private modelCatalog(harnessId?: string, accountId?: string) {
    if (!harnessId) return;
    const key = accountId ? `${harnessId}:${accountId}` : harnessId;
    let result = this.modelCatalogs.get(key);
    if (!result) {
      result = this.host.callCapability<HarnessListModelsResult>('hikoo.core', 'harnesses.listModels',
        { harnessId, ...(accountId && { accountId }) }, { pluginId: 'vortex.core' })
        .then(value => Array.isArray(value?.models) ? value : undefined, () => undefined);
      this.modelCatalogs.set(key, result);
    }
    return result;
  }

  private readyIdentity(row: LocalIdentity, harnesses: Registration[]): MarketLocalReadyIdentityOption | undefined {
    if (row.default || row.pendingSetup || row.issues?.some(issue => issue.severity === 'error')) return;
    const harness = harnesses.find(harness => harness.id === row.harnessId);
    if (!harness || !harnessReady(harness)) return;
    const gateway = this.gatewayRows.find(gateway => gateway.id === row.gateway);
    if (row.gateway && (!gateway || !this.gatewayReady(gateway, row.model))) return;
    return { localId: row.id, name: row.name, harnessId: harness.id, targetId: harness.targetId, model: row.model,
      reasoningEffort: row.reasoningEffort, gatewayId: row.gateway, gatewayName: row.gatewayName ?? gateway?.name,
      marketId: row.fromMarket === false ? undefined : this.state.identityInstances[row.id]?.marketId };
  }

  private gatewayReady(gateway: MarketGateway, model?: string) {
    return gateway.enabled !== false && gatewayAuthorized(gateway, this.gatewayRows.filter(row => row.enabled !== false), model);
  }

  private async readyRoutes(harnesses: Registration[]): Promise<MarketLocalReadyRouteOption[]> {
    const gateways = this.gatewayRows.filter(row => this.gatewayReady(row));
    const providerRows = gateways.filter(row => isProviderGateway(row) && row.protocol);
    const inventory = [...providerRows] as Gateway[];
    const gatewayModels = await Promise.all(gateways.map(async gateway => {
      const models = new Map<string, HarnessModelCatalogEntry>();
      if (gateway.entryKind === 'group') {
        for (const model of collectGroupModels({ ...gateway, routes: gateway.routes ?? [] }, inventory)) {
          if (this.gatewayReady(gateway, model.id)) models.set(model.id, { id: model.id, label: model.displayName });
        }
      } else {
        const listed = gateway.protocol && gateway.upstreamUrl
          ? collectProviderModels({ ...gateway, protocol: gateway.protocol, upstreamUrl: gateway.upstreamUrl }) : gateway.models ?? [];
        for (const { id } of listed) models.set(id, { id });
        if (gateway.cachedModelsMeta?.count) {
          const cached = await this.host.callCapability<MarketGateway>('gateway', 'gateways.get', { id: gateway.id, autoRefresh: false })
            .catch(() => undefined);
          for (const { models: rows } of Object.values(cached?.cachedModelsByProtocol ?? {})) {
            for (const { id, displayName } of rows) models.set(id, { id, label: displayName });
          }
        }
      }
      return { gateway, models: [...models.values()] };
    }));
    const byHarness = await Promise.all(harnesses.filter(harnessReady).map(async harness => {
      const [caps, catalog] = await Promise.all([this.capabilities({ harness: harness.id }), this.modelCatalog(harness.id)]);
      const canOverrideModel = caps?.modelOverride ?? true;
      const route = { harnessId: harness.id, harnessName: harness.name, targetId: harness.targetId, canOverrideModel,
        engineEfforts: supportedReasoningEfforts(undefined, caps?.reasoningEfforts) };
      const decorate = (models: HarnessModelCatalogEntry[], defaultModel?: string) => {
        const defaultEntry = models.find(model => model.id === defaultModel) ?? (defaultModel ? { id: defaultModel } : undefined);
        const choices = canOverrideModel ? [...(defaultEntry ? [defaultEntry] : []), ...models.filter(model => model.id !== defaultModel)]
          : defaultEntry ? [defaultEntry] : [];
        return choices.map(({ id, label, reasoningEfforts }) => ({ id, label,
          supportedEfforts: supportedReasoningEfforts(reasoningEfforts ?? modelDetails(catalog, id)?.reasoningEfforts ?? catalog?.reasoningEfforts,
            caps?.reasoningEfforts) }));
      };
      const nativeModels = catalog?.models.length ? catalog.models : (caps?.models ?? []).map(model => typeof model === 'string' ? { id: model } : model);
      return [{ ...route, routeKey: 'native:' + harness.id, supply: { mode: 'native' as const }, models: decorate(nativeModels, harness.defaultModel) },
        ...gatewayModels.filter(({ gateway }) => compatibleGatewayProtocols(gateway, caps)?.length).map(({ gateway, models }) => ({
          ...route, routeKey: `gateway:${harness.id}:${gateway.id}`, supply: { mode: 'gateway' as const, gatewayId: gateway.id },
          gatewayName: gateway.name, models: decorate(models, this.gatewayReady(gateway, gateway.defaultModel) ? gateway.defaultModel : undefined),
        }))];
    }));
    return byHarness.flat();
  }

  private checkTools(pkg: Package, doc: Document, caps?: AdapterCapabilities) {
    if (!Array.isArray(doc.tools)) return;
    if (doc.tools.some(tool => fields(tool).kind === 'skill') && caps?.skills === false)
      this.issue(pkg, 'SKILL_UNSUPPORTED', '当前引擎不支持此身份引用的 Skill。', 'tools');
    if (doc.tools.some(tool => fields(tool).kind === 'mcp') && caps?.mcp === false)
      this.issue(pkg, 'MCP_UNSUPPORTED', '当前引擎不支持此身份引用的 MCP。', 'tools');
  }

  private async initialIdentity(pkg: Package, identity: IdentityPreview, document: Document) {
    const target = this.identityTargets.get(pkg.id);
    const choice = target?.binding;
    const direct = choice?.mode === 'new-bind' ? choice : undefined;
    const requireReady = Boolean(direct && !target?.legacy);
    const harness = choice && !direct ? undefined : await this.selectedHarness(pkg, 'identity:' + pkg.id + ':harness', direct?.harnessId);
    if (!harness) return;
    const selected = !requireReady ? this.options.identities?.[pkg.id] : undefined;
    const supply = direct ? direct.supply : selected?.supply;
    const gatewayId = supply?.mode === 'gateway' ? supply.gatewayId : undefined;
    const accountId = supply?.mode === 'account' ? supply.accountId : undefined;
    if (gatewayId) await this.loadGateways();
    const gateway = this.gatewayRows.find(row => row.id === gatewayId);
    const caps = await this.capabilities({ harness: harness.id, targetId: harness.targetId });
    const protocols = compatibleGatewayProtocols(gateway, caps);
    const route = this.seatIdentityPlan?.localReadyRoutes.find(row => row.harnessId === harness.id &&
      (gatewayId ? row.supply.mode === 'gateway' && row.supply.gatewayId === gatewayId : row.supply.mode === 'native'));
    const suggestion = route && suggestRoute([route], identity);
    const modelChoice = direct ? direct.modelChoice : selected?.modelChoice;
    if (modelChoice?.mode === 'explicit') document.model = modelChoice.model;
    if (modelChoice?.mode === 'engine-default') delete document.model;
    if (requireReady && !modelChoice) {
      if (suggestion?.model && route?.canOverrideModel) document.model = suggestion.model;
      else delete document.model;
    }
    const catalog = await this.modelCatalog(harness.id, accountId);
    const effectiveModel = text(document.model) ?? text(gateway?.defaultModel) ?? text(harness.defaultModel);
    if (requireReady && !effectiveModel)
      this.issue(pkg, 'MODEL_UNSUPPORTED', '无法确认这条路线的可用模型，请改选模型或暂留待配置。', 'model');
    const efforts = modelDetails(catalog, effectiveModel)?.reasoningEfforts ?? catalog?.reasoningEfforts;
    const supportedEfforts = supportedReasoningEfforts(efforts, caps?.reasoningEfforts);
    const effortChoice = direct ? direct.reasoningEffortChoice : selected?.reasoningEffortChoice;
    if (effortChoice !== undefined || requireReady) {
      const effort = effortChoice === undefined ? clampReasoningEffort(identity.reasoningEffort, supportedEfforts).value : effortChoice;
      if (effort == null) delete document.reasoningEffort;
      else document.reasoningEffort = effort;
    }
    const model = text(document.model), reasoningEffort = text(document.reasoningEffort);
    Object.assign(identity, { model, reasoningEffort, gatewayId, canOverrideModel: caps?.modelOverride ?? true,
      reasoningEfforts: supportedEfforts });
    if (gatewayId && !gateway) this.issue(pkg, 'GATEWAY_NOT_FOUND', '所选网关不存在。', 'gatewayId');
    if (gateway && (protocols?.length === 0 || requireReady && !protocols))
      this.issue(pkg, 'GATEWAY_PROTOCOL_MISMATCH', '网关协议与所选引擎不兼容。', 'gatewayId');
    if (gateway && !this.gatewayReady(gateway, effectiveModel)) {
      const message = gateway.entryKind === 'group' && model ? '所选模型没有已授权的可用路线。' : '所选网关需要完成认证或确认。';
      this.issue(pkg, 'GATEWAY_AUTH_REQUIRED', message, 'gatewayId');
    }
    if (requireReady && modelChoice?.mode === 'explicit' && caps?.modelOverride === false)
      this.issue(pkg, 'MODEL_UNSUPPORTED', '当前引擎不支持覆盖模型。', 'model');
    if (requireReady && accountId) {
      const account = await this.host.callCapability<HarnessAccountAuthStatusResult>('hikoo.core', 'harnessAccounts.auth.status',
        { accountId, harnessId: harness.id, refresh: false }, { pluginId: 'vortex.core' }).catch(() => undefined);
      if (account?.state !== 'logged-in' || account.targetId !== harness.targetId || caps?.identityLogin === false)
        this.issue(pkg, 'HARNESS_ACCOUNT_NOT_READY', '所选账号当前无法用于此引擎。', 'accountId');
    }
    this.checkTools(pkg, document, caps);
    const bindings = { harness: harness.id, gateway: gatewayId, accountId, ...(supply?.mode === 'native' && { native: true as const }) };
    return { bindings, targetId: harness.targetId, protocols, requireReady, route, effectiveModel };
  }

  private async checkCompatibility(item: MarketUpgradeItem, bindings: IdentityBindings, current: Document | null,
    candidate: Document, choices: Record<string, MergeChoice>, install: boolean,
    initial?: { protocols?: readonly MarketProtocol[]; requireReady: boolean; route?: MarketLocalReadyRouteOption; effectiveModel?: string }) {
    const caps = await this.capabilities(bindings);
    if (bindings.gateway) await this.loadGateways();
    const gateway = this.gatewayRows.find(row => row.id === bindings.gateway);
    const gatewayName = gateway?.name;
    const protocols = initial?.protocols ?? compatibleGatewayProtocols(gateway, caps);
    const { harness, targetId, gateway: gatewayId, accountId } = bindings;
    const catalog = await this.modelCatalog(harness, accountId);
    const registration = harness && (await this.harnessCatalog()).harnesses.find(row => row.id === harness);
    const defaultModel = text(gateway?.defaultModel) ?? (registration ? text(registration.defaultModel) : undefined);
    const modelCaps = catalog?.models.length ? { ...caps, models: catalog.models } as AdapterCapabilities : caps;
    const checkEffort = (model: unknown, effort: string | undefined) => checkReasoningEffort(text(current?.reasoningEffort), effort, caps,
      modelDetails(catalog, text(model) ?? defaultModel)?.reasoningEfforts ?? catalog?.reasoningEfforts);
    const changedPair = !install && modelFields.some(field => text(candidate[field]) !== text(current?.[field]));
    item.compatibility = { localBindings: { harness, targetId, gateway: gatewayId, gatewayName, accountId } };
    for (const field of modelFields) {
      const row = item.fields.find(row => row.path === field);
      const currentValue = text(current?.[field]);
      const usesUpstream = row && (choices[row.id] ?? row.defaultChoice) === 'use-upstream';
      const targetValue = field === 'model' && initial?.requireReady && gatewayId ? initial.effectiveModel
        : text(install || !row ? candidate[field] : row.upstream);
      if (currentValue === targetValue || (!usesUpstream && row?.kind === 'local')) continue;
      const deferred = bindings.gateway && this.plannedGateways.has(bindings.gateway) && protocols?.length;
      let check: MarketUpgradeCompatibility['model'] | MarketUpgradeCompatibility['reasoningEffort'] = field === 'model' ? deferred && targetValue
        ? { status: 'unknown' as const, reasonCode: 'GATEWAY_PENDING_INSTALL', gatewayId: bindings.gateway, currentValue, targetValue,
          message: '网关创建后将检查所选模型。' }
        : await checkModel(this.host, currentValue, targetValue, modelCaps, bindings, protocols)
        : checkEffort(candidate.model, targetValue);
      if (!check) continue;
      if (field === 'model' && initial?.requireReady && check.status === 'unknown') {
        check = initial.route?.models.some(model => model.id === targetValue)
          ? { ...check, status: 'supported', reasonCode: 'ROUTE_MODEL_MATCH', message: undefined }
          : { ...check, status: 'unsupported', message: '无法确认所选路线支持该模型。' };
      }
      check.retainedOldValue = !install && (check.status === 'unsupported' || !usesUpstream);
      item.compatibility[field] = check;
      if (check.status === 'unsupported') {
        if (install) {
          this.issue({ id: item.packageId }, field === 'model' ? 'MODEL_UNSUPPORTED' : 'REASONING_EFFORT_UNSUPPORTED',
            check.message ?? '当前绑定不支持所选值。', field);
          continue;
        }
        if (current?.[field] !== undefined) candidate[field] = current[field];
        else delete candidate[field];
      }
    }
    if (!changedPair) return;
    const reviewedModel = item.compatibility.model;
    const checkMergedModel = (value: string | undefined) => reviewedModel && reviewedModel.targetValue === value
      ? reviewedModel : checkModel(this.host, text(current?.model), value, modelCaps, bindings, protocols);
    const finalModel = await checkMergedModel(text(candidate.model));
    const finalEffort = checkEffort(candidate.model, text(candidate.reasoningEffort));
    if (finalModel?.status !== 'unsupported' && finalEffort.status !== 'unsupported') return;
    const localEffort = checkEffort(current?.model, text(current?.reasoningEffort));
    const localModel = await checkMergedModel(text(current?.model));
    if (localEffort.status === 'unsupported' || localModel?.status === 'unsupported') {
      const field = finalModel?.status === 'unsupported' ? 'model' : 'reasoningEffort';
      this.issue({ id: item.packageId }, field === 'model' ? 'MODEL_UNSUPPORTED' : 'REASONING_EFFORT_UNSUPPORTED',
        '升级后的模型与思考档位不可用，本机原组合也无法保留。请选择兼容的模型和档位。', field);
      return;
    }
    // A retained effort can invalidate the chosen model after the individual merge decisions.
    for (const field of modelFields) {
      if (current?.[field] === undefined) delete candidate[field];
      else candidate[field] = current[field];
    }
    if (item.compatibility.model) item.compatibility.model.retainedOldValue = true;
    if (finalEffort.status === 'unsupported') item.compatibility.reasoningEffort = { ...finalEffort, retainedOldValue: true };
  }

  private bindings(release: VerifiedMarketPackage) {
    const preserved = this.parentTools.get(release.id);
    return Object.fromEntries(release.dependency_lock.flatMap(dep => {
      const row = this.packages.find(pkg => pkg.id === dep.id);
      const id = preserved?.get(dep.id) ?? (row?.type === 'provider_preset' ? row.defaultGatewayId : row?.targets[0]?.id);
      return id ? [[dep.id, id]] : [];
    }));
  }

  private historicalBindings(lock: MarketRelease['dependency_lock'], next: Record<string, string>) {
    return Object.fromEntries(lock.map(dep => {
      const copies = [...Object.values(this.state.identityInstances), ...Object.values(this.state.skillInstances),
        ...Object.values(this.state.mcpInstances)].filter(row => row.marketId === dep.id);
      const exact = copies.filter(copy => copy.base.version === dep.version && copy.base.commit === dep.commit_sha);
      return [dep.id, exact.length === 1 ? exact[0].localId : copies.length === 1 ? copies[0].localId
        : next[dep.id] ?? localSlug(dep.id)];
    }));
  }

  private dependencies(pkg: Package, release: VerifiedMarketPackage, before: MarketRelease['dependency_lock'], oldBindings?: Record<string, string>) {
    const after = this.installDependencies(release);
    for (const dep of [...new Set([...before.map(row => row.id), ...after.map(row => row.id)])]) {
      const prior = before.find(row => row.id === dep), next = after.find(row => row.id === dep);
      if (equal(prior, next)) continue;
      const row = this.packages.find(item => item.id === dep);
      const type = row?.type ?? typeByCategory[dep.split('/')[0]];
      if (!type) continue;
      const kind = next ? prior ? 'upgraded' : 'added' : 'removed-reference';
      const existing = this.dependencyChanges.find(item => item.packageId === dep && item.kind === kind &&
        item.fromVersion === prior?.version && item.toVersion === next?.version);
      if (existing) existing.parentPackageIds.push(pkg.id);
      else this.dependencyChanges.push({ packageId: dep, kind, resourceType: type, name: row?.name ?? localSlug(dep),
        localId: row?.targets[0]?.id ?? oldBindings?.[dep], fromVersion: prior?.version, toVersion: next?.version, parentPackageIds: [pkg.id],
        rejectable: Boolean(next), rejected: Boolean(next && this.options.rejectDependencies?.includes(dep)),
        requiresLocalConfirm: Boolean(next && this.reviews.some(item => item.packageId === dep)) });
    }
  }

  private async copies(type: ResourceType, release: VerifiedMarketPackage, checkExists = true): Promise<PlannedReceipt[]> {
    const stored = resourceReceiptRows(this.state, type);
    const rows = Object.values(stored).filter(row => row.marketId === release.id &&
      (type !== 'group_template' && type !== 'secretary_template' || 'resourceType' in row && row.resourceType === type));
    if (!checkExists) return rows;
    const pending = this.pendingFor(type, { ...release, commit: release.commit_sha })
      .filter(row => !Object.hasOwn(stored, resourceKey(type, row.localId)));
    const existing = await Promise.all(rows.map(row => this.snapshot(type, row.localId)));
    const resumed = await Promise.all(pending.map(async row => {
      const local = await this.snapshot(type, row.localId);
      if (!local.exists || !local.document) return;
      const doc = type === 'mcp' ? normalizeMcpForMarket({ ...packageResourceDocument(release, type), id: row.localId },
        local.document, localSlug(release.id), row.localId, row.workspace) : local.document;
      if (fingerprint(omitMarketFields(doc, local.excludedFields)) === row.expectedDigest) return row;
    }));
    return [...rows.filter((_, i) => existing[i].exists), ...resumed.filter(row => row !== undefined)];
  }

  private requestedId(packageId: string) {
    return this.identityTargets.get(packageId)?.id ?? this.options.localIds?.[packageId];
  }

  private matchesReceipt(packageId: string, receipt: IdentityInstanceReceipt | undefined) {
    const anchor = this.identityTargets.get(packageId)?.installFor;
    return receipt?.marketId === packageId && (!anchor || receipt.installedFor === anchor);
  }

  private async keepExisting(release: VerifiedMarketPackage) {
    const target = this.identityTargets.get(release.id);
    if (target?.reuse) return true;
    if (target?.legacy === false) return false;
    const type = release.manifest.type;
    if (!this.options.keepExisting?.includes(release.id) || type === 'provider_preset' || type === 'channel' || type === 'harness_adapter') return false;
    const copies = await this.copies(type, release);
    const requested = this.requestedId(release.id);
    if (!requested && copies.length > 1) return false;
    const id = checkId(requested ?? copies[0]?.localId ?? localSlug(release.id));
    if (this.matchesReceipt(release.id, copies.find(row => row.localId === id)) || !(await this.snapshot(type, id)).exists) return false;
    this.keptCopies.set(release.id, id);
    return true;
  }

  private async prepareToolBindings(release: VerifiedMarketPackage) {
    const type = release.manifest.type;
    if (type !== 'identity_template' && type !== 'group_template' && type !== 'secretary_template') return;
    const direct = dependenciesOf(release);
    if (!release.dependency_lock.some(dep => toolType(dep.id))) return;
    const copies = await this.copies(type, release);
    const id = this.requestedId(release.id) ?? (copies.length === 1 ? copies[0].localId : undefined);
    const receipt = copies.find(row => row.localId === id);
    if (!this.matchesReceipt(release.id, receipt) || !receipt?.bindings) return;
    const preserved = new Map<string, string>();
    for (const dep of release.dependency_lock) {
      const type = toolType(dep.id), localId = receipt.bindings[dep.id];
      if (!type || !isValidHikooId(localId) || !(await this.snapshot(type, localId)).exists) continue;
      preserved.set(dep.id, localId);
      if (direct.some(row => row.id === dep.id)) {
        const copies = this.toolCopies.get(dep.id) ?? new Set<string>();
        copies.add(localId);
        this.toolCopies.set(dep.id, copies);
      }
    }
    this.parentTools.set(release.id, preserved);
  }

  private historicalChoice(local: MarketResourceExportResult, localId: string): IdentityChoice {
    const route = directRoute(local);
    if (!route) return { mode: 'use-existing', localId };
    const { harness, gateway, accountId, lockedModel } = route;
    if (!harness) return { mode: 'pending' };
    const model = lockedModel ?? text(local.document?.model);
    return { mode: 'new-bind', harnessId: harness,
      supply: gateway ? { mode: 'gateway', gatewayId: gateway } : accountId ? { mode: 'account', accountId } : { mode: 'native' },
      modelChoice: model ? { mode: 'explicit', model } : { mode: 'engine-default' },
      reasoningEffortChoice: text(local.document?.reasoningEffort) ?? null };
  }

  private identityChoice(id: string) {
    const selected = this.options.identityBindings?.[id];
    const harnessId = this.options.harnesses?.[`identity:${id}:harness`];
    const legacy = selected?.mode === 'install-new' || !selected && Boolean(harnessId);
    if (!legacy) return { choice: selected ?? undefined, legacy: false };
    const options = this.options.identities?.[id];
    const choice: IdentityChoice = harnessId ? { mode: 'new-bind', harnessId,
      supply: options?.supply ?? (options?.gatewayId ? { mode: 'gateway', gatewayId: options.gatewayId } : undefined),
      modelChoice: options?.modelChoice ?? (options?.model ? { mode: 'explicit', model: options.model } : undefined),
      reasoningEffortChoice: options?.reasoningEffortChoice === undefined ? options?.reasoningEffort : options.reasoningEffortChoice,
    } : { mode: 'pending' };
    return { choice, legacy: true };
  }

  private async placeTemplateIdentity(selection: Selection, choice: IdentityChoice, dependency: VerifiedMarketPackage, owner: string,
    release: VerifiedMarketPackage, legacy: boolean) {
    const id = dependency.id;
    if (choice.mode === 'omit') {
      this.omitted.add(id);
      return;
    }
    if (choice.mode === 'use-existing') {
      this.identityTargets.set(id, { id: choice.localId, reuse: true });
      return;
    }
    const requested = this.options.localIds?.[id];
    const anchor = `${owner}${release.version}:${release.commit_sha}:${fingerprint(choice)}`;
    const existing = await this.copies('identity_template', dependency);
    const resumed = existing.find(row => row.installedFor === anchor && (!requested || row.localId === requested));
    const base = selection.templateIdentityId;
    const reserved = (candidate: string) => [...this.identityTargets.values()].some(target => !target.reuse && target.id === candidate);
    const localId = requested ?? resumed?.localId ?? (reserved(base) || (await this.snapshot('identity_template', base)).exists
      ? await this.alternative({ kind: 'identity', id: base }, async candidate => reserved(candidate) || this.occupied('identity_template', candidate)) : base);
    this.identityTargets.set(id, { id: localId, installFor: anchor, binding: choice, legacy });
  }

  private async prepareTemplateBindings(root: VerifiedMarketPackage, releases: ReadonlyMap<string, VerifiedMarketPackage>) {
    const type = root.manifest.type;
    if (type !== 'group_template' && type !== 'secretary_template') return;
    const copies = await this.copies(type, root);
    const requested = this.options.localIds?.[root.id];
    if (!requested && copies.length > 1) return;
    const id = requested ?? copies[0]?.localId ?? localSlug(root.id);
    const receipt = copies.find(row => row.localId === id);
    if (!receipt && this.options.keepExisting?.includes(root.id) && (await this.snapshot(type, id)).exists) return;
    const owner = `${root.id}:${id}:`;
    const before = receipt?.dependencyLock ?? (receipt?.pendingCommit ? dependenciesOf(root) : receipt
      ? dependenciesOf(await this.catalog.approvedBase({ id: root.id, ...receipt.base }, type)) : []);
    const document = packageResourceDocument(root, type);
    const chains = templateSeats(type, document).map(member => {
      const seatKey = text(member.id) ?? localSlug(root.id);
      return { member, seatKey, seatName: text(member.overrideName) ?? text(member.name) ?? seatKey, chain: templateIdentityChain(member) };
    });
    const identityDeps = dependenciesOf(root).filter(dep => dep.id.startsWith('identity-templates/'));
    if (!identityDeps.length && !chains.some(({ chain }) => chain.length)) return;
    const [{ harnesses }, local] = await Promise.all([this.harnessCatalog(),
      this.host.callCapability<{ identities: LocalIdentity[] }>('hikoo.core', 'identities.catalog', {}, { pluginId: 'vortex.core' })
        .catch(() => ({ identities: [] })),
      this.loadGateways()]);
    const copyOrder = new Map(Object.keys(this.state.identityInstances).map((id, index) => [id, index]));
    const localReadyIdentities = (local.identities ?? []).flatMap(row => this.readyIdentity(row, harnesses) ?? [])
      .sort((a, b) => (copyOrder.get(a.localId) ?? copyOrder.size) - (copyOrder.get(b.localId) ?? copyOrder.size));
    const localReadyRoutes = await this.readyRoutes(harnesses);
    const selections = new Map<string, Selection>();
    const formerlyOmitted = new Set(receipt?.omittedDependencies);
    for (const dep of identityDeps) {
      const release = releases.get(dep.id)!;
      const depSource = packageResourceDocument(release, 'identity_template');
      const recommendations = identityRecommendations(release, depSource, {});
      const uses = chains.filter(({ chain }) => chain.some(entry => entry.depMarketId === dep.id));
      const hint = describeIdentityHint({ name: release.manifest.name, ...recommendations,
        ...describeIdentityHint(uses.flatMap(({ chain }) => chain).find(entry => entry.depMarketId === dep.id && entry.hint)?.hint) });
      const memberNames = uses.map(({ seatName, member, chain }) => {
        const primary = chain.find(entry => entry.position === 0);
        const name = describeIdentityHint(primary?.hint)?.name ?? (primary && releases.get(primary.depMarketId)?.manifest.name);
        return resolveIdentityNameTemplate(seatName, name, [primary?.templateIdentityId, text(member.harness)]);
      });
      if (memberNames.length) this.seats.set(dep.id, memberNames);
      const ranked = rankedIdentities(localReadyIdentities, dep.id, hint);
      const prior = before.find(row => row.id === dep.id);
      const explicit = this.identityChoice(dep.id);
      const localId = this.options.localIds?.[dep.id];
      const historicalId = prior ? receipt?.bindings?.[dep.id] : undefined;
      const previous = historicalId ? await this.snapshot('identity_template', historicalId) : undefined;
      const localReceipt = historicalId ? this.state.identityInstances[historicalId] : undefined;
      const adopted = localReceipt?.marketId === dep.id && localReceipt.installedFor?.startsWith(owner) &&
        compareVersion(dep.version, localReceipt.base.version) >= 0;
      const historical = previous?.exists && historicalId ? {
        localId: historicalId, kind: adopted ? 'adopted-copy' as const : 'reused-existing' as const,
      } : undefined;
      const preferred = localId ? ranked.find(row => row.localId === localId && row.tier === 'same-origin')
        : ranked.find(row => row.tier === 'same-origin' || row.tier === 'same-model-exact');
      const useExisting = (localId: string): IdentityChoice => ({ mode: 'use-existing', localId });
      const historicalBinding = historical && previous ? adopted ? this.historicalChoice(previous, historical.localId) : useExisting(historical.localId) : undefined;
      const keepHistorical = historicalBinding && (!localId || localId === historicalId) && preservesHistoricalChoice(explicit.choice, historicalBinding);
      const effectiveChoice = explicit.choice ?? (keepHistorical ? historicalBinding
        : formerlyOmitted.has(dep.id) && !localId ? { mode: 'omit' } : preferred ? useExisting(preferred.localId) : { mode: 'pending' });
      const selection: Selection = { depMarketId: dep.id, templateIdentityId: localSlug(dep.id), name: hint?.name ?? release.manifest.name,
        usedBySeats: memberNames, hint, rankedLocalIdentities: ranked, defaultNewBind: suggestRoute(localReadyRoutes, hint),
        effectiveChoice, userSelected: Boolean(explicit.choice || localId), lockedHistorical: historical,
        upgradeDiff: receipt ? formerlyOmitted.has(dep.id) ? 'previously-omitted' : !prior ? 'new' : equal(prior, dep) ? 'unchanged' : 'updated' : undefined };
      selections.set(dep.id, selection);
      if (historical && keepHistorical) {
        this.identityTargets.set(dep.id, { id: historical.localId, reuse: historicalBinding.mode === 'use-existing' });
      } else {
        const selected = explicit.choice;
        if (selected?.mode === 'use-existing' && !ranked.some(row => row.localId === selected.localId))
          this.issue(release, 'IDENTITY_NOT_READY', '所选本机身份当前不可用，请改选已就绪的身份。', 'identityBindings');
        await this.placeTemplateIdentity(selection, effectiveChoice, release, owner, root, explicit.legacy || !explicit.choice);
      }
    }
    this.seatIdentityPlan = { isUpgrade: Boolean(receipt), localReadyIdentities, localReadyRoutes, identities: [...selections.values()],
      seats: chains.flatMap(({ member, seatKey, seatName, chain }) => {
        if (!chain.length) return [];
        const retained = chain.filter(entry => !this.omitted.has(entry.depMarketId));
        const hasDirectHarness = Boolean(!member.identity && member.harness);
        const allOmitted = !hasDirectHarness && !retained.length;
        const entries: MarketSeatIdentityEntry[] = chain.map(entry => {
          const selection = selections.get(entry.depMarketId);
          const hint = describeIdentityHint({ ...selection?.hint, ...describeIdentityHint(entry.hint) });
          return { ...entry, name: hint?.name ?? selection?.name ?? entry.templateIdentityId, role: entry.position === 0 ? 'primary' : 'fallback', hint,
            upgradeDiff: selection?.upgradeDiff, effectiveChoice: selection?.effectiveChoice ?? { mode: 'pending' } };
        });
        const resolvedSeatName = resolveIdentityNameTemplate(seatName, entries[0]?.hint?.name, [entries[0]?.templateIdentityId]);
        if (allOmitted) this.issue(root, 'SEAT_IDENTITY_REQUIRED', `岗位「${resolvedSeatName}」至少需保留 1 个身份。`, seatKey);
        const primary = member.identity ? retained[0] : undefined;
        const rest = member.identity ? retained.slice(1) : retained;
        return [{ seatKey, seatName: resolvedSeatName,
          seatRole: text(member.role), fallbackPolicy: describeFallback(document.fallback), entries, allOmitted,
          effectivePrimary: primary?.depMarketId, effectiveFallbacks: rest.map(entry => entry.depMarketId),
          promotedFromFallback: primary?.position ? primary.depMarketId : undefined }];
      }) };
  }

  private async checkTemplateSeats(pkg: Package, type: ResourceType, candidate: Document) {
    for (const seat of templateSeats(type, candidate)) {
      if (hasSelfFallback(seat)) {
        const name = resolveIdentityNameTemplate(text(seat.overrideName) ?? text(seat.name) ?? pkg.name,
          describeIdentityHint(seat.identityHint)?.name, [text(seat.identity), text(seat.harness)]);
        this.issue(pkg, 'FALLBACK_SELF_IDENTITY', `「${name}」的替补身份不能与主身份相同，请改选。`, 'fallbackIdentities');
      }
      if (Array.isArray(seat.fallbackIdentities)) seat.fallbackIdentities = [...new Set(seat.fallbackIdentities)];
    }
    if (type !== 'secretary_template') return;
    const { harnesses, adapters } = await this.harnessCatalog();
    const ids = new Set(templateIdentityChain(candidate).map(entry => entry.templateIdentityId).filter(isValidHikooId));
    for (const id of ids) {
      const applied = this.revisions.find(([ref]) => ref.kind === 'identity' && ref.id === id)?.[2];
      const bindings: IdentityBindings | undefined = applied?.initialBindings ?? (await this.snapshot('identity_template', id)).localBindings;
      const harness = harnesses.find(row => row.id === bindings?.harness);
      const targetId = bindings?.targetId ?? harness?.targetId;
      if (harness?.capabilities?.dispatchOnly === true ||
        adapters?.some(adapter => adapter.targetId === targetId && adapter.capabilities?.dispatchOnly === true))
        this.issue(pkg, 'DISPATCH_ONLY_UNSUPPORTED', `身份「${id}」的引擎仅支持群聊派发，请为秘书改选可等待回复的身份。`, 'identityBindings');
    }
  }

  private async localOptions(pkg: Package, type: ResourceType, source: Document, candidate: Document, previous: Document | null): Promise<ResourceApplyOptions> {
    if (type === 'group_template') {
      const known = new Set(Array.isArray(previous?.members) ? previous.members.map(member => fields(member).id) : []);
      const direct = new Set((Array.isArray(candidate.members) ? candidate.members.map(fields) : [])
        .filter(member => !member.identity && !known.has(member.id)).map(member => member.id));
      const recommendedMemberHarnesses: Record<string, string> = {}, initialMemberHarnesses: Record<string, string> = {};
      for (const raw of Array.isArray(source.members) ? source.members : []) {
        const member = fields(raw);
        if (!member.harness || member.identity || !direct.has(member.id)) continue;
        const id = checkId(member.id);
        recommendedMemberHarnesses[id] = checkId(member.harness);
        const selected = await this.selectedHarness(pkg, 'template:' + pkg.id + ':member:' + id + ':harness');
        if (selected) initialMemberHarnesses[id] = selected.id;
      }
      return { ...(Object.keys(recommendedMemberHarnesses).length && { recommendedMemberHarnesses }),
        ...(Object.keys(initialMemberHarnesses).length && { initialMemberHarnesses }),
        applyRecommendedPermissions: this.options.groups?.[pkg.id]?.applyRecommendedPermissions === true };
    }
    if (type === 'secretary_template' && !previous) {
      const applyRecommendedGovernance = this.options.secretaries?.[pkg.id]?.applyRecommendedGovernance === true;
      const { permissionMode: _recommendedPermission, ...governance } = pkg.secretarySource?.recommendedGovernance ?? {};
      return { applyRecommendedGovernance, initialLocalOptions: {
        memory: typeof source.memory === 'string' ? source.memory : undefined,
        ...(applyRecommendedGovernance && governance),
      } };
    }
    return {};
  }

  private async occupied(type: ResourceType, id: string) {
    const local = await this.snapshot(type, id);
    if (local.exists || local.danglingCombinations?.length) return true;
    return type === 'identity_template' && await identityProfileState(this.home, id) !== 'none';
  }

  private async identityProfile(pkg: Package, ref: MarketResourceRef) {
    if (await identityProfileState(this.home, ref.id) === 'none') return ref;
    const suggestedLocalId = await this.alternative(ref, id => this.occupied('identity_template', id));
    if (this.options.localIds?.[pkg.id] !== undefined) {
      this.issue(pkg, 'LOCAL_ID_BROWSER_PROFILE_EXISTS', '该 ID 已有浏览器资料，请改用新的本机 ID 或先清理旧目录。', 'localId', { suggestedLocalId });
      return;
    }
    pkg.browserProfile = { localId: suggestedLocalId, collidedLocalId: ref.id, status: 'auto-isolated' };
    return { ...ref, id: suggestedLocalId };
  }

  private async resource(pkg: Package, release: VerifiedMarketPackage, type: ResourceType, blocked: string[]) {
    const source = packageResourceDocument(release, type);
    describePackage(pkg, source, this.packages, this.options);
    const bindings = this.bindings(release);
    const recommendations = type === 'identity_template' ? identityRecommendations(release, source, bindings) : undefined;
    const identity: IdentityPreview | undefined = recommendations && {
      model: recommendations.model, reasoningEffort: recommendations.reasoningEffort, protocol: recommendations.gatewayProtocol,
      login: 'harness', loginModes: ['harness'], canOverrideModel: true,
    };
    if (identity) pkg.identity = identity;
    const rows = resourceReceiptRows(this.state, type), target = this.identityTargets.get(pkg.id);
    const explicit = this.requestedId(pkg.id);
    const toolCopies = this.toolCopies.get(pkg.id);
    const preferred = this.keptCopies.get(pkg.id) ?? (toolCopies?.size === 1 ? [...toolCopies][0] : undefined);
    const copies = await this.copies(type, release, !blocked.length);
    const view = copies.map(row => instanceView(row));
    if (type === 'identity_template') pkg.identityInstances = view;
    else if (type === 'skill') pkg.skillInstances = view;
    else if (type === 'mcp') pkg.mcpInstances = view;
    else pkg.templateInstances = view.map(row => ({ ...row, resourceType: type }));
    if (!blocked.length && toolCopies && toolCopies.size > 1 && (!explicit || !toolCopies.has(explicit))) {
      this.issue(pkg, 'MARKET_COPY_REQUIRED', '多个采用者绑定了不同的本机工具，请选择本次操作的副本。', 'localId',
        { localIdOptions: [...toolCopies].sort() });
      return;
    }
    if (!blocked.length && !explicit && !preferred && copies.length > 1) {
      this.issue(pkg, 'MARKET_COPY_REQUIRED', '请选择要操作的本机副本，或另填本机 ID。', 'localId');
      return;
    }
    const id = checkId(explicit ?? preferred ?? copies[0]?.localId ?? localSlug(pkg.id));
    let ref: MarketResourceRef = { id, kind: marketResourceKind(type) };
    let local = blocked.length ? undefined : await this.snapshot(type, id);
    const key = resourceKey(type, id);
    const receipt: PlannedReceipt | undefined = Object.hasOwn(rows, key) ? rows[key] : copies.find(row => row.localId === id && row.pendingCommit);
    const own = receipt?.marketId === pkg.id ? receipt : undefined;
    if (local && target?.reuse && !own?.pendingCommit) {
      if (!local.exists) throw error('IDENTITY_NOT_FOUND', '所选本机身份不存在。');
      this.revisions.push([ref, local.revision]);
      this.reuse(pkg, ref, own?.base.version);
      return;
    }
    const historical = own && !sameRelease(own.base, pkg) && (!own.baseDocument || !own.dependencyLock)
      ? await this.catalog.approvedBase({ id: own.marketId, ...own.base }, type) : undefined;
    const before = own?.dependencyLock ?? (historical ? dependenciesOf(historical) : own ? dependenciesOf(release) : []);
    const oldOmitted = new Set(own?.omittedDependencies);
    this.dependencies(pkg, release, before.filter(dep => !oldOmitted.has(dep.id)), own?.bindings);
    if (blocked.length) {
      this.claim(pkg, ref);
      this.upgrades.push({ packageId: pkg.id, type, name: pkg.name, localId: id, baseVersion: own?.base.version,
        targetVersion: pkg.version, status: 'skipped', skippedByRejectedDependencies: blocked, fields: [] });
      this.step(pkg, ref, 'skip', own?.base.version, undefined, '用户拒绝采用依赖：' + blocked.join('、'));
      return;
    }
    if (!local) return;
    if (local.exists && !this.matchesReceipt(pkg.id, own)) {
      this.revisions.push([ref, local.revision]);
      if (toolCopies?.has(id)) return this.reuse(pkg, ref);
      await this.collision(pkg, ref, candidate => this.occupied(type, candidate));
      return;
    }
    if (type === 'identity_template' && !local.exists) {
      const isolated = await this.identityProfile(pkg, ref);
      if (!isolated) return;
      ref = isolated;
      if (ref.id !== id) local = await this.snapshot(type, ref.id);
    }
    this.claim(pkg, ref);
    const baseReceipt = local.exists ? own : undefined;
    if (baseReceipt && !sameRelease(baseReceipt.base, pkg) && compareVersion(pkg.version, baseReceipt.base.version) <= 0)
      throw error('MARKET_DOWNGRADE_BLOCKED', '请选择更新的封存版本，或另装一个副本。');

    const missing = this.installDependencies(release).find(dep => !Object.hasOwn(bindings, dep.id));
    if (missing) {
      if (!this.issues.some(issue => issue.packageId === missing.id) &&
        !this.changes.some(change => change.packageId === missing.id && !change.confirmed))
        this.issue(pkg, 'DEPENDENCY_TARGET_REQUIRED', '依赖缺少生效的本机 ID：' + missing.id);
      return;
    }
    const prior = baseReceipt?.baseDocument ?? (baseReceipt && packageResourceDocument(historical ?? release, type));
    const oldBindings = baseReceipt?.bindings ?? this.historicalBindings(before, bindings);
    const omitted = new Set(dependenciesOf(release).filter(dep => this.omitted.has(dep.id)).map(dep => dep.id));
    let remote = boundDocument(type, ref.id, source, bindings, true, omitted);
    let base = prior ? boundDocument(type, ref.id, prior, oldBindings, false, oldOmitted) : null;
    let current = local.document;
    const savedWorkspace = type === 'mcp' ? baseReceipt?.workspace ?? this.state.mcpInstances[id]?.resolvedWorkspace : undefined;
    if (type === 'mcp' && current && base) current = normalizeMcpForMarket(base, current, localSlug(pkg.id), ref.id, savedWorkspace);
    if (type === 'group_template') {
      const localMembers = new Map((Array.isArray(current?.members) ? current.members.map(fields) : []).map(row => [row.id, row]));
      const confirmed = this.options.groups?.[pkg.id]?.applyRecommendedPermissions === true;
      const withEffectivePermissions = (document: Document): Document => ({
        ...document, members: Array.isArray(document.members) ? document.members.map(value => {
          const { permissionMode, ...member } = fields(value);
          const existing = localMembers.get(member.id);
          const elevated = permissionMode === 'edits' || permissionMode === 'full-access';
          const effective = existing ? existing.permissionMode : elevated && !confirmed ? undefined : permissionMode;
          return effective === undefined ? member : { ...member, permissionMode: effective };
        }) : document.members,
      });
      remote = withEffectivePermissions(remote);
      if (base) base = withEffectivePermissions(base);
    }

    const install = !local.exists;
    const firstInstall = install && !own;
    const merge = threeWayMerge({ base, local: current, remote, excludedFields: local.excludedFields,
      driftWatchFields: type === 'identity_template' ? modelFields : undefined });
    const seat = type === 'secretary_template' && baseReceipt ? this.seatIdentityPlan?.seats[0] : undefined;
    const primary = seat?.effectivePrimary;
    const binding = primary && this.options.identityBindings?.[primary];
    if (binding && binding.mode === 'use-existing' && binding.localId !== current?.identity) {
      const field = merge.fields.find(field => field.id === 'identity' && field.kind === 'local');
      if (field) {
        field.kind = 'conflict';
        field.defaultChoice = null;
        merge.status = 'conflicts';
      }
    }
    const item: MarketUpgradeItem = { packageId: pkg.id, type, name: pkg.name, localId: ref.id, baseVersion: baseReceipt?.base.version,
      targetVersion: pkg.version, status: merge.status, fields: merge.fields.map(previewField), usedBySeats: this.seats.get(pkg.id) };
    this.upgrades.push(item);
    const choices = this.options.choices?.[pkg.id] ?? {};
    let pendingChoice = false;
    const provisional = Object.fromEntries(merge.fields.flatMap(field => {
      const choice = Object.hasOwn(choices, field.id) ? choices[field.id] : undefined;
      if (!choice && !field.defaultChoice) {
        pendingChoice = true;
        this.issue(pkg, 'MARKET_CHOICE_REQUIRED', '请选择保留本机或采纳上游。', field.path);
      }
      return choice || !field.defaultChoice ? [[field.id, choice ?? 'keep-local']] : [];
    }));
    const candidate = merge.apply(provisional);
    if (type === 'group_template' || type === 'secretary_template') {
      const effectiveFallback = describeFallback(candidate.fallback);
      if (pkg.groupSource) pkg.groupSource.fallback = effectiveFallback;
      if (pkg.secretarySource) pkg.secretarySource.fallback = effectiveFallback;
      if (this.seatIdentityPlan) for (const seat of this.seatIdentityPlan.seats) seat.fallbackPolicy = effectiveFallback;
    }
    await this.checkTemplateSeats(pkg, type, candidate);
    const chosenIdentity = text(candidate.identity);
    if (primary && chosenIdentity && chosenIdentity !== bindings[primary] &&
        (choices.identity || !merge.fields.some(field => field.id === 'identity' && !field.defaultChoice))) {
      const effectiveChoice = { mode: 'use-existing' as const, localId: chosenIdentity };
      bindings[primary] = chosenIdentity;
      const entry = seat.entries.find(row => row.depMarketId === primary);
      const selection = this.seatIdentityPlan?.identities.find(row => row.depMarketId === primary);
      if (entry) entry.effectiveChoice = effectiveChoice;
      if (selection) selection.effectiveChoice = effectiveChoice;
    }
    const applyOptions = await this.localOptions(pkg, type, source, candidate, current);
    if (type === 'mcp') {
      pkg.mcpSource = describeMcpSource(candidate);
      pkg.requiresWorkspace = requiresWorkspace(candidate);
      pkg.requiresAuthorization = Object.entries(fields(candidate.headers)).some(([key, value]) =>
        key.toLowerCase() === 'authorization' && value && typeof value === 'object' && Object.hasOwn(value, '$secret'));
      if (pkg.requiresWorkspace) this.workspace = applyOptions.workspace = await mcpWorkspace(this.options.workspace ?? savedWorkspace);
    }
    if (recommendations && identity) {
      applyOptions.marketRecommendations = recommendations;
      if (install) {
        const initial = await this.initialIdentity(pkg, identity, candidate);
        if (initial) {
          applyOptions.initialBindings = initial.bindings;
          await this.checkCompatibility(item, { ...initial.bindings, targetId: initial.targetId }, null, candidate, provisional, true, initial);
        }
      } else {
        const localBindings = directRoute(local) ?? local.localBindings ?? {};
        await this.checkCompatibility(item, localBindings, current, candidate, provisional, false);
        if (!equal(candidate.tools, current?.tools)) this.checkTools(pkg, candidate, await this.capabilities(localBindings));
      }
    }
    const { workspace } = applyOptions;
    this.revisions.push([ref, local.revision, applyOptions]);
    const documentChanged = install || !equal(candidate, omitMarketFields(current, local.excludedFields)) || Boolean(workspace && workspace !== savedWorkspace);
    let changed = documentChanged;
    if (!changed && type === 'identity_template' && baseReceipt && !sameRelease(baseReceipt.base, pkg)) {
      const releasedBase = historical ?? await this.catalog.approvedBase({ id: baseReceipt.marketId, ...baseReceipt.base }, type);
      const prior = identityRecommendations(releasedBase, packageResourceDocument(releasedBase, type), oldBindings);
      changed = !equal(applyOptions.marketRecommendations, prior);
    }
    if (changed && (local.readOnlyNative || local.localMeta?.readOnlyNative)) throw error('HARNESS_ASSET_READONLY', '原生只读资源请另装一个副本。');
    const change = this.change(pkg, ref, install ? 'create' : changed ? 'replace' : 'reuse',
      appliedFieldChanges(merge.fields, provisional, candidate));
    if (install && (type === 'skill' || type === 'mcp') && local.danglingCombinations?.length) {
      const combinations = [...local.danglingCombinations].sort((a, b) => a.id.localeCompare(b.id));
      const combinationIds = combinations.map(row => row.id);
      const review = this.review(pkg, ref.id, 'tools', '恢复工具组合中的缺失引用',
        combinations.map(row => row.name).join('、'), { combinationIds });
      change.danglingCombinations = combinations;
      change.suggestedLocalId = await this.alternative(ref, id => this.occupied(type, id));
      change.confirmationId = review.confirmationId;
      change.confirmed = review.confirmed;
      if (review.confirmed) applyOptions.confirmedCombinationIds = combinationIds;
    }
    if (!changed && !baseReceipt?.pendingCommit && sameRelease(baseReceipt?.base, pkg) && equal(omitted, oldOmitted) &&
        (!primary || bindings[primary] === oldBindings[primary])) {
      if (!pendingChoice) item.status = 'up-to-date';
      this.step(pkg, ref, 'reuse', baseReceipt?.base.version);
      return;
    }
    if (!pendingChoice && !documentChanged && baseReceipt) item.status = 'fast-forward';
    if (changed && type === 'mcp' && pkg.source === 'community') {
      const { transport, command, url } = pkg.mcpSource ?? {};
      const details = [transport, command ?? url, pkg.ownerGithub && '@' + pkg.ownerGithub].filter(Boolean).join(' · ');
      this.review(pkg, ref.id, 'tools', '允许安装此社区 MCP', details, [pkg.content_sha256, local.revision, workspace, candidate]);
    }

    this.step(pkg, ref, install ? 'install' : 'upgrade', baseReceipt?.base.version, async () => {
      const initialGateway = applyOptions.initialBindings?.gateway;
      if (initialGateway && this.plannedGateways.has(initialGateway) && text(candidate.model)) {
        const caps = await this.capabilities(applyOptions.initialBindings ?? {});
        const gateway = this.gatewayRows.find(row => row.id === initialGateway);
        const check = await checkModel(this.host, undefined, text(candidate.model), caps,
          { gateway: initialGateway }, compatibleGatewayProtocols(gateway, caps));
        if (check?.status === 'unsupported') throw error('MODEL_UNSUPPORTED', check.message ?? '新建网关不支持所选模型。');
      }
      const apply = () => applyMarketResource(this.host, type, ref.id, candidate, local.revision, applyOptions);
      const applied = firstInstall ? await this.applyFirstInstall({ resourceType: type, localId: ref.id, marketId: pkg.id,
        base: pin(pkg), expectedDigest: fingerprint(omitMarketFields(candidate, local.excludedFields)),
        installedFor: target?.installFor, workspace }, apply, async () => (await exportMarketResource(this.host, type, ref.id)).exists)
        : changed ? await apply() : undefined;
      if (!changed && (await exportMarketResource(this.host, type, ref.id)).revision !== local.revision)
        throw error('LOCAL_RESOURCE_CHANGED', '本机资源已变化，请重新预览。');
      await this.commit(state => {
        const baseDocument = omitMarketFields(source, local.excludedFields);
        const metadata = { baseDocument, bindings, dependencyLock: dependenciesOf(release), updatedAt: new Date().toISOString() };
        if (type === 'skill') {
          const files = skillPackageFiles(release).map(file => ({ path: file.path, bytes: file.bytes, mode: file.mode === '100755' ? 0o700 : 0o600 }));
          state.skillInstances[ref.id] = { ...skillReceipt(release, ref.id, { kind: 'directory', files, directories: [] }), ...metadata };
        } else if (type === 'mcp') state.mcpInstances[ref.id] = { ...mcpReceipt(release, ref.id, source, workspace), ...metadata };
        else if (type === 'identity_template') state.identityInstances[ref.id] = { ...identityReceipt(release, ref.id), ...metadata,
          installedFor: target?.installFor ?? baseReceipt?.installedFor ?? this.state.identityInstances[ref.id]?.installedFor };
        else state.templateInstances[templateReceiptKey(type, ref.id)] = { ...templateReceipt(release, type, ref.id, bindings), ...metadata,
          ...(omitted.size && { omittedDependencies: [...omitted] }) };
        state.packages[pkg.id] = { ...pin(pkg), targets: [ref] };
      });
      if (firstInstall || baseReceipt?.pendingCommit) await this.writePending(type, ref.id);
      return applied?.warning;
    });
  }

  private installDependencies(release: VerifiedMarketPackage) {
    return dependenciesOf(release).filter(dep => !this.omitted.has(dep.id));
  }

  async addAll(releases: VerifiedMarketPackage[], root: VerifiedMarketPackage) {
    const rejected = new Set(this.options.rejectDependencies ?? []);
    const ids = new Set(releases.map(release => release.id));
    if ([...rejected].some(id => id === root.id || !ids.has(id))) throw error('INVALID_ARGUMENT', '只能拒绝本次计划中的依赖。');
    const byId = new Map(releases.map(release => [release.id, release]));
    await this.prepareTemplateBindings(root, byId);
    const included = new Map<string, MarketRelease['dependency_lock']>();
    const visit = async (release: VerifiedMarketPackage) => {
      if (included.has(release.id)) return;
      const dependencies = this.installDependencies(release);
      const deps = dependencies.length && await this.keepExisting(release) ? [] : dependencies;
      included.set(release.id, deps);
      for (const dep of deps) await visit(byId.get(dep.id)!);
    };
    await visit(root);
    const blocked = new Map<string, string[]>();
    for (const release of releases) {
      const deps = included.get(release.id);
      if (!deps) continue;
      const failures = rejected.has(release.id) ? [release.id] : [...new Set(deps.flatMap(dep => blocked.get(dep.id) ?? []))];
      if (failures.length) blocked.set(release.id, failures);
      else if (deps.length) await this.prepareToolBindings(release);
    }
    for (const release of releases) {
      if (!included.has(release.id)) continue;
      const type = release.manifest.type;
      const pkg = packageView(release);
      this.packages.push(pkg);
      const purpose = publishedPurpose(release);
      if (purpose) pkg.publishedPurpose = purpose.summary;
      const rejectedDependencies = blocked.get(pkg.id) ?? [];
      try {
        if (type === 'channel' || type === 'harness_adapter' || type === 'provider_preset') {
          if (rejectedDependencies.length) this.step(pkg, { kind: type === 'provider_preset' ? 'gateway' : 'plugin', id: localSlug(pkg.id) },
            'skip', undefined, undefined, '用户拒绝采用依赖。');
          else if (type === 'provider_preset') {
            const source = templateSource(release, type);
            describePackage(pkg, source, this.packages, this.options);
            await this.loadGateways();
            await preparePreset(this, pkg, source);
          } else await this.plugin(pkg, release, type);
        } else await this.resource(pkg, release, type, rejectedDependencies);
      } catch (cause) {
        if (cause instanceof MarketInstallError || isVortexError(cause)) {
          this.issue(pkg, cause.code, cause.message, cause.code === 'WORKSPACE_REQUIRED' ? 'workspace' : undefined);
        } else throw cause;
      }
    }
  }

  displayOptions(): MarketEffectiveOptions {
    return { workspace: this.workspace,
      providers: Object.keys(this.providerSelections).length ? this.providerSelections : undefined, routes: this.options.routes };
  }

  gateways() {
    return this.gatewayRows.map(row => ({
      id: row.id, name: row.name, entryKind: row.entryKind,
      ...(row.entryKind !== 'group' && { protocol: row.protocol ?? getGatewayIngressProtocols(row)[0] }),
      authMode: gatewayAuthMode(row), authorized: gatewayAuthorized(row, this.gatewayRows),
    }));
  }
}

const typeByCategory: Record<string, Package['type']> = {
  skills: 'skill', mcps: 'mcp', 'identity-templates': 'identity_template', 'group-templates': 'group_template',
  'secretary-templates': 'secretary_template', 'provider-presets': 'provider_preset', channels: 'channel', 'harness-adapters': 'harness_adapter',
};

function toolType(packageId: string) {
  const type = typeByCategory[packageId.split('/')[0]];
  return type === 'skill' || type === 'mcp' ? type : undefined;
}
