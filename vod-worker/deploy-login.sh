#!/usr/bin/env bash
# ============================================================
#  部署（浏览器授权版）—— 不需要 API Token
#
#  用法：右键本文件 → Git Bash 运行
#  会弹出浏览器让你登录 Cloudflare 并授权，之后自动完成部署。
#  授权凭据保存在本机 ~/.wrangler，无需任何密钥文件。
#
#  适合：只想先把服务跑起来看看效果
#  之后要每日自动部署，仍建议改用 deploy.sh + GitHub Secrets
# ============================================================
set -euo pipefail
cd "$(dirname "$0")"

echo "──────────────────────────────────────────"
echo " 部署（浏览器授权）"
echo "──────────────────────────────────────────"

if [ ! -f sources.json ]; then
  echo "✗ 缺少 sources.json"
  exit 1
fi
[ -f drpy_enabled.json ] || echo '[]' > drpy_enabled.json

echo "→ 检查登录状态"
if ! npx --yes wrangler@3 whoami 2>/dev/null | grep -q "Account ID"; then
  echo "→ 未登录，打开浏览器授权（请在弹出的页面点击「Allow」）"
  npx --yes wrangler@3 login
fi

SRC_JSON=$(node -e 'const fs=require("fs");process.stdout.write(JSON.stringify(JSON.parse(fs.readFileSync("sources.json","utf8"))))')
DRP_JSON=$(node -e 'const fs=require("fs");process.stdout.write(fs.readFileSync("drpy_enabled.json","utf8").replace(/\n/g,""))')

echo "→ 开始部署"
npx --yes wrangler@3 deploy \
  --name vod-cloud \
  --var "SOURCES_JSON:$SRC_JSON" \
  --var "DRPY_ENABLED:$DRP_JSON"

echo ""
echo "✓ 部署完成，地址形如 https://vod-cloud.<你的子域>.workers.dev"
