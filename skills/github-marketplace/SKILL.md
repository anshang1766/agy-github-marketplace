---
name: github-marketplace
description: >-
  Use this skill whenever the user wants to open the GitHub Plugin & Skill Marketplace UI,
  search GitHub for Antigravity plugins, Claude Code plugins, MCP servers, or SKILL.md agent skills,
  inspect what skills or plugins are inside a GitHub repository, or install/manage community GitHub
  plugins and skills in one click.
---

# GitHub 插件与技能市场 (Antigravity GitHub Marketplace)

本技能由 `agy-github-marketplace` 插件提供，允许你在对话中直接打开可视化市场面板，或者通过工具帮用户在 GitHub 上搜索、解析并一键安装任何兼容的插件与 `SKILL.md` 技能。

## 核心工具使用指南

1. **打开可视化插件市场面板 (`open_marketplace`)**
   - 当用户说“打开插件市场”、“看看今天的每日推荐”、“打开市场面板”时，直接调用 MCP 工具 `open_marketplace`（可传入 `initialTab` 与 `initialQuery`，例如 `initialTab: "daily"` 直接进入「✨ 每日推荐与七日飙升周榜」页签）。
   - 该工具会自动在侧边栏或对话内渲染完整的交互式插件市场界面。

2. **获取每日推荐与本周七日 Star 飙升榜 (`get_daily_recommendations`)**
   - 当用户询问“今天有什么推荐的插件”、“最近一周哪些插件比较火 / Star 涨得最快”时，调用 `get_daily_recommendations`（支持 `kindFilter: "all" | "plugin" | "skill"` 与 `leaderboardSort: "surge" | "gain" | "rate"`）。
   - 返回每周一自动更新的近 7 天 GitHub Star 飙升总榜以及当日智能轮换的 6 款今日主打推荐。

3. **在 GitHub 上搜索插件或技能 (`search_github_extensions`)**
   - 当用户希望寻找某类功能的插件或技能（例如“帮我在 GitHub 找找做 PPT 或 PDF 的 skill”、“搜一下反重力的配额监控插件”）时，调用 `search_github_extensions`。
   - `preset` 参数支持：
     - `"antigravity"`：专门搜索反重力原生插件/Sidecar/MCP App
     - `"skills"`：搜索 `SKILL.md` 技能库（兼容 Claude Code / Codex / Antigravity）
     - `"plugins"`：搜索多平台插件与 MCP 服务
     - `"ecosystem"`（默认）：综合搜索 Agent 生态扩展
     - `"raw"`：按原始关键词搜索全部 GitHub 仓库

3. **深度解析仓库内部结构 (`inspect_github_repo`)**
   - 当用户给出某个 GitHub 仓库地址（如 `anthropics/skills`、`obra/superpowers`），或者你想在安装一个多技能合集仓库前确认其中有哪些子路径技能时，调用 `inspect_github_repo`。
   - 它会返回该仓库包含的所有 `SKILL.md` 子路径列表、子插件列表、布局类型以及安全风险评估（`green` / `blue` / `yellow` / `red`）。

4. **一键安装插件或独立技能 (`install_github_extension`)**
   - **单独安装某一个 Skill**：传入 `repoInput`（如 `"anthropics/skills"`）、`subpath`（如 `"skills/frontend-design"`）与 `installKind: "skill"`，即可将该技能极速安装到 `~/.gemini/config/skills/`（或当前工作区 `.agents/skills/`），下一轮对话立即生效。
   - **安装整个插件包**：传入 `repoInput` 与 `installKind: "plugin"`（支持自动将 Claude Code `.claude-plugin`、Gemini CLI 扩展或多技能仓库转换为标准反重力 `plugin.json` 目录结构）。
   - 若安全扫描等级为 `red` 或包含未审阅的 `hooks.json`，请先向用户说明风险并在用户确认后再执行安装。

5. **查看已安装的扩展 (`list_installed_extensions`)**
   - 调用 `list_installed_extensions` 查看本地全局与当前工作区已安装的插件与独立技能状态。
