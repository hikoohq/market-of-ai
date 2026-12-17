import { forbidden, isMarketCaller, MARKET_PLUGIN_ID, type MarketCaller, type MarketPage, type RpcCallContext } from '@hikoo-core/ai-law-contracts';
import type { MarketPackageType } from '@hikoo-plugins/system-shared';

const tools = ['skill', 'mcp'] as const;
const peopleDependencies = [...tools, 'identity_template', 'provider_preset'] as const;
const presets = ['provider_preset'] as const;
export const marketPolicies: Record<Exclude<MarketPage, 'hand'>, { root: readonly MarketPackageType[]; effects: readonly MarketPackageType[] }> = {
  skill: { root: ['skill'], effects: ['skill'] },
  mcp: { root: ['mcp'], effects: ['mcp'] },
  secretary: { root: ['secretary_template'], effects: [...peopleDependencies, 'secretary_template'] },
  channel: { root: ['channel'], effects: ['channel'] },
  templates: { root: ['group_template'], effects: [...peopleDependencies, 'group_template'] },
  gate: { root: presets, effects: presets },
  harness: { root: ['harness_adapter'], effects: ['harness_adapter'] },
  identity: { root: ['identity_template'], effects: peopleDependencies },
};

export function marketPolicy(scope: MarketCaller) {
  if (scope.page === 'hand') throw forbidden('请打开 Skill 或 MCP 的独立市场书签。');
  return marketPolicies[scope.page];
}

export function marketCallerAccess(caller: RpcCallContext | undefined) {
  if (!caller) return false;
  if (caller.marketCaller) return caller.marketCaller.page !== 'hand' && isMarketCaller(caller);
  return caller.callerKind === 'host' || (caller.callerKind === 'ui' && caller.callerId === MARKET_PLUGIN_ID)
    || (caller.callerKind === 'plugin' && caller.callerPrivileges?.includes('groups') === true);
}

export function marketReadAccess(caller: RpcCallContext | undefined) {
  return marketCallerAccess(caller);
}
