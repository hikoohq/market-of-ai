# Agent Desktop

市集收录的是 Vercel Labs 在 [Agent Desktop v1.4.1](https://github.com/vercel-labs/agent-desktop/releases/tag/v1.4.1) 发布的 [Skill](https://github.com/vercel-labs/agent-desktop/tree/e00ed7ab4b53e5dbbe2a01600783b33ca97fbd29/skills/agent-desktop)。

桌面操作依赖 macOS Accessibility、Windows UI Automation 或 Linux AT-SPI。macOS 截图还需要 Screen Recording。Hikoo 隔离工作区的 Seatbelt 沙箱默认限制这些能力。请在具备相应系统辅助功能授权、且运行环境允许这些操作的桌面会话中使用。

使用前安装固定版本并检查当前环境的权限。

```sh
npm install -g agent-desktop@1.4.1
agent-desktop status
agent-desktop permissions --guide
```

采用 Skill 后按随附的 `SKILL.md` 使用 CLI。
