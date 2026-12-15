import { failedPrecondition } from '@hikoo-core/ai-law-contracts';
import { z } from '@hikoo-core/ai-tide-core';

export interface PublicationAccount {
  origin: string;
  user?: { id: string; display_name?: string; github_login?: string };
  state: 'logged-out' | 'logging-in' | 'logged-in' | 'expired';
}

const problem = z.object({ path: z.string(), message: z.string() });

export function intakeResponseError(status: number, value: unknown) {
  const parsed = z.object({ code: z.string(), message: z.string(), issues: z.array(problem).optional() }).safeParse(value);
  if (!parsed.success) return failedPrecondition(`平台服务返回错误（HTTP ${status}），请重试。`, { status });
  const { code, message, issues } = parsed.data;
  return failedPrecondition(message, { status, remoteCode: code, issues });
}
