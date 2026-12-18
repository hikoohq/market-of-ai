import { isExecutionPermissionMode, resolveIdentityNameTemplate } from '@hikoo-core/ai-law-contracts';
import type { Document } from '@hikoo-core/ai-scroll-spec';
import { fields, text, type MarketFallbackPolicy, type MarketIdentityHintView, type MarketInstallOptions, type MarketPreviewPackage, type MarketSecretaryGovernance,
  type VerifiedMarketPackage } from '@hikoo-plugins/system-shared';

const list = (value: unknown) => Array.isArray(value) ? value : [];
const strings = (value: unknown) => list(value).filter((value): value is string => typeof value === 'string');
const references = (value: unknown) => list(value).map(fields).flatMap(row =>
  typeof row.kind === 'string' && typeof row.id === 'string' ? [{ kind: row.kind, id: row.id }] : []);

export function describeFallback(value: unknown): MarketFallbackPolicy | undefined {
  const { mode, maxWaitHours } = fields(value);
  const policy: MarketFallbackPolicy = {};
  if (mode === 'prompt' || mode === 'auto') policy.mode = mode;
  if (typeof maxWaitHours === 'number' && Number.isFinite(maxWaitHours) && maxWaitHours >= 0) policy.maxWaitHours = maxWaitHours;
  return Object.keys(policy).length ? policy : undefined;
}

export function describeIdentityHint(value: unknown): MarketIdentityHintView | undefined {
  const hint = fields(value);
  const view: MarketIdentityHintView = {};
  for (const key of ['name', 'harness', 'model', 'reasoningEffort'] as const) {
    const value = text(hint[key]);
    if (value) view[key] = value;
  }
  return Object.keys(view).length ? view : undefined;
}

export function describeIdentityChain(source: Document) {
  const identityHint = describeIdentityHint(source.identityHint);
  const fallbackIdentities = strings(source.fallbackIdentities);
  const fallbackIdentityHints = Object.fromEntries(Object.entries(fields(source.fallbackIdentityHints)).flatMap(([id, value]) => {
    const hint = describeIdentityHint(value);
    return hint ? [[id, hint]] : [];
  }));
  return { ...(identityHint && { identityHint }), ...(fallbackIdentities.length && { fallbackIdentities }),
    ...(Object.keys(fallbackIdentityHints).length && { fallbackIdentityHints }) };
}

export function instanceView<T extends { baseDocument?: Document; bindings?: Document; dependencyLock?: unknown; installedFor?: string }>(
  { baseDocument: _base, bindings: _bindings, dependencyLock: _lock, installedFor: _install, ...view }: T,
) { return view; }

export function describeMcpSource(doc: Document): NonNullable<MarketPreviewPackage['mcpSource']> {
  const command = text(doc.command);
  return { description: text(doc.description), transport: text(doc.type) ?? (command ? 'stdio' : text(doc.transport)),
    command, args: strings(doc.args), url: text(doc.url), envKeys: Object.keys(fields(doc.env)), headerKeys: Object.keys(fields(doc.headers)) };
}

export function packageView(release: VerifiedMarketPackage): MarketPreviewPackage {
  const { id, version, commit_sha, content_sha256, dependency_lock, manifest, source, upstream } = release;
  return { id, version, commit: commit_sha, content_sha256, dependency_lock, type: manifest.type,
    name: manifest.name, summary: manifest.summary, source, ownerGithub: manifest.owner_github, targets: [],
    ...(upstream ? { upstream } : {}) };
}

export function describePackage(pkg: MarketPreviewPackage, source: Document, packages: MarketPreviewPackage[], options: MarketInstallOptions) {
  const description = text(source.description);
  const findIdentityPackage = (id?: string) =>
    id ? packages.find(row => row.id === id || row.id === 'identity-templates/' + id) : undefined;
  switch (pkg.type) {
    case 'skill': {
      const files = fields(source.files);
      const content = fields(files['SKILL.md']).contentBase64;
      const body = typeof content === 'string' ? Buffer.from(content, 'base64').toString('utf8').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim() : undefined;
      pkg.skillSource = { description: description ?? text(pkg.summary), body: body?.slice(0, 12_000), files: Object.keys(files).slice(0, 32) };
      break;
    }
    case 'mcp':
      pkg.mcpSource = describeMcpSource(source);
      break;
    case 'identity_template':
      pkg.identitySource = { description, avatar: text(source.avatar), systemPrompt: text(source.systemPrompt), tools: references(source.tools) };
      break;
    case 'group_template': {
      const patrol = fields(source.patrol), idle = fields(source.idleWatch);
      const lanes = list(idle.lanes).map(fields).flatMap(lane => typeof lane.id === 'string'
        ? [{ id: lane.id, name: text(lane.name), memberIds: strings(lane.memberIds) }] : []);
      pkg.groupSource = { description, leadMemberId: text(source.leadMemberId), rules: text(source.rules), sharedTools: references(source.sharedTools),
        fallback: describeFallback(source.fallback),
        applyRecommendedPermissions: options.groups?.[pkg.id]?.applyRecommendedPermissions === true,
        members: list(source.members).map(fields).flatMap(member => {
          if (typeof member.id !== 'string' || typeof member.name !== 'string') return [];
          const overrideName = text(member.overrideName);
          const identity = text(member.identity);
          const harness = text(member.harness);
          const { permissionMode } = member;
          const identityPkg = findIdentityPackage(identity);
          const identityHintName = text(fields(member.identityHint).name);
          const resolvedName = resolveIdentityNameTemplate(
            overrideName || member.name,
            identityPkg?.name ?? identityHintName,
            [identity, harness, member.id],
          ) || member.id;
          return [{
            id: member.id,
            name: member.name,
            overrideName,
            resolvedName,
            role: text(member.role),
            identity,
            ...describeIdentityChain(member),
            harness,
            ...(isExecutionPermissionMode(permissionMode) && permissionMode !== 'inherit' && { permissionMode }),
            instructions: text(member.instructions),
            tools: references(member.tools),
          }];
        }),
        patrol: source.patrol ? { enabled: typeof patrol.enabled === 'boolean' ? patrol.enabled : undefined,
          memberId: text(patrol.memberId), intervalMinutes: typeof patrol.intervalMinutes === 'number' ? patrol.intervalMinutes : undefined } : undefined,
        idleWatch: source.idleWatch ? { mode: text(idle.mode), lanes } : undefined, orgChart: source.orgChart };
      break;
    }
    case 'secretary_template': {
      const id = text(source.identity);
      const identity = findIdentityPackage(id);
      const name = text(source.name);
      const resolvedName = name
        ? resolveIdentityNameTemplate(name, identity?.name ?? describeIdentityHint(source.identityHint)?.name, [id, text(source.harness)])
        : undefined;
      const { permissionMode, ...governance } = fields(source.recommendedGovernance);
      const recommendedGovernance: MarketSecretaryGovernance = {
        ...governance, ...(isExecutionPermissionMode(permissionMode) && permissionMode !== 'inherit' && { permissionMode }),
      };
      pkg.secretarySource = { name, resolvedName, description: description ?? text(source.bio),
        identity: id, ...describeIdentityChain(source), fallback: describeFallback(source.fallback),
        avatar: text(source.avatar) ?? identity?.identitySource?.avatar, soul: text(source.soul), memory: text(source.memory),
        dispatchOnly: typeof source.dispatchOnly === 'boolean' ? source.dispatchOnly : undefined,
        patrolIntervalMinutes: typeof source.patrolIntervalMinutes === 'number' ? source.patrolIntervalMinutes : undefined,
        ...(Object.keys(recommendedGovernance).length > 0 && { recommendedGovernance }),
        applyRecommendedGovernance: Boolean(options.secretaries?.[pkg.id]?.applyRecommendedGovernance) };
      break;
    }
    case 'provider_preset': {
      const caps = fields(source.capabilities);
      pkg.providerSource = { description, supportedProtocols: strings(source.supportedProtocols), defaultUpstreamUrl: text(source.defaultUpstreamUrl),
        defaultAuthMode: text(source.defaultAuthMode), defaultModel: text(source.defaultModel),
        capabilities: { listModels: caps.listModels === true, queryQuota: caps.queryQuota === true, classifyError: caps.classifyError === true } };
      break;
    }
  }
}
