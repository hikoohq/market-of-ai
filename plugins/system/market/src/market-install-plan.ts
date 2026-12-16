import { isDeepStrictEqual as equal } from 'node:util';
import { isValidHikooId, isVortexError, type PluginHostBridge } from '@hikoo-core/ai-law-contracts';
import { checkId, getGatewayIngressProtocols, type Document } from '@hikoo-core/ai-scroll-spec';
import {
  compareVersion, documentDifferences, error, fields, fingerprint, gatewayAuthMode, gatewayAuthorized, identityProfileState,
  identityReceipt, localSlug, mcpReceipt, mcpWorkspace, publishedPurpose, requiresWorkspace, skillReceipt, templateReceipt,
  templateReceiptKey, templateSource, text, visibleMarketValue, MarketInstallError, type GatewayChoiceSource, type IdentityInstanceReceipt, type Installations, type MarketChange,
  type MarketDependencyChange, type MarketEffectiveOptions, type MarketExecutionStepResult, type MarketHarness,
  type MarketInstallOptions, type MarketIssue, type MarketPreviewPackage, type MarketProtocol,
  type MarketRelease, type MarketResourceRef, type MarketReview, type MarketUpgradeCompatibility, type MarketUpgradeItem, type MergeChoice, type MergeFieldItem,
  type VerifiedMarketPackage,
} from '@hikoo-plugins/system-shared';
import { forgetAdoptedCopy, pruneMissingPresets } from './market-adopted.js';
import type { MarketCatalog } from './market-catalog.js';
import { checkModel, checkReasoningEffort, modelFields, type AdapterCapabilities } from './market-compat-check.js';
import { prepareMarketPlugin } from './market-install-plugins.js';
import type { MarketInstallStep } from './market-install-steps.js';
import { preparePreset, type SubscriptionTarget } from './market-install-presets.js';
import { omitMarketFields, threeWayMerge } from './market-merge-engine.js';
import { normalizeMcpForMarket } from './market-mcp-diff.js';
import { describeMcpSource, describePackage, instanceView, packageView } from './market-package-view.js';
import {
  applyMarketResource, boundDocument, dependenciesOf, exportMarketResource, identityRecommendations, marketResourceKind, packageResourceDocument,
  skillPackageFiles, type IdentityBindings, type MarketResourceExportResult, type ResourceApplyOptions, type ResourceType,
} from './market-resource-adapters.js';

type Registration = MarketHarness & { available?: boolean };
type MarketHarnesses = { harnesses: Registration[]; adapters?: { targetId: string; capabilities?: AdapterCapabilities }[] };
export type ReceiptWriter = (update: (state: Installations) => void) => Promise<void>;
type Package = MarketPreviewPackage;
type IdentityPreview = NonNullable<Package['identity']>;
const pin = (pkg: Package) => ({ version: pkg.version, commit: pkg.commit, content_sha256: pkg.content_sha256 });
const sameRelease = (base: ReturnType<typeof pin> | undefined, pkg: Package) => base?.version === pkg.version &&
  base.commit === pkg.commit && base.content_sha256 === pkg.content_sha256;

function compatibleGatewayProtocols(gateway: GatewayChoiceSource | undefined, caps: AdapterCapabilities | undefined, required?: MarketProtocol) {
  if (!gateway) return;
  const offered = getGatewayIngressProtocols(gateway);
  if (required && !offered.includes(required)) return [];
  const declared = caps?.supportedModelProtocols;
  return declared && offered.filter(value => (!required || value === required) && declared.includes(value));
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
    if (typeof value === 'string' && path.endsWith('.contentBase64')) return Buffer.from(value, 'base64').length + ' B';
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
  readonly gatewayRows: GatewayChoiceSource[] = [];
  prunedReceipts = false;
  private readonly claimed = new Map<string, string>();
  private readonly exports = new Map<string, Promise<MarketResourceExportResult>>();
  private readonly identityTargets = new Map<string, { id?: string; reuse?: boolean; installFor?: string }>();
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
    this.changes.push({ packageId: pkg.id, target, action, confirmed: true, fields: updates });
  }

  review(pkg: Package, target: string, kind: MarketReview['kind'], label: string, value: string, scope?: unknown) {
    const confirmationId = fingerprint([pkg.id, pkg.commit, target, kind, value, scope]);
    const confirmed = this.options.confirmations?.includes(confirmationId) ?? false;
    if (!this.reviews.some(row => row.confirmationId === confirmationId)) {
      this.reviews.push({ confirmationId, packageId: pkg.id, kind, label, value, confirmed });
    }
    return confirmed;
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
    if (this.options.keepExisting?.includes(pkg.id)) return this.reuse(pkg, ref);
    this.changes.push({ packageId: pkg.id, target: ref, action: 'replace', confirmed: false, fields: [], collision: true,
      canKeepExisting: true, suggestedLocalId: await this.alternative({ ...ref, id: baseId }, occupied) });
  }

  async placeGateway(pkg: Package, ref: MarketResourceRef, current: GatewayChoiceSource | undefined,
    occupied: (id: string) => Promise<boolean>, baseId: string, create: () => Promise<unknown>, proposed: Document) {
    const key = templateReceiptKey('provider_preset', ref.id), prev = this.state.templateInstances[key];
    const installed = this.state.packages[pkg.id];
    const own = prev?.marketId === pkg.id || installed?.targets.some(target => target.kind === 'gateway' && target.id === ref.id);
    if (current && !own) return this.collision(pkg, ref, occupied, baseId);
    this.claim(pkg, ref);
    if (current) {
      this.change(pkg, ref, 'reuse');
      this.step(pkg, ref, 'reuse', prev?.base.version ?? installed?.version);
      return;
    }
    this.change(pkg, ref, 'create', documentDifferences(undefined, proposed));
    this.plannedGateways.add(ref.id);
    this.step(pkg, ref, 'install', undefined, async () => {
      await create();
      await this.commit(state => {
        const base = pin(pkg);
        const targets = state.packages[pkg.id]?.targets.filter(target => target.id !== ref.id) ?? [];
        state.packages[pkg.id] = { ...base, targets: [...targets, ref], choices: {
          provider: this.providerSelections[pkg.id] ?? state.packages[pkg.id]?.choices?.provider,
          routes: this.options.routes?.[pkg.id] ?? state.packages[pkg.id]?.choices?.routes, defaultGatewayId: pkg.defaultGatewayId,
        } };
        state.templateInstances[key] = { resourceType: 'provider_preset', marketId: pkg.id, localId: ref.id, base };
      });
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
      info.pluginId + ' @ ' + info.version, [native.expectedActive, info.archiveSha256, native.community.catalogPublisherSpkiSha256]);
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
    return this.loadingGateways ??= this.host.callCapability<{ gateways: GatewayChoiceSource[] }>('gateway', 'gateways.list', {})
      .then(({ gateways }) => {
        this.gatewayRows.push(...gateways);
        if (pruneMissingPresets(this.state, gateways)) this.prunedReceipts = true;
      }, () => undefined);
  }

  private async selectedHarness(pkg: Package, key: string) {
    const requested = this.options.harnesses?.[key];
    if (!requested) return;
    const { harnesses } = await this.harnessCatalog();
    const harness = harnesses.find(row => row.id === requested && row.available === true);
    if (!harness) this.issue(pkg, 'HARNESS_UNAVAILABLE', '所选引擎 ' + requested + ' 当前不可用。', key);
    return harness;
  }

  private async capabilities(bindings: IdentityBindings) {
    if (!bindings.targetId && !bindings.harness) return;
    const { harnesses, adapters } = await this.harnessCatalog();
    const target = bindings.targetId ?? harnesses.find(row => row.id === bindings.harness)?.targetId;
    return adapters?.find(adapter => adapter.targetId === target)?.capabilities;
  }

  private checkTools(pkg: Package, doc: Document, caps?: AdapterCapabilities) {
    if (!Array.isArray(doc.tools)) return;
    if (doc.tools.some(tool => fields(tool).kind === 'skill') && caps?.skills === false)
      this.issue(pkg, 'SKILL_UNSUPPORTED', '当前引擎不支持此身份引用的 Skill。', 'tools');
    if (doc.tools.some(tool => fields(tool).kind === 'mcp') && caps?.mcp === false)
      this.issue(pkg, 'MCP_UNSUPPORTED', '当前引擎不支持此身份引用的 MCP。', 'tools');
  }

  private async initialIdentity(pkg: Package, identity: IdentityPreview, document: Document) {
    const harness = await this.selectedHarness(pkg, 'identity:' + pkg.id + ':harness');
    const recommendedPermissionMode = identity.recommendedPermissionMode;
    if (!harness) {
      if (recommendedPermissionMode === 'read-only') document.permissionMode = recommendedPermissionMode;
      return;
    }
    const selected = this.options.identities?.[pkg.id];
    const supply = selected?.supply;
    const gatewayId = supply?.mode === 'gateway' ? supply.gatewayId : undefined;
    const accountId = supply?.mode === 'account' ? supply.accountId : undefined;
    if (gatewayId) await this.loadGateways();
    const gateway = this.gatewayRows.find(row => row.id === gatewayId);
    const caps = await this.capabilities({ targetId: harness.targetId });
    const protocols = compatibleGatewayProtocols(gateway, caps, identity.protocol);
    const modelChoice = selected?.modelChoice;
    if (modelChoice?.mode === 'explicit') document.model = modelChoice.model;
    if (modelChoice?.mode === 'engine-default') delete document.model;
    if (selected?.reasoningEffortChoice !== undefined) {
      if (selected.reasoningEffortChoice === null) delete document.reasoningEffort;
      else document.reasoningEffort = selected.reasoningEffortChoice;
    }
    const model = text(document.model), reasoningEffort = text(document.reasoningEffort);
    const applyRecommendedPermission = Boolean(selected?.applyRecommendedPermission);
    Object.assign(identity, { model, reasoningEffort, gatewayId, canOverrideModel: caps?.modelOverride ?? true,
      reasoningEfforts: caps?.reasoningEfforts ? [...caps.reasoningEfforts] : undefined, applyRecommendedPermission });
    if (gatewayId && !gateway) this.issue(pkg, 'GATEWAY_NOT_FOUND', '所选网关不存在。', 'gatewayId');
    if (gateway && protocols?.length === 0) this.issue(pkg, 'GATEWAY_PROTOCOL_MISMATCH', '网关协议与所选引擎或模板不兼容。', 'gatewayId');
    if (gateway && !gatewayAuthorized(gateway, this.gatewayRows, model)) {
      const message = gateway.entryKind === 'group' && model ? '所选模型没有已授权的可用路线。' : '所选网关需要完成认证或确认。';
      this.issue(pkg, 'GATEWAY_AUTH_REQUIRED', message, 'gatewayId');
    }
    this.checkTools(pkg, document, caps);
    const bindings = { harness: harness.id, gateway: gatewayId, accountId,
      permissionMode: recommendedPermissionMode === 'read-only' || applyRecommendedPermission ? recommendedPermissionMode : undefined };
    return { bindings, targetId: harness.targetId, protocols };
  }

  private async checkCompatibility(item: MarketUpgradeItem, bindings: IdentityBindings, current: Document | null,
    candidate: Document, choices: Record<string, MergeChoice>, install: boolean, selectedProtocols?: readonly MarketProtocol[]) {
    const caps = await this.capabilities(bindings);
    if (bindings.gateway) await this.loadGateways();
    const gateway = this.gatewayRows.find(row => row.id === bindings.gateway);
    const gatewayName = gateway?.name;
    const protocols = selectedProtocols ?? compatibleGatewayProtocols(gateway, caps);
    const { harness, targetId, gateway: gatewayId, accountId } = bindings;
    item.compatibility = { localBindings: { harness, targetId, gateway: gatewayId, gatewayName, accountId } };
    for (const field of modelFields) {
      const row = item.fields.find(row => row.path === field);
      const currentValue = text(current?.[field]);
      const usesUpstream = row && (choices[row.id] ?? row.defaultChoice) === 'use-upstream';
      const targetValue = text(install || !row ? candidate[field] : row.upstream);
      if (currentValue === targetValue || (!usesUpstream && row?.kind === 'local')) continue;
      const deferred = bindings.gateway && this.plannedGateways.has(bindings.gateway) && protocols?.length;
      const check: MarketUpgradeCompatibility['model'] | MarketUpgradeCompatibility['reasoningEffort'] = field === 'model' ? deferred && targetValue
        ? { status: 'unknown' as const, reasonCode: 'GATEWAY_PENDING_INSTALL', gatewayId: bindings.gateway, currentValue, targetValue,
          message: '网关创建后将检查所选模型。' }
        : await checkModel(this.host, currentValue, targetValue, caps, bindings, protocols)
        : checkReasoningEffort(currentValue, targetValue, caps);
      if (!check) continue;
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
    const after = dependenciesOf(release);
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

  private async copies(type: ResourceType, marketId: string, checkExists = true): Promise<IdentityInstanceReceipt[]> {
    const rows = Object.values(resourceReceiptRows(this.state, type)).filter(row => row.marketId === marketId &&
      (type !== 'group_template' && type !== 'secretary_template' || 'resourceType' in row && row.resourceType === type));
    if (!checkExists) return rows;
    const exists = await Promise.all(rows.map(row => this.snapshot(type, row.localId)));
    return rows.filter((_, i) => exists[i].exists);
  }

  private requestedId(packageId: string) {
    return this.identityTargets.get(packageId)?.id ?? this.options.localIds?.[packageId];
  }

  private matchesReceipt(packageId: string, receipt: IdentityInstanceReceipt | undefined) {
    const anchor = this.identityTargets.get(packageId)?.installFor;
    return receipt?.marketId === packageId && (!anchor || receipt.installedFor === anchor);
  }

  private async keepExisting(release: VerifiedMarketPackage) {
    if (this.identityTargets.get(release.id)?.reuse) return true;
    const type = release.manifest.type;
    if (!this.options.keepExisting?.includes(release.id) || type === 'provider_preset' || type === 'channel' || type === 'harness_adapter') return false;
    const copies = await this.copies(type, release.id);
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
    const copies = await this.copies(type, release.id);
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

  private async prepareTemplateBindings(root: VerifiedMarketPackage, rejected: ReadonlyMap<string, string[]>) {
    const type = root.manifest.type;
    if (type !== 'group_template' && type !== 'secretary_template') return;
    const copies = await this.copies(type, root.id);
    const id = this.options.localIds?.[root.id] ?? copies[0]?.localId ?? localSlug(root.id);
    const receipt = copies.find(row => row.localId === id);
    if (!receipt && this.options.keepExisting?.includes(root.id) && (await this.snapshot(type, id)).exists) return;
    const anchor = [root.id, id, root.commit_sha].join(':');
    const before = receipt?.dependencyLock ?? (receipt
      ? dependenciesOf(await this.catalog.approvedBase({ id: root.id, ...receipt.base }, type)) : []);
    const document = packageResourceDocument(root, type);
    const members = type === 'secretary_template' ? [document] : Array.isArray(document.members) ? document.members.map(fields) : [];
    for (const dep of dependenciesOf(root).filter(dep => dep.id.startsWith('identity-templates/'))) {
      const memberNames = members.filter(member => [member.identity, ...(Array.isArray(member.fallbackIdentities) ? member.fallbackIdentities : [])]
        .some(value => typeof value === 'string' && (value === dep.id || value === localSlug(dep.id))))
        .map(member => text(member.name) ?? text(member.id) ?? localSlug(dep.id));
      if (memberNames.length) this.seats.set(dep.id, memberNames);
      const selected = this.options.identityBindings?.[dep.id];
      if ((selected?.mode === 'use-existing' ? this.options.rejectDependencies?.includes(dep.id) : rejected.has(dep.id))) continue;
      const sameCopies = await this.copies('identity_template', dep.id);
      const requested = this.options.localIds?.[dep.id];
      const explicitCopy = requested && selected?.mode !== 'install-new' && sameCopies.find(row => row.localId === requested);
      if (explicitCopy) {
        this.identityTargets.set(dep.id, { id: explicitCopy.localId, reuse: true });
        continue;
      }
      const historicalId = !requested && before.some(prior => prior.id === dep.id) ? receipt?.bindings?.[dep.id] : undefined;
      if (historicalId && (await this.snapshot('identity_template', historicalId)).exists) {
        this.identityTargets.set(dep.id, { id: historicalId, reuse: !sameCopies.some(copy => copy.localId === historicalId) });
        continue;
      }
      if (selected?.mode === 'use-existing') {
        this.identityTargets.set(dep.id, { id: selected.localId, reuse: true });
        continue;
      }
      const base = localSlug(dep.id);
      if (!requested && selected?.mode !== 'install-new' && sameCopies.length) {
        const preferred = sameCopies.find(row => row.localId === base) ?? sameCopies[0];
        this.identityTargets.set(dep.id, { id: preferred.localId, reuse: true });
        continue;
      }
      const resumed = sameCopies.find(row => row.installedFor === anchor);
      const proposed = requested ?? resumed?.localId ?? (sameCopies.length && (await this.snapshot('identity_template', base)).exists
        ? await this.alternative({ kind: 'identity', id: base }, candidate => this.occupied('identity_template', candidate)) : base);
      this.identityTargets.set(dep.id, { id: proposed, installFor: anchor });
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
        ...(Object.keys(initialMemberHarnesses).length && { initialMemberHarnesses }) };
    }
    if (type === 'secretary_template' && !previous) return { initialLocalOptions: {
      memory: typeof source.memory === 'string' ? source.memory : undefined,
      ...(this.options.secretaries?.[pkg.id]?.applyRecommendedGovernance ? pkg.secretarySource?.recommendedGovernance : {}),
    } };
    return type === 'skill' && !previous ? { metadata: { targetId: localSlug(pkg.id) } } : {};
  }

  private async occupied(type: ResourceType, id: string) {
    if ((await this.snapshot(type, id)).exists) return true;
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
      recommendedPermissionMode: recommendations.permissionMode, login: 'harness', loginModes: ['harness'], canOverrideModel: true,
      applyRecommendedPermission: false,
    };
    if (identity) pkg.identity = identity;
    const rows = resourceReceiptRows(this.state, type), target = this.identityTargets.get(pkg.id);
    const explicit = this.requestedId(pkg.id);
    const toolCopies = this.toolCopies.get(pkg.id);
    const preferred = this.keptCopies.get(pkg.id) ?? (toolCopies?.size === 1 ? [...toolCopies][0] : undefined);
    const copies = await this.copies(type, pkg.id, !blocked.length);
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
    const receipt = Object.hasOwn(rows, resourceKey(type, id)) ? rows[resourceKey(type, id)] : undefined;
    const own = receipt?.marketId === pkg.id ? receipt : undefined;
    if (local && target?.reuse) {
      if (!local.exists) throw error('IDENTITY_NOT_FOUND', '所选本机身份不存在。');
      this.revisions.push([ref, local.revision]);
      this.reuse(pkg, ref, own?.base.version);
      return;
    }
    const historical = own && !sameRelease(own.base, pkg) && (!own.baseDocument || !own.dependencyLock)
      ? await this.catalog.approvedBase({ id: own.marketId, ...own.base }, type) : undefined;
    const before = own?.dependencyLock ?? (historical ? dependenciesOf(historical) : own ? dependenciesOf(release) : []);
    this.dependencies(pkg, release, before, own?.bindings);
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

    const missing = dependenciesOf(release).find(dep => !Object.hasOwn(bindings, dep.id));
    if (missing) {
      if (!this.issues.some(issue => issue.packageId === missing.id) &&
        !this.changes.some(change => change.packageId === missing.id && !change.confirmed))
        this.issue(pkg, 'DEPENDENCY_TARGET_REQUIRED', '依赖缺少生效的本机 ID：' + missing.id);
      return;
    }
    const prior = baseReceipt?.baseDocument ?? (baseReceipt && packageResourceDocument(historical ?? release, type));
    const oldBindings = baseReceipt?.bindings ?? this.historicalBindings(before, bindings);
    const remote = boundDocument(type, ref.id, source, bindings);
    const base = prior ? boundDocument(type, ref.id, prior, oldBindings, false) : null;
    let current = local.document;
    const savedWorkspace = type === 'mcp' ? this.state.mcpInstances[id]?.resolvedWorkspace : undefined;
    if (type === 'mcp' && current && base) current = normalizeMcpForMarket(base, current, localSlug(pkg.id), ref.id, savedWorkspace);

    const install = !local.exists;
    const merge = threeWayMerge({ base, local: current, remote, excludedFields: local.excludedFields,
      driftWatchFields: type === 'identity_template' ? modelFields : undefined });
    const item: MarketUpgradeItem = { packageId: pkg.id, type, name: pkg.name, localId: ref.id, baseVersion: baseReceipt?.base.version,
      targetVersion: pkg.version, status: merge.status, fields: merge.fields.map(previewField), usedBySeats: this.seats.get(pkg.id) };
    this.upgrades.push(item);
    const choices = this.options.choices?.[pkg.id] ?? {};
    const provisional = Object.fromEntries(merge.fields.flatMap(field => {
      const choice = Object.hasOwn(choices, field.id) ? choices[field.id] : undefined;
      if (!choice && !field.defaultChoice) this.issue(pkg, 'MARKET_CHOICE_REQUIRED', '请选择保留本机或采纳上游。', field.path);
      return choice || !field.defaultChoice ? [[field.id, choice ?? 'keep-local']] : [];
    }));
    const candidate = merge.apply(provisional);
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
          await this.checkCompatibility(item, { ...initial.bindings, targetId: initial.targetId }, null, candidate, provisional, true, initial.protocols);
        }
      } else {
        const localBindings = local.localBindings ?? {};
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
    this.change(pkg, ref, install ? 'create' : changed ? 'replace' : 'reuse', appliedFieldChanges(merge.fields, provisional, candidate));
    if (!changed && sameRelease(baseReceipt?.base, pkg)) {
      this.step(pkg, ref, 'reuse', baseReceipt?.base.version);
      return;
    }
    if (!documentChanged && baseReceipt) item.status = 'fast-forward';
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
        const required = applyOptions.marketRecommendations?.gatewayProtocol;
        const check = await checkModel(this.host, undefined, text(candidate.model), caps,
          { gateway: initialGateway }, compatibleGatewayProtocols(gateway, caps, required));
        if (check?.status === 'unsupported') throw error('MODEL_UNSUPPORTED', check.message ?? '新建网关不支持所选模型。');
      }
      const applied = changed ? await applyMarketResource(this.host, type, ref.id, candidate, local.revision, applyOptions) : undefined;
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
          installedFor: target?.installFor ?? this.state.identityInstances[ref.id]?.installedFor };
        else state.templateInstances[templateReceiptKey(type, ref.id)] = { ...templateReceipt(release, type, ref.id, bindings), ...metadata };
        state.packages[pkg.id] = { ...pin(pkg), targets: [ref] };
      });
      return applied?.warning;
    });
  }

  async addAll(releases: VerifiedMarketPackage[], root: VerifiedMarketPackage) {
    const rejected = new Set(this.options.rejectDependencies ?? []);
    const ids = new Set(releases.map(release => release.id));
    if ([...rejected].some(id => id === root.id || !ids.has(id))) throw error('INVALID_ARGUMENT', '只能拒绝本次计划中的依赖。');
    const declaredRejected = new Map<string, string[]>();
    for (const release of releases) {
      const failures = rejected.has(release.id) ? [release.id] : dependenciesOf(release).flatMap(dep => declaredRejected.get(dep.id) ?? []);
      if (failures.length) declaredRejected.set(release.id, failures);
    }
    await this.prepareTemplateBindings(root, declaredRejected);
    const byId = new Map(releases.map(release => [release.id, release]));
    const included = new Map<string, MarketRelease['dependency_lock']>();
    const visit = async (release: VerifiedMarketPackage) => {
      if (included.has(release.id)) return;
      const dependencies = dependenciesOf(release);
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
