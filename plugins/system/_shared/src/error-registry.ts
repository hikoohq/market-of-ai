import type { ErrorRegistryEntry } from '@hikoo-core/ai-law-contracts';

export const PLUGIN_ERROR_REGISTRY: readonly ErrorRegistryEntry[] = [
  { code: 'BASE_SNAPSHOT_UNAVAILABLE_OFFLINE', ref: 'MK-1029', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'CHANNEL_TRIAL_NOT_ALLOWED', ref: 'MK-1034', categories: ['FORBIDDEN'], retryable: false },
  { code: 'CLOUD_SCENARIO_CONFIRM_FAILED', ref: 'MK-1046', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'CLOUD_SCENARIO_REVIEW_FAILED', ref: 'MK-1059', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'CLOUD_SCENARIO_SYNC_FAILED', ref: 'MK-1064', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'COMMUNITY_MARKET_HIDDEN', ref: 'MK-1090', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'DEPENDENCY_NOT_LOCKED', ref: 'MK-1120', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVALUATION_COMING_SOON', ref: 'MK-1228', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_ACCOUNT_CHANGED', ref: 'MK-1238', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_CATALOG_UNAVAILABLE', ref: 'MK-1245', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_COMPLETE_FAILED', ref: 'MK-1252', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_CREATE_REJECTED', ref: 'MK-1260', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_DELEGATED_TURN', ref: 'MK-1276', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_DRAFT_STALE', ref: 'MK-1284', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_EVIDENCE_CHANGED', ref: 'MK-1297', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_EVIDENCE_INVALID', ref: 'MK-1303', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_HARNESS_CAPABILITY', ref: 'MK-1310', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_HARNESS_REQUIRED', ref: 'MK-1322', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_IDENTITY_AMBIGUOUS', ref: 'MK-1334', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_IDENTITY_LOGIN', ref: 'MK-1349', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_IDENTITY_MISSING', ref: 'MK-1358', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_JUDGE_CHANGED', ref: 'MK-1368', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_JUDGE_CORE_CONFLICT', ref: 'MK-1373', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_JUDGE_HARNESS', ref: 'MK-1384', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_JUDGE_INVALID', ref: 'MK-1399', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_JUDGE_MODEL', ref: 'MK-1402', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_JUDGE_SESSION', ref: 'MK-1416', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_JUDGE_TOOLS', ref: 'MK-1428', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_JUDGE_UNAVAILABLE', ref: 'MK-1432', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_LOGIN_REQUIRED', ref: 'MK-1443', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_MISSING_DELIVERABLE', ref: 'MK-1456', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_MODEL_INCOMPLETE', ref: 'MK-1461', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_OTHER_WORKER', ref: 'MK-1474', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_PACKAGE_UNAVAILABLE', ref: 'MK-1482', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_PRIVATE_SCENARIO', ref: 'MK-1498', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_PUBLIC_CONSENT_REQUIRED', ref: 'MK-1507', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_READBACK_FAILED', ref: 'MK-1519', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_READBACK_MISMATCH', ref: 'MK-1524', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_REQUEST_REUSED', ref: 'MK-1530', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_RESULT_NOT_READY', ref: 'MK-1548', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_RUN_ACTIVE', ref: 'MK-1551', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_RUN_MISSING', ref: 'MK-1568', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_SCENARIO_CHANGED', ref: 'MK-1578', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_SCENARIO_UNAVAILABLE', ref: 'MK-1588', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_SCENARIO_UNSUPPORTED', ref: 'MK-1591', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_SKILL_CHANGED', ref: 'MK-1607', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_SNAPSHOT_MISMATCH', ref: 'MK-1612', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_SUBJECT_CHANGED', ref: 'MK-1626', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_SUBJECT_INVALID', ref: 'MK-1637', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_SUBJECT_MISSING', ref: 'MK-1644', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_SUBJECT_SESSION', ref: 'MK-1657', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_SUBMITTING', ref: 'MK-1663', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_SUBMIT_UNAVAILABLE', ref: 'MK-1671', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_TOOLS_REQUIRED', ref: 'MK-1687', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_UPLOAD_FAILED', ref: 'MK-1697', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_UPLOAD_TARGET', ref: 'MK-1702', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'EVAL_VISIBILITY_CHANGED', ref: 'MK-1719', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'GATEWAY_AUTH_REQUIRED', ref: 'MK-1720', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'GATEWAY_PROTOCOL_MISMATCH', ref: 'MK-1748', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'HARNESS_ASSET_READONLY', ref: 'MK-1752', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'IDENTITY_EXPORT_UNSAFE', ref: 'MK-1772', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'IDENTITY_NOT_FOUND', ref: 'MK-1782', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'INVALID_IDENTITY_FIELD', ref: 'MK-1819', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'INVALID_MCP', ref: 'MK-1823', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'INVALID_PACKAGE_ENTRY', ref: 'MK-1834', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'INVALID_PACKAGE_REF', ref: 'MK-1847', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'INVALID_PLUGIN_RELEASE', ref: 'MK-1854', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'INVALID_SKILL', ref: 'MK-1862', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'LOCAL_ID_COLLISION', ref: 'MK-1880', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'LOCAL_RESOURCE_CHANGED', ref: 'MK-1891', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'LOCAL_RESOURCE_UNSAFE', ref: 'MK-1900', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'LOCAL_SCENARIO_EXISTS', ref: 'MK-1914', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'LOCAL_SCENARIO_READBACK_FAILED', ref: 'MK-1921', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'MARKET_CATALOG_FETCH_FAILED', ref: 'MK-2470', categories: ['UNAVAILABLE'], retryable: true },
  { code: 'MARKET_CATALOG_INCOMPATIBLE', ref: 'MK-2480', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'MARKET_CATALOG_INVALID', ref: 'MK-2490', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'MARKET_COPY_NOT_ADOPTED', ref: 'MK-2500', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'MARKET_DOWNGRADE_BLOCKED', ref: 'MK-1954', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'MCP_EXPORT_UNSAFE', ref: 'MK-1967', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'MCP_NOT_FOUND', ref: 'MK-1988', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'MODEL_UNSUPPORTED', ref: 'MK-2003', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'PACKAGE_TOO_LARGE', ref: 'MK-2026', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'PIN_MISMATCH', ref: 'MK-2038', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'PLUGIN_VERIFICATION_FAILED', ref: 'MK-2041', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'PUBLICATION_CHANNEL_INVALID', ref: 'MK-2069', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'PUBLICATION_CONTRIBUTION_INVALID', ref: 'MK-2074', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'PUBLICATION_DRAFT_INVALID', ref: 'MK-2084', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'PUBLICATION_IDENTITY_INVALID', ref: 'MK-2093', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'PUBLICATION_MCP_INVALID', ref: 'MK-2104', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'PUBLICATION_PURPOSE_CANCELLED', ref: 'MK-2118', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'PUBLICATION_PURPOSE_FAILED', ref: 'MK-2120', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'PUBLICATION_PURPOSE_INVALID', ref: 'MK-2130', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'PUBLICATION_PURPOSE_NOT_FOUND', ref: 'MK-2145', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'PUBLICATION_PURPOSE_PRIVATE_INPUT', ref: 'MK-2153', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'PUBLICATION_REVISION_INVALID', ref: 'MK-2166', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'PUBLICATION_SKILL_INVALID', ref: 'MK-2176', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'PUBLICATION_TEMPLATE_INVALID', ref: 'MK-2189', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'RECEIPT_COMMIT_FAILED', ref: 'MK-2202', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'ROUTE_DUPLICATE_GATEWAY', ref: 'MK-2226', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'ROUTE_EXTERNAL_UNSUPPORTED', ref: 'MK-2237', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'ROUTE_NESTED_GROUP', ref: 'MK-2246', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'ROUTE_TARGET_NOT_FOUND', ref: 'MK-2251', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'SENSITIVE_CONTENT', ref: 'MK-2260', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'SKILL_CHOICE_REQUIRED', ref: 'MK-2276', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'SKILL_DIFF_FAILED', ref: 'MK-2281', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'SKILL_EXPORT_SENSITIVE', ref: 'MK-2298', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'SKILL_EXPORT_UNSAFE', ref: 'MK-2306', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'SKILL_INVALID_CHOICE', ref: 'MK-2312', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'SKILL_LEGACY_LAYOUT', ref: 'MK-2329', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'SKILL_NOT_FOUND', ref: 'MK-2348', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'SKILL_PATH_CONFLICT', ref: 'MK-2353', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'TEMPLATE_EXPORT_UNSAFE', ref: 'MK-2371', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'TEMPLATE_INSTANCE_NOT_FOUND', ref: 'MK-2389', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'TEMPLATE_LEAD_REQUIRED', ref: 'MK-2398', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'TRIAL_PRIVATE_ONLY', ref: 'MK-2404', categories: ['FORBIDDEN'], retryable: false },
  { code: 'WORKSPACE_REQUIRED', ref: 'MK-2450', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'WRITE_AUTH_REQUIRED', ref: 'MK-2467', categories: ['FAILED_PRECONDITION'], retryable: false },
];

export type MarketInstallErrorCode =
  | 'BASE_SNAPSHOT_UNAVAILABLE_OFFLINE'
  | 'CLOUD_SCENARIO_CONFIRM_FAILED'
  | 'CLOUD_SCENARIO_REVIEW_FAILED'
  | 'CLOUD_SCENARIO_SYNC_FAILED'
  | 'COMMUNITY_MARKET_HIDDEN'
  | 'DEPENDENCY_NOT_LOCKED'
  | 'EVAL_ACCOUNT_CHANGED'
  | 'EVAL_CATALOG_UNAVAILABLE'
  | 'EVAL_COMPLETE_FAILED'
  | 'EVAL_CREATE_REJECTED'
  | 'EVAL_DELEGATED_TURN'
  | 'EVAL_DRAFT_STALE'
  | 'EVAL_EVIDENCE_CHANGED'
  | 'EVAL_EVIDENCE_INVALID'
  | 'EVAL_HARNESS_CAPABILITY'
  | 'EVAL_HARNESS_REQUIRED'
  | 'EVAL_IDENTITY_AMBIGUOUS'
  | 'EVAL_IDENTITY_LOGIN'
  | 'EVAL_IDENTITY_MISSING'
  | 'EVAL_JUDGE_CHANGED'
  | 'EVAL_JUDGE_CORE_CONFLICT'
  | 'EVAL_JUDGE_HARNESS'
  | 'EVAL_JUDGE_INVALID'
  | 'EVAL_JUDGE_MODEL'
  | 'EVAL_JUDGE_SESSION'
  | 'EVAL_JUDGE_TOOLS'
  | 'EVAL_JUDGE_UNAVAILABLE'
  | 'EVAL_LOGIN_REQUIRED'
  | 'EVAL_MISSING_DELIVERABLE'
  | 'EVAL_MODEL_INCOMPLETE'
  | 'EVAL_OTHER_WORKER'
  | 'EVAL_PACKAGE_UNAVAILABLE'
  | 'EVAL_PRIVATE_SCENARIO'
  | 'EVAL_PUBLIC_CONSENT_REQUIRED'
  | 'EVAL_READBACK_FAILED'
  | 'EVAL_READBACK_MISMATCH'
  | 'EVAL_REQUEST_REUSED'
  | 'EVAL_RESULT_NOT_READY'
  | 'EVAL_RUN_ACTIVE'
  | 'EVAL_RUN_MISSING'
  | 'EVAL_SCENARIO_CHANGED'
  | 'EVAL_SCENARIO_UNAVAILABLE'
  | 'EVAL_SCENARIO_UNSUPPORTED'
  | 'EVAL_SKILL_CHANGED'
  | 'EVAL_SNAPSHOT_MISMATCH'
  | 'EVAL_SUBJECT_CHANGED'
  | 'EVAL_SUBJECT_INVALID'
  | 'EVAL_SUBJECT_MISSING'
  | 'EVAL_SUBJECT_SESSION'
  | 'EVAL_SUBMITTING'
  | 'EVAL_SUBMIT_UNAVAILABLE'
  | 'EVAL_TOOLS_REQUIRED'
  | 'EVAL_UPLOAD_FAILED'
  | 'EVAL_UPLOAD_TARGET'
  | 'EVAL_VISIBILITY_CHANGED'
  | 'GATEWAY_AUTH_REQUIRED'
  | 'GATEWAY_PROTOCOL_MISMATCH'
  | 'HARNESS_ASSET_READONLY'
  | 'IDENTITY_EXPORT_UNSAFE'
  | 'IDENTITY_NOT_FOUND'
  | 'INVALID_ARGUMENT'
  | 'INVALID_IDENTITY_FIELD'
  | 'INVALID_MCP'
  | 'INVALID_PACKAGE_ENTRY'
  | 'INVALID_PACKAGE_REF'
  | 'INVALID_PLUGIN_RELEASE'
  | 'INVALID_SKILL'
  | 'LOCAL_ID_COLLISION'
  | 'LOCAL_RESOURCE_CHANGED'
  | 'LOCAL_RESOURCE_UNSAFE'
  | 'LOCAL_SCENARIO_EXISTS'
  | 'LOCAL_SCENARIO_READBACK_FAILED'
  | 'MARKET_DOWNGRADE_BLOCKED'
  | 'MARKET_COPY_NOT_ADOPTED'
  | 'MARKET_LOGIN_REQUIRED'
  | 'MCP_EXPORT_UNSAFE'
  | 'MCP_NOT_FOUND'
  | 'MODEL_UNSUPPORTED'
  | 'PACKAGE_TOO_LARGE'
  | 'PIN_MISMATCH'
  | 'PLUGIN_VERIFICATION_FAILED'
  | 'PREVIEW_CHANGED'
  | 'PUBLICATION_CHANNEL_INVALID'
  | 'PUBLICATION_CONTRIBUTION_INVALID'
  | 'PUBLICATION_DRAFT_INVALID'
  | 'PUBLICATION_IDENTITY_INVALID'
  | 'PUBLICATION_MCP_INVALID'
  | 'PUBLICATION_PURPOSE_CANCELLED'
  | 'PUBLICATION_PURPOSE_FAILED'
  | 'PUBLICATION_PURPOSE_INVALID'
  | 'PUBLICATION_PURPOSE_NOT_FOUND'
  | 'PUBLICATION_PURPOSE_PRIVATE_INPUT'
  | 'PUBLICATION_REVISION_INVALID'
  | 'PUBLICATION_SKILL_INVALID'
  | 'PUBLICATION_TEMPLATE_INVALID'
  | 'RECEIPT_COMMIT_FAILED'
  | 'ROUTE_DUPLICATE_GATEWAY'
  | 'ROUTE_EXTERNAL_UNSUPPORTED'
  | 'ROUTE_NESTED_GROUP'
  | 'ROUTE_TARGET_NOT_FOUND'
  | 'SENSITIVE_CONTENT'
  | 'SKILL_CHOICE_REQUIRED'
  | 'SKILL_DIFF_FAILED'
  | 'SKILL_EXPORT_SENSITIVE'
  | 'SKILL_EXPORT_UNSAFE'
  | 'SKILL_INVALID_CHOICE'
  | 'SKILL_LEGACY_LAYOUT'
  | 'SKILL_NOT_FOUND'
  | 'SKILL_PATH_CONFLICT'
  | 'TEMPLATE_EXPORT_UNSAFE'
  | 'TEMPLATE_INSTANCE_NOT_FOUND'
  | 'TEMPLATE_LEAD_REQUIRED'
  | 'TOOL_FREE_SUMMARIZER_UNAVAILABLE'
  | 'WORKSPACE_REQUIRED';
