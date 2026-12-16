export { filterMarketItems, marketFilters, marketPin, marketTypeLabels } from "@hikoo-core/ai-weaver-ui/react";

export const MARKET_PUBLICATION_SLUG_OPTS = { minLength: 3, allowTrailingHyphen: false } as const;

export function assertAdoptedBase(expected: { version: string; commit: string } | undefined, base?: { version: string; commit: string }) {
  if (expected && (expected.version !== base?.version || expected.commit !== base.commit)) {
    throw new Error("采用记录已变化，请返回已采用列表，刷新后重新选择副本。");
  }
}
