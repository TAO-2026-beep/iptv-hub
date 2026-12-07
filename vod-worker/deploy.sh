#!/usr/bin/env bash
# ============================================================
#  一键部署：云端自持点播聚合层 → Cloudflare Workers
#
#  用法（傻瓜三步）：
#   1. 复制 .env.example 为 .env，填入两个值
#        CLOUDFLARE_API_TOKEN = Cloudflare 控制台 → My Profile → API Tokens
#        CLOUDFLARE_ACCOUNT_ID = Cloudflare 控制台 → Workers & Pages 右侧可见
#   2. 右键本文件 → Git Bash 运行；或双击 deploy.bat
#   3. 看到 "Published" 就是成功，地址形如
#        https://vod-cloud.<你的子域>.workers.dev
#
#  不想用 API Token？改用 deploy-login.sh，走浏览器授权，无需任何密钥。
# ============================================================
set -euo pipefail
cd "$(dirname "$0")"

echo "──────────────────────────────────────────"
echo " 云端自持点播聚合层 · 部署"
echo "──────────────────────────────────────────"

# ── 读取凭证 ──
if [ -f .env ]; then
  set -a; . ./.env; set +a
  echo "✓ 已读取 .env"
else
  echo "✗ 未找到 .env"
  echo "  请先复制 .env.example 为 .env 并填入 CLOUDFLARE_API_TOKEN 与 CLOUDFLARE_ACCOUNT_ID"
  exit 1
fi

if [ -z "${CLOUDFLARE_API_TOKEN:-}" ] || [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
  echo "✗ 凭证不完整（需要 CLOUDFLARE_API_TOKEN 与 CLOUDFLARE_ACCOUNT_ID）"
  echo "  或者运行 deploy-login.sh 改用浏览器授权登录"
  exit 1
fi
export CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID

# ── 检查源清单 ──
if [ ! -f sources.json ]; then
  echo "✗ 缺少 sources.json（启用清单）。可先跑：python check_sources.py --probe 战狼2"
  exit 1
fi
if [ ! -f drpy_enabled.json ]; then
  echo "! 缺少 drpy_enabled.json，将以空清单部署（仅 CMS 层可用）"
  echo '[]' > drpy_enabled.json
fi

# ── 打包变量（用 node 读，避免手工转义出错）──
SRC_JSON=$(node -e 'const fs=require("fs");process.stdout.write(JSON.stringify(JSON.parse(fs.readFileSync("sources.json","utf8"))))')
DRP_JSON=$(node -e 'const fs=require("fs");process.stdout.write(fs.readFileSync("drpy_enabled.json","utf8").replace(/\n/g,""))')

echo "  启用源      : $(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).length))' "$SRC_JSON") 个"
echo "  drpy 适配器 : $(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).length))' "$DRP_JSON") 个"
echo ""

# ── 依赖安装（CI 与本机保持一致）──
if [ ! -d node_modules ]; then
  echo "→ 安装依赖"
  npm ci --no-audit --no-fund || npm install --no-audit --no-fund
fi

# ── 部署 ──
echo "→ 开始部署"
npx --yes wrangler@3 deploy \
  --name vod-cloud \
  --var "SOURCES_JSON:$SRC_JSON" \
  --var "DRPY_ENABLED:$DRP_JSON"

echo ""
echo "──────────────────────────────────────────"
echo " ✓ 部署完成"
echo "──────────────────────────────────────────"
echo "接口地址（填进客户端，type: 1）："
echo "  https://vod-cloud.<你的子域>.workers.dev/api.php/provide/vod/"
echo ""
echo "自检："
echo "  curl https://vod-cloud.<你的子域>.workers.dev/health"
echo "  curl 'https://vod-cloud.<你的子域>.workers.dev/api.php/provide/vod/?wd=杀破狼'"
