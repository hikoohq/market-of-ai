# Agent Desktop MCP

这份配方通过 `npx -y agent-desktop@1.4.1 mcp` 启动 [Agent Desktop v1.4.1](https://github.com/vercel-labs/agent-desktop/releases/tag/v1.4.1) 的原生 stdio MCP 服务。采用前需具备 Node.js 和 npx，首次启动会从 npm 获取固定版本。

桌面操作依赖 macOS Accessibility、Windows UI Automation 或 Linux AT-SPI。macOS 截图还需要 Screen Recording。Hikoo 隔离工作区的 Seatbelt 沙箱默认限制这些能力。请在具备相应系统辅助功能授权、且运行环境允许这些操作的桌面会话中使用。

如需提前检查当前环境，可以安装同一版本的 CLI 并查看权限状态。

```sh
npm install -g agent-desktop@1.4.1
agent-desktop status
agent-desktop permissions --guide
```
