@echo off
chcp 65001 >nul
setlocal
echo ========================================================
echo   ⚡ 反重力 GitHub 插件与技能市场 - 一键安装向导
echo ========================================================
echo.

where node >nul 2>nul
if %errorlevel% neq 0 (
  echo [错误] 未检测到 Node.js！请先安装 Node.js 18 或更高版本：https://nodejs.org/
  pause
  exit /b 1
)

cd /d "%~dp0"
if exist ".git" (
  where git >nul 2>nul
  if %errorlevel% equ 0 (
    echo [更新] 检测到 Git 仓库，正在自动拉取最新开源版本...
    git pull --ff-only
  )
)
if not exist "node_modules\@modelcontextprotocol\sdk\package.json" (
  echo [1/2] 正在安装本地构建依赖...
  call npm install --ignore-scripts --no-audit --no-fund
  if exist "node_modules\esbuild\install.js" (
    node "node_modules\esbuild\install.js"
  )
)

echo [2/2] 正在部署到 Google Antigravity 全局插件目录...
node scripts\install-self.mjs
if %errorlevel% neq 0 (
  echo.
  echo [失败] 安装过程中出现异常，请检查上方输出信息。
  pause
  exit /b 1
)

echo.
echo ========================================================
echo   ✅ 安装完成！
echo   请打开 Google Antigravity，在左上角「插件」下方点击
echo   「GitHub 插件市场」即可开始搜索与一键安装扩展！
echo ========================================================
pause
