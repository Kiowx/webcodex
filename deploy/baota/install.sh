#!/usr/bin/env bash
set -Eeuo pipefail
IFS=$'\n\t'
umask 077

readonly APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly ENV_FILE="${APP_DIR}/.env"
readonly PASSWORD_FILE="${APP_DIR}/initial-login.txt"

cd "${APP_DIR}"

die() {
  printf '[webcodex] ERROR: %s\n' "$*" >&2
  exit 1
}

command -v node >/dev/null 2>&1 || die "Node.js 未安装；请先在宝塔安装 Node.js 22.12 或更高版本。"
command -v npm >/dev/null 2>&1 || die "npm 未安装。"

node -e '
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 12)) process.exit(1);
' || die "当前 Node.js 为 $(node --version)，需要 22.12.0 或更高版本。"

mkdir -p "${APP_DIR}/data" "${APP_DIR}/logs"
chmod 700 "${APP_DIR}/data" "${APP_DIR}/logs"

if [[ ! -f "${ENV_FILE}" ]]; then
  login_password="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(18).toString("base64url"))')"
  vault_key="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))')"
  codex_path="$(command -v codex 2>/dev/null || true)"
  base_codex_home="${CODEX_HOME:-${HOME}/.codex}"

  {
    printf 'WEBCODEX_HOST=127.0.0.1\n'
    printf 'WEBCODEX_PORT=8214\n'
    printf 'CODEX_WEB_PASSWORD=%s\n' "${login_password}"
    printf 'CODEX_WEB_VAULT_KEY=%s\n' "${vault_key}"
    printf 'CODEX_WEB_DATA_DIR=%s/data\n' "${APP_DIR}"
    printf 'CODEX_WEB_ALLOWED_ROOTS=/www/wwwroot\n'
    printf 'CODEX_WEB_BASE_CODEX_HOME=%s\n' "${base_codex_home}"
    if [[ -n "${codex_path}" ]]; then
      printf 'CODEX_CLI_PATH=%s\n' "${codex_path}"
    fi
    printf 'CODEX_WEB_LOCALE=zh-CN\n'
    printf 'CODEX_WEB_SECURE_COOKIE=1\n'
    printf 'CODEX_WEB_TRUST_PROXY=127.0.0.1\n'
  } >"${ENV_FILE}"
  chmod 600 "${ENV_FILE}"

  printf 'WebCodex 登录密码：%s\n' "${login_password}" >"${PASSWORD_FILE}"
  printf '生成时间（UTC）：%s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" >>"${PASSWORD_FILE}"
  chmod 600 "${PASSWORD_FILE}"

  printf '\n[webcodex] 登录密码：%s\n' "${login_password}"
  printf '[webcodex] 密码已保存到：%s\n' "${PASSWORD_FILE}"
else
  printf '[webcodex] 已存在 .env，保留原密码和 Vault 密钥。\n'
fi

printf '[webcodex] 安装 Linux 运行依赖...\n'
npm ci --omit=dev --no-audit --no-fund

node --check "${APP_DIR}/src/server/main.js"
node -e 'require("better-sqlite3"); console.log("[webcodex] better-sqlite3 Linux 原生模块正常")'

if command -v codex >/dev/null 2>&1; then
  printf '[webcodex] Codex CLI：%s\n' "$(command -v codex)"
  codex --version || true
else
  printf '[webcodex] 警告：未找到 codex。请先安装 Codex CLI，再将绝对路径写入 .env 的 CODEX_CLI_PATH。\n' >&2
fi

if command -v pm2 >/dev/null 2>&1; then
  printf '\n[webcodex] 安装完成，执行以下命令启动：\n'
  printf '  cd %q\n' "${APP_DIR}"
  printf '  pm2 start ecosystem.config.cjs\n'
  printf '  pm2 save\n'
else
  printf '\n[webcodex] 未找到 PM2。可先执行 npm install -g pm2，或使用宝塔 Node 项目管理器提供的 PM2。\n'
fi
