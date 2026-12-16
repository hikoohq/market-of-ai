import { z } from '@hikoo-core/ai-tide-core';
import { packageId } from '@hikoo-plugins/system-shared';

export interface DefaultMarketPackageSpec {
  readonly id: string;
  readonly type: 'skill' | 'mcp';
  readonly autoUpdate: boolean;
}

export const DEFAULT_MARKET_PACKAGES: readonly DefaultMarketPackageSpec[] = [
  { id: 'skills/agent-browser', type: 'skill', autoUpdate: true },
  { id: 'mcps/playwright', type: 'mcp', autoUpdate: true },
  { id: 'skills/agent-desktop', type: 'skill', autoUpdate: true },
];

const packagesSchema = z.array(z.strictObject({
  id: packageId,
  type: z.enum(['skill', 'mcp']),
  autoUpdate: z.boolean().default(true),
}).refine(spec => spec.id.startsWith(spec.type + 's/')));

function uniquePackages(packages: readonly DefaultMarketPackageSpec[]) {
  const unique = new Map<string, DefaultMarketPackageSpec>();
  for (const spec of packages) {
    if (!unique.has(spec.id)) unique.set(spec.id, spec);
  }
  return [...unique.values()];
}

export function resolveDefaultMarketPackages(
  override?: readonly DefaultMarketPackageSpec[],
  rawEnv = process.env.HIKOO_MARKET_DEFAULT_PACKAGES,
  warn?: (message: string) => void,
): readonly DefaultMarketPackageSpec[] {
  try {
    const input = override ?? (rawEnv?.trim() ? JSON.parse(rawEnv) : undefined);
    if (input !== undefined) return uniquePackages(packagesSchema.parse(input));
  } catch {
    warn?.('默认市场包清单无效，已使用内置清单。');
  }
  return DEFAULT_MARKET_PACKAGES;
}
