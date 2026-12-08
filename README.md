<div align="center">

<img src="assets/banner.svg" width="100%" alt="反重力 GitHub 插件与技能市场 Banner" />

<br />

[![License: MIT](https://img.shields.io/badge/License-MIT-6366f1.svg)](LICENSE)
[![Built-in Catalog](https://img.shields.io/badge/内置中文扩展库-1%2C037%2B-10b981.svg)](#一核心功能亮点)
[![Platform](https://img.shields.io/badge/平台支持-Windows%20%7C%20macOS%20%7C%20Linux-06b6d4.svg)](#二30-秒极速安装)
[![Antigravity Native](https://img.shields.io/badge/Google%20Antigravity-MCP%20App%20%2B%20Sidecar-8b5cf6.svg)](#三可视化界面与使用指南)

**[📖 交互式可视化指南 (`docs/index.html`)](./docs/index.html)** · **[🚀 30 秒安装](#二30-秒极速安装)** · **[🖥️ 界面导览](#三可视化界面与使用指南)** · **[🧭 装完去哪打开](#四装完扩展后去哪里打开)** · **[❓ 常见问题](#六常见问题-faq)**

</div>

---

**反重力 GitHub 插件与技能市场 (`agy-github-marketplace`)** 是一款专为 **Google Antigravity** 打造的全中文开源插件与 `SKILL.md` 技能商店。装上它之后，你可以直接在反重力客户端内部**用中文浏览、搜索并一键安装全球 GitHub 上的各类反重力插件、MCP 服务与多生态 Agent 技能**，所有带可视化界面的插件均会自动挂载到反重力**左上角「插件」栏**，点一下名字直达设置页。

---

## 一、核心功能亮点

- **✨ 每日推荐 × 每周一七日 Star 飙升热榜（双联动风向标）**
  - **每周一自动换新飙升池**：通过 GitHub Actions 定时任务与本地无配额历史比对引擎，每周一自动统计过去 7 天内 GitHub Star 上涨最快的一批热门反重力插件与高热 Agent 技能（支持切换查看全部 / 仅插件 / 仅 Skill，以及按综合飙升热度、7 日净增星标、7 日涨幅排序）。
  - **每日智能轮换主打款**：「✨ 每日推荐」页签与「🔥 扩展广场」首页顶部精选横幅每天从本周 7 日飙升池中轮换推荐主打扩展（周一至周日头牌不重样，支持一键「🎲 换一批」）。
- **🔥 1,260+ 全中文扩展广场（零延迟开箱即逛）**
  - 内置 **649 个反重力插件** 与 **388 个可独立单装的专业 `SKILL.md` 技能**，**100% 配备精翻简体中文简介**，覆盖侧边栏看板、配额与上下文监控、前端/UI/动效、后端/云/数据库、AI 与 Office（Word/Excel/PPT/PDF）文档处理、MCP 工具与安全审计等 10 大领域。
  - 支持一键 **「🔄 同步云端最新源」**，实时拉取公共社区插件注册表中新收录的扩展，新英文条目自动翻译为中文。
- **📌 带界面插件自动挂载至左上角「插件」栏**
  - 自动为所有下载的可视化插件补齐左上角侧边栏入口（`SIDECAR_UI_ENTRYPOINT_SIDEBAR`），装完无需翻找隐藏菜单，直接在左侧栏「插件」下点击即可打开。
- **⌨️ 原生中文拼音防打断 + 中英双语混合搜索**
  - 搜索框内置完整的输入法组合态保护（`compositionstart` / `compositionend`）与局部区域刷新，敲击中文拼音丝滑不跳字，搜 `配额`、`壁纸`、`文档` 或 `quota`、`docx`、`playwright` 均可秒级命中。
- **📦 任意 GitHub 仓库拆包单选直装 + 跨生态自动适配**
  - 粘贴任意 GitHub 仓库地址（如 `anthropics/skills`、`obra/superpowers`），单次扫描整个目录树，既可**只勾选其中某一个 `SKILL.md` 单独极速安装**，也能将 Claude Code（`.claude-plugin`）、Gemini CLI 扩展或多技能合集**自动规范化转换为反重力原生 `plugin.json` 插件**。
- **⚡ 免 API 配额焦虑的双引擎下载通道**
  - 融合 GitHub REST API 与 **Git 无树稀疏克隆（`--filter=blob:none`）** 双通道：彻底绕开国内易超时的 `raw.githubusercontent.com`，即使不配置 GitHub Token、匿名 API 额度为 `0/60` 时也能照常深度解析仓库与一键安装。
- **🛡️ 四级安全预审 & Windows 防目录锁死机制**
  - 自动扫描 `hooks.json`、`mcp_config.json` 与脚本文件标注安全等级；对包含 `.bat` / `.cmd` 系统级安装器的插件自动生成**免占用的独立安装器副本目录**，彻底告别 Windows `EBUSY` 文件夹锁死报错。

---

## 二、30 秒极速安装

> **环境要求**：已安装 **Google Antigravity** 桌面端，以及 **Node.js 18+**（终端执行 `node -v` 可确认）。

### 方式 1：Windows 双击一键安装（最推荐）

1. 克隆仓库或点击右上角 **Code → Download ZIP** 解压到本地：
   ```bash
   git clone https://github.com/anshang1766/agy-github-marketplace.git
   ```
2. 进入文件夹，直接双击运行：
   ```text
   一键安装到反重力.bat
   ```
3. 打开 **Google Antigravity**，在左上角 **「插件」** 下方点击 **「GitHub 插件市场」** 即可使用！

### 方式 2：命令行一键安装（Windows / macOS / Linux 通用）

```bash
git clone https://github.com/anshang1766/agy-github-marketplace.git
cd agy-github-marketplace
npm install --ignore-scripts
node node_modules/esbuild/install.js
npm run install:global
```

---

## 三、可视化界面与使用指南

<div align="center">
  <img src="assets/ui-overview.svg" width="100%" alt="插件市场可视化界面导览图" />
</div>

> 💡 **本地交互式说明书**：你也可以直接用浏览器打开仓库内的 [`docs/index.html`](./docs/index.html)（或开启 GitHub Pages），交互式点按体验五大功能页签的操作演示！

| 页签名称 | 你可以用它做什么 |
| :--- | :--- |
| **🔥 扩展广场** | 在 1,260+ 全中文插件与独立 Skill 中按类型、10 大分类、本周飙升度、星标数或推荐度秒级筛选，顶部内嵌今日飙升精选入口，点「一键安装」即装即用。 |
| **✨ 每日推荐（每周飙升）** | **每周一自动更新**过去 7 天内 GitHub Star 上涨最快的反重力插件与热门 Skill 飙升总榜，并按日期每日智能轮换 6 款主打推荐（支持按插件/Skill 筛选及「换一批」）。 |
| **🔍 GitHub 全网搜索** | 按「反重力专属」「Agent Skills」「多平台插件/MCP」「自由搜索」实时检索 GitHub 全网数万仓库，英文简介自动转中文。 |
| **📦 仓库解析直装** | 粘贴任意 `owner/repo` 或完整 URL，透视内部包含的所有子插件与 `SKILL.md` 清单，在线预览文档并按需勾选安装。 |
| **📤 上传与投稿** | 支持直接拖拽导入本地 `.zip` 压缩包、`SKILL.md` 或本地目录安装；同时支持将你的开源扩展一键投稿上架至全网公共广场（GitHub Actions 静态安检通过即免人工全自动合入）。 |
| **🧩 已安装管理** | 查看全局（`~/.gemini/config`）与当前工作区（`.agents`）所有已装扩展，一键**打开本地目录**、**看文档**、**更新**、**无损停用/启用**或**卸载**。 |
| **⚙️ 设置与加速** | 可选配置只读 GitHub Token（提升全网搜索额度至 5,000 次/小时）、配置 Git 镜像加速前缀与默认安装作用域。 |

### 在聊天框用自然语言直接指挥

除了点击可视化面板，本市场还自带配套对话技能 `github-marketplace`，你在任意对话里直接对反重力说：
- *“打开 GitHub 插件市场”*
- *“去市场帮我找几个好用的配额监控或 PDF 处理技能”*
- *“帮我看看 `anthropics/skills` 仓库里有哪些技能，把前端设计那个装上”*

---

## 四、装完扩展后去哪里打开？

<div align="center">
  <img src="assets/flow-diagram.svg" width="100%" alt="三类扩展从下载到生效全流程图" />
</div>

每次点击「一键安装」完成后，市场都会自动弹出 **「🎉 安装成功 · 启用指引」** 弹窗（并自动从该插件的 `README.md` 提取作者官方步骤）：

1. **🖥️ 带界面的可视化插件（监控看板、状态栏、路由中心等）**
   - 直接出现在反重力**左上角「插件」列表**（与 `GitHub 插件市场` 并排），点一下名字就能打开它的界面（也可在聊天窗口右侧辅助栏 `＋` 号中打开）。
2. **📘 AI 对话技能包（`SKILL.md` / 提示词规则）**
   - 技能包用于增强 AI 的专业能力，**没有独立弹窗界面**。安装后下一轮对话立即生效，直接在聊天框向反重力布置对应任务即可自动触发。
3. **🛠️ 含系统补丁脚本的增强插件（如全窗壁纸、桌面悬浮挂件）**
   - 出于安全隔离，市场不会在后台擅自修改反重力客户端程序文件。弹窗会提供 **「📂 打开独立安装器目录」** 按钮——先从右下角系统托盘彻底退出反重力，再双击独立目录里的 `.cmd` / `.bat` 脚本即可零冲突完成配置。

---

## 五、四级安全静态预审标注

| 标签 | 含义说明 |
| :--- | :--- |
| `🟢 纯技能/规则` | 纯 Markdown 提示词（`SKILL.md` / `rules/` / `agents/`），无后台常驻进程、无生命周期脚本。 |
| `🔵 MCP/侧栏` | 包含本地/远程 MCP 服务（`mcp_config.json`）或可视化 Sidecar 侧栏面板。 |
| `🟡 含脚本/Hook` | 包含生命周期钩子（`hooks.json`）或 `.sh` / `.ps1` / `.bat` 脚本文件，启用前可点「详情」审阅。 |
| `🔴 风险告警` | 静态扫描命中远程管道执行（如 `curl \| sh`）、动态混淆执行等高危特征，默认醒目预警。 |

---

## 五（附）、已安装旧版如何更新到最新版？

- **如果已安装 `v1.2.0` 及以上版本（面板内一键升级）**：
  - 当开源仓库发布新版本时，市场顶部状态栏会自动弹出 **「🚀 发现新版本 · 一键升级」** 按钮（也可以随时进入 **「🧩 已安装管理」**，找到 `GitHub 插件与技能市场` 点击 **「🚀 在线升级市场」**），一键热更新并立即生效，无需手动敲任何命令！
- **如果安装的是更早的 `v1.1.0` 初版**：
  - **方法 A（原克隆文件夹一键升级）**：在之前 `git clone` 下来的文件夹中打开终端执行 `git pull`，再双击运行 `一键安装到反重力.bat`（macOS / Linux 执行 `./install.sh`）即可覆盖升级到最新版（升级一次后后续均支持面板内直接点按钮升级）。
  - **方法 B（在旧版市场里自己升级自己）**：直接在旧版市场的 **「📦 仓库解析直装」** 或重新下载最新 ZIP 解压双击 `一键安装到反重力.bat`，你的个人 Token 设置与收藏夹数据均保存在独立数据目录，升级**不会丢失任何配置**！

---

## 六、常见问题 (FAQ)

- **Q：停用插件会修改或弄坏反重力的 `config.json` 吗？**
  - 不会。启停管理采用同级目录原子迁移（`plugins/` ↔ `plugins-disabled/`、`skills/` ↔ `skills-disabled/`），全程不写入 `config.json`。
- **Q：如何参与开发或运行自动化测试？**
  ```bash
  npm run build:ui        # 打包单文件前端至 ui/dist/marketplace.html
  npm run install:global  # 部署到 ~/.gemini/config/plugins/agy-github-marketplace
  npm test                # 运行端到端 MCP 协议与安装生命周期测试
  ```

---

## 七、版本更新记录 (Changelog)

- **`v1.3.0` — 新增每周七日飙升推荐 & 每日精选轮换**
  - **新增每周推荐（七日 Star 飙升榜）**：每周一通过 GitHub Actions 定时任务与本地无配额历史比对引擎，自动统计并更新这周 7 天内 GitHub Star 上涨最快的一批热门插件与 Skill 技能，支持按综合飙升热度、7 日净增星标、7 日涨幅排序及按插件/Skill 分类筛选。
  - **新增「✨ 每日推荐」独立页签与首页飙升横幅**：每日从本周七日飙升池中智能轮换 6 款主打扩展（周一至周日头牌不重样，支持一键「换一批」），并在「🔥 扩展广场」新增「🔥 本周 Star 飙升最快」排序与首页精选入口。
  - **新增对话推荐工具**：新增 `get_daily_recommendations` MCP 工具，可在聊天框直接询问今日推荐或本周热门飙升插件。
  - **界面精简优化**：移除卡片左侧易受网络影响闪烁的外部头像框与冗余副标题提示，刷新切换零闪烁、布局更清爽。

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。欢迎提交 Star ⭐、Issue 与 Pull Request！
