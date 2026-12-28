import type { UiBridge } from "@hikoo-core/ai-law-contracts";
import { Button } from "@hikoo-core/ai-weaver-ui/react";
import {
  buildToolConsumerNavigatePayload,
  formatSecretaryIdentityMatchLabel,
  formatToolConsumerKindLabel,
  type MarketGroupIdentityInUseDetails,
  type MarketSecretaryIdentityInUseDetails,
  type MarketToolInUseDetails,
} from "../secretary-uninstall-preview.js";

export type MarketUninstallBlock =
  | { readonly kind: "secretary-identity"; readonly details: MarketSecretaryIdentityInUseDetails }
  | { readonly kind: "group-identity"; readonly details: MarketGroupIdentityInUseDetails }
  | { readonly kind: "tool"; readonly details: MarketToolInUseDetails };

interface Props {
  block: MarketUninstallBlock;
  bridge: UiBridge | null;
  en: boolean;
  onViewLocalIdentity?: (localId: string) => void;
}

export function MarketUninstallBlockCard({ block, bridge, en, onViewLocalIdentity }: Props) {
  if (block.kind === "secretary-identity") {
    return (
      <div className="market-uninstall-preview is-error" role="alert" data-identity-in-use="">
        <span>
          {en
            ? "Cannot uninstall yet: the following secretar(ies) still bind this identity. Rebind them first, then retry:"
            : "暂无法卸载：以下秘书仍绑定了该身份。请先前往为相关秘书改绑其他身份后再重试："}
        </span>
        <div className="market-uninstall-preview-list">
          {block.details.secretaries.map((sec) => (
            <div key={sec.id} className="market-uninstall-preview-item">
              <span>{sec.name} · {formatSecretaryIdentityMatchLabel(sec.match, en)}</span>
              {bridge && (
                <Button
                  size="small"
                  variant="quiet"
                  onClick={() => {
                    void bridge
                      .invoke("shell.navigate", {
                        pageId: "written-secretary",
                        section: "secretary",
                        secretaryId: sec.id,
                        tab: "mine",
                      })
                      .catch(() => undefined);
                  }}
                >
                  {en ? "Rebind ↗" : "去改绑 ↗"}
                </Button>
              )}
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (block.kind === "group-identity") {
    return (
      <div className="market-uninstall-preview is-error" role="alert" data-group-identity-in-use="">
        <span>
          {en
            ? "Cannot uninstall yet: the following project group seat(s) still bind this identity. Rebind them first, then retry:"
            : "暂无法卸载：以下项目组席位仍绑定了该身份。请先前往为相关席位改绑其他身份后再重试："}
        </span>
        <div className="market-uninstall-preview-list">
          {block.details.seats.map((seat) => (
            <div key={`${seat.workspaceId}:${seat.memberId}`} className="market-uninstall-preview-item">
              <span>
                {seat.groupName} · {seat.memberName} · {formatSecretaryIdentityMatchLabel(seat.match, en)}
              </span>
              {bridge && seat.workspaceId && (
                <Button
                  size="small"
                  variant="quiet"
                  onClick={() => {
                    void bridge
                      .invoke("shell.navigate", {
                        pageId: "written-groups",
                        section: "groups",
                        workspaceId: seat.workspaceId,
                        tab: "members",
                        ...(seat.memberId ? { memberId: seat.memberId } : {}),
                      })
                      .catch(() => undefined);
                  }}
                >
                  {en ? "Rebind ↗" : "去改绑 ↗"}
                </Button>
              )}
            </div>
          ))}
        </div>
      </div>
    );
  }

  const toolLabel = block.details.kind === "mcp" ? "MCP" : "Skill";
  return (
    <div className="market-uninstall-preview is-error" role="alert" data-tool-in-use="">
      <span>
        {en
          ? `Cannot uninstall this ${toolLabel} yet: remove references from the combination(s) and/or consumer(s) below first, then retry:`
          : `暂无法卸载该 ${toolLabel}：仍有以下工具组合或使用方正在引用它。请先解除相关引用后再重试：`}
      </span>
      <div className="market-uninstall-preview-list">
        {block.details.combinations.map((combo) => (
          <div key={`combo:${combo.id}`} className="market-uninstall-preview-item" data-tool-in-use-combo={combo.id}>
            <span>{en ? "Combination" : "工具组合"} · {combo.name}</span>
            {bridge && (
              <Button
                size="small"
                variant="quiet"
                onClick={() => {
                  void bridge
                    .invoke("shell.navigate", {
                      pageId: "plugin-hikoo-hand-of-ai",
                      tab: "combination",
                      itemId: combo.id,
                    })
                    .catch(() => undefined);
                }}
              >
                {en ? "Remove ref ↗" : "去解除 ↗"}
              </Button>
            )}
          </div>
        ))}
        {block.details.users.map((user) => {
          const navPayload = buildToolConsumerNavigatePayload(user.ref);
          const identityId = user.ref.startsWith("identity:") ? user.ref.slice("identity:".length).trim() : "";
          const canNavigate = Boolean((identityId && onViewLocalIdentity) || (bridge && navPayload));
          return (
            <div key={`user:${user.ref || user.name}`} className="market-uninstall-preview-item" data-tool-in-use-user={user.ref}>
              <span>{formatToolConsumerKindLabel(user.ref, user.label, en)} · {user.name}</span>
              {canNavigate && (
                <Button
                  size="small"
                  variant="quiet"
                  onClick={() => {
                    if (identityId && onViewLocalIdentity) {
                      onViewLocalIdentity(identityId);
                      return;
                    }
                    if (bridge && navPayload) {
                      void bridge.invoke("shell.navigate", navPayload).catch(() => undefined);
                    }
                  }}
                >
                  {en ? "Remove ref ↗" : "去解除 ↗"}
                </Button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
