import type { HarnessCapabilities, PluginHostBridge } from '@hikoo-core/ai-law-contracts';
import type {
  CanRunModelResult, MarketCompatFieldCheck, MarketProtocol, MarketUpgradeCompatibility,
} from '@hikoo-plugins/system-shared';
import type { IdentityBindings } from './market-resource-adapters.js';

export type AdapterCapabilities = HarnessCapabilities & { models?: readonly (string | { id: string })[] };
export const modelFields = ['model', 'reasoningEffort'] as const;
export type ModelField = typeof modelFields[number];

export async function checkModel(host: PluginHostBridge, currentValue: string | undefined, targetValue: string | undefined,
  caps: AdapterCapabilities | undefined, bindings: IdentityBindings, protocols?: readonly MarketProtocol[]): Promise<MarketUpgradeCompatibility['model']> {
  if (!targetValue) return { status: 'supported', reasonCode: 'MODEL_CLEARED', currentValue, targetValue };
  const gatewayId = bindings.gateway;
  let result: CanRunModelResult;
  if (gatewayId) {
    const unavailable = { status: 'unknown', reasonCode: 'GATEWAY_CHECK_UNAVAILABLE' } as const;
    if (!protocols) result = unavailable;
    else if (!protocols.length) result = { status: 'unsupported', reasonCode: 'GATEWAY_PROTOCOL_MISMATCH' };
    else {
      const responses = await Promise.all(protocols.map(async protocol => {
        const response = await host.callCapability<CanRunModelResult>('gateway', 'gateways.canRunModel',
          { gatewayId, modelId: targetValue, protocol }).catch(() => undefined);
        return response && ['supported', 'unsupported', 'unknown'].includes(response.status) ? response : unavailable;
      }));
      result = responses.find(row => row.status === 'supported') ?? responses.find(row => row.status === 'unknown') ?? responses[0];
    }
  } else if (caps?.modelOverride === false) {
    result = { status: 'unsupported', reasonCode: 'HARNESS_MODEL_OVERRIDE_UNSUPPORTED' };
  } else if (caps?.models?.length) {
    const found = caps.models.some(model => (typeof model === 'string' ? model : model.id) === targetValue);
    result = { status: found ? 'supported' : 'unsupported', reasonCode: found ? 'HARNESS_MODEL_MATCH' : 'HARNESS_MODEL_MISS' };
  } else {
    result = { status: 'unknown', reasonCode: 'HARNESS_MODELS_UNDECLARED' };
  }
  return { ...result, gatewayId, currentValue, targetValue,
    message: result.status === 'unsupported' ? (gatewayId
      ? `网关「${result.gatewayName ?? gatewayId}」不支持模型「${targetValue}」。`
      : `当前引擎不支持模型「${targetValue}」。`)
      : result.status === 'unknown' ? `无法确认当前绑定是否支持模型「${targetValue}」。` : undefined };
}

export function supportedReasoningEfforts(modelEfforts?: readonly string[], engineEfforts?: readonly string[]) {
  if (!modelEfforts) return engineEfforts && [...engineEfforts];
  return engineEfforts ? modelEfforts.filter(effort => engineEfforts.some(engine => engine.toLowerCase() === effort.toLowerCase())) : [...modelEfforts];
}

const effortRanks: Readonly<Record<string, number>> = { off: 0, none: 0, minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, max: 6 };
const effortRank = (effort: string) => Object.hasOwn(effortRanks, effort.toLowerCase()) ? effortRanks[effort.toLowerCase()] : undefined;

export function clampReasoningEffort(requested: string | undefined, supported: readonly string[] | undefined) {
  if (!requested || !supported) return { value: requested, clamped: false };
  const exact = supported.find(value => value.toLowerCase() === requested.toLowerCase());
  if (exact) return { value: exact, clamped: false };
  const rank = effortRank(requested);
  if (rank === undefined) return { clamped: false };
  const levels = supported.flatMap(value => {
    const rank = effortRank(value);
    return rank === undefined ? [] : [{ value, rank }];
  }).sort((a, b) => b.rank - a.rank);
  const nearest = levels.find(level => level.rank <= rank) ?? levels.at(-1);
  return { value: nearest?.value, clamped: nearest !== undefined };
}

export function modelMatchScore(actual?: string, expected?: string) {
  const a = actual?.trim().toLowerCase(), b = expected?.trim().toLowerCase();
  if (!a || !b) return 0;
  if (a === b) return 2;
  const bare = a.split('/').at(-1);
  return bare && bare === b.split('/').at(-1) ? 1 : 0;
}

export function checkReasoningEffort(currentValue: string | undefined, targetValue: string | undefined,
  caps?: AdapterCapabilities, modelEfforts?: readonly string[]): MarketCompatFieldCheck & { supportedValues?: string[] } {
  if (!targetValue) return { status: 'supported', reasonCode: 'REASONING_EFFORT_CLEARED', currentValue, targetValue };
  const supportedValues = supportedReasoningEfforts(modelEfforts, caps?.reasoningEfforts);
  if (!supportedValues) return { status: 'unknown', reasonCode: 'HARNESS_REASONING_EFFORTS_UNDECLARED', currentValue, targetValue,
    message: '当前引擎未声明可选推理强度。' };
  const supported = supportedValues.some(effort => effort.toLowerCase() === targetValue.toLowerCase());
  return { status: supported ? 'supported' : 'unsupported', reasonCode: supported ? 'HARNESS_REASONING_EFFORT_MATCH' : 'HARNESS_REASONING_EFFORT_MISS',
    currentValue, targetValue, supportedValues,
    message: supported ? undefined : supportedValues.length
      ? `所选模型不支持思考档位「${targetValue}」，可用档位为 ${supportedValues.join('、')}。`
      : '所选模型不支持设置思考档位。' };
}
