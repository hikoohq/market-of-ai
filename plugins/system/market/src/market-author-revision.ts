import type { PluginHostBridge } from '@hikoo-core/ai-law-contracts';
import { MarketInstallError } from '@hikoo-plugins/system-shared';
import { checkTemplateContributionAvatars, sealedPurposeTemplate } from '@hikoo-plugins/system-shared';
import type { MarketCatalog } from './market-catalog.js';
import { revisionPurpose } from './market-publication-purpose.js';
import type { McpContribution } from '@hikoo-plugins/system-shared';
import { MarketPublication, type PublicationDraft } from './market-publication.js';
import type { TemplateContribution, TemplateType } from '@hikoo-plugins/system-shared';

type Selection = McpContribution | TemplateContribution;
export interface AuthorRevisionDraft extends PublicationDraft { selection?: Selection; version?: string }
const invalid = (message: string) => new MarketInstallError('PUBLICATION_REVISION_INVALID', message);

function nextPatch(base: string) {
  const parts = /^(\d+\.\d+\.)(\d+)$/.exec(base);
  return parts ? parts[1] + (BigInt(parts[2]) + 1n).toString() : '';
}

export class MarketAuthorRevision extends MarketPublication<AuthorRevisionDraft> {
  constructor(home: string, host: PluginHostBridge, private readonly type: 'mcp' | TemplateType,
    private readonly catalog: Pick<MarketCatalog, 'templateBase'>) {
    super(home, host, `publication-${type}-revision.json`, () => ({}));
  }

  stage(select: (trustedOrigin?: string) => Promise<Selection>) {
    return this.change(async (draft, slot) => {
      if (draft.remote) throw invalid('已有作者修订，请先在市场「投稿」查看原稿。');
      const origin = slot.owner?.origin;
      const selection = await select(origin);
      if ('resource_type' in selection) checkTemplateContributionAvatars(selection, origin);
      return this.save(slot, { selection, ...(this.type === 'mcp' && { version: nextPatch(selection.base.version) }) });
    });
  }

  editVersion(version: string) {
    return this.change(async (draft, slot) => {
      if (!draft.remote && draft.selection) return this.save(slot, { ...draft, version });
    });
  }

  preview(version?: string) {
    return this.change(async (draft, slot) => {
      if (draft.remote || !draft.selection) throw invalid('请先从本机副本选择作者修订。');
      const { selection } = draft;
      if ('resource_type' in selection) checkTemplateContributionAvatars(selection, slot.owner?.origin);
      if (this.type === 'mcp') {
        const next = (version ?? draft.version ?? '').trim();
        if (!next) throw invalid('请填写递增的新版本。');
        const before = await this.save(slot, { ...draft, version: next });
        return this.previewSubmission(slot, before, { type: this.type, version: next, mcp_revision: selection }, selection.market_id);
      }
      if (this.type === 'provider_preset') {
        return this.previewSubmission(slot, draft, { type: this.type, template_selection: selection }, selection.market_id);
      }
      if (!('resource_type' in selection) || selection.resource_type !== this.type) throw invalid('所选模板的类型已变化。');
      const archived = await this.catalog.templateBase({ id: selection.market_id, ...selection.base }, this.type);
      const changes = revisionPurpose(selection.changes, sealedPurposeTemplate(archived, this.type)?.description);
      return this.previewSubmission(slot, draft, { type: this.type, template_selection: { ...selection, changes } }, selection.market_id);
    });
  }
}
