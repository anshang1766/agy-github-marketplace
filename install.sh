#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
echo "========================================================"
echo "  ⚡ 反重力 GitHub 插件与技能市场 - 一键安装向导"
echo "========================================================"

if ! command -v node >/dev/null 2>&1; then
  echo "[错误] 未检测到 Node.js，请先安装 Node.js 18+ (https://nodejs.org/)"
  exit 1
fi

if [ ! -f "node_modules/@modelcontextprotocol/sdk/package.json" ]; then
  echo "[1/2] 正在安装依赖..."
  npm install --ignore-scripts --no-audit --no-fund
  if [ -f "node_modules/esbuild/install.js" ]; then
    node node_modules/esbuild/install.js
  fi
fi

echo "[2/2] 正在部署到 Google Antigravity 全局插件目录..."
node scripts/install-self.mjs

echo ""
echo "✅ 安装完成！打开 Google Antigravity 在左上角「插件 → GitHub 插件市场」即可使用。"
