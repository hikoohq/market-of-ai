import { failedPrecondition } from '@hikoo-core/ai-law-contracts';

export { PLUGIN_ERROR_REGISTRY } from '@hikoo-plugins/system-shared';

// GIT_NOT_INSTALLED is registered by the core error registry as SS-1118.
export function marketGitUnavailable() {
  return failedPrecondition(
    '未检测到可用的 Git。macOS 请运行 xcode-select --install 或安装 Git，Windows 请安装 Git for Windows，Linux 请通过系统包管理器安装 Git 后重试。',
    { code: 'GIT_NOT_INSTALLED', userFacing: true },
  );
}
