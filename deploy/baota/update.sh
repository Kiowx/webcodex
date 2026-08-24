#!/usr/bin/env bash
set -Eeuo pipefail
IFS=$'\n\t'
umask 077

readonly BUNDLE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly PAYLOAD_FILE="${BUNDLE_DIR}/payload.tar.gz"
readonly CHECKSUM_FILE="${BUNDLE_DIR}/payload.sha256"
readonly TARGET_INPUT="${1:-/www/wwwroot/webcodex}"

die() {
  printf '[webcodex-update] ERROR: %s\n' "$*" >&2
  exit 1
}

for command_name in node npm pm2 tar sha256sum realpath mktemp; do
  command -v "${command_name}" >/dev/null 2>&1 || die "缺少命令：${command_name}"
done

[[ -d "${TARGET_INPUT}" ]] || die "目标目录不存在：${TARGET_INPUT}"
readonly TARGET_DIR="$(realpath -e -- "${TARGET_INPUT}")"
[[ "${TARGET_DIR}" != "/" ]] || die "拒绝更新根目录。"
[[ "${TARGET_DIR}" != "${BUNDLE_DIR}" ]] || die "更新包目录不能同时作为程序目录。"
[[ -f "${TARGET_DIR}/.env" ]] || die "目标目录缺少 .env；请使用完整安装包初始化。"
[[ -f "${TARGET_DIR}/package.json" ]] || die "目标目录缺少 package.json。"
[[ -f "${PAYLOAD_FILE}" ]] || die "缺少 payload.tar.gz。"
[[ -f "${CHECKSUM_FILE}" ]] || die "缺少 payload.sha256。"

node -e '
const manifest = require(process.argv[1]);
const supportedNames = new Set(["webcodex", "codex-web"]);
if (!supportedNames.has(manifest.name)) process.exit(1);
' "${TARGET_DIR}/package.json" || die "目标目录不是有效的 WebCodex 安装。"

printf '[webcodex-update] 校验更新载荷...\n'
(
  cd "${BUNDLE_DIR}"
  sha256sum --check --strict "$(basename "${CHECKSUM_FILE}")"
)

readonly STAGE_DIR="$(mktemp -d "${TARGET_DIR}/.webcodex-update-stage.XXXXXX")"
readonly NEW_DIR="${STAGE_DIR}/new"
readonly BACKUP_ROOT="${TARGET_DIR}/.update-backups"
readonly BACKUP_DIR="${BACKUP_ROOT}/$(date -u '+%Y%m%dT%H%M%SZ')"
mkdir -p "${NEW_DIR}"

readonly -a MANAGED_ITEMS=(
  "package.json"
  "package-lock.json"
  "ecosystem.config.cjs"
  ".env.example"
  "install.sh"
  "README.md"
  "README_BAOTA.md"
  "LICENSE"
  "THIRD_PARTY_NOTICES.md"
  "src"
  "scratch"
  "node_modules"
)

activated=0
completed=0
declare -a moved_old_items=()
declare -a moved_new_items=()

pm2_remove_webcodex() {
  if ! pm2 describe webcodex >/dev/null 2>&1; then
    return 0
  fi
  if pm2 delete webcodex; then
    return 0
  fi
  if ! pm2 describe webcodex >/dev/null 2>&1; then
    printf '[webcodex-update] PM2 删除操作已生效，但 CLI 返回了异常；继续更新。\n' >&2
    return 0
  fi
  return 1
}

pm2_start_webcodex() {
  (
    cd "${TARGET_DIR}"
    if ! pm2 start ecosystem.config.cjs --only webcodex; then
      pm2 describe webcodex >/dev/null 2>&1 || return 1
      printf '[webcodex-update] PM2 启动操作已生效，但 CLI 返回了异常；继续执行健康检查。\n' >&2
    fi
    pm2 save
  )
}

safe_remove_stage() {
  case "${STAGE_DIR}" in
    "${TARGET_DIR}"/.webcodex-update-stage.*)
      rm -rf -- "${STAGE_DIR}"
      ;;
    *)
      printf '[webcodex-update] 拒绝清理异常临时目录：%s\n' "${STAGE_DIR}" >&2
      ;;
  esac
}

rollback_update() {
  printf '[webcodex-update] 更新失败，正在自动回滚：%s\n' "${BACKUP_DIR}" >&2
  pm2_remove_webcodex >/dev/null 2>&1 || true

  failed_dir="${BACKUP_DIR}/failed-new"
  mkdir -p "${failed_dir}"
  for item in "${moved_new_items[@]}"; do
    if [[ -e "${TARGET_DIR}/${item}" || -L "${TARGET_DIR}/${item}" ]]; then
      mv -- "${TARGET_DIR}/${item}" "${failed_dir}/${item}"
    fi
  done
  for item in "${moved_old_items[@]}"; do
    if [[ -e "${BACKUP_DIR}/${item}" || -L "${BACKUP_DIR}/${item}" ]]; then
      mv -- "${BACKUP_DIR}/${item}" "${TARGET_DIR}/${item}"
    fi
  done

  if [[ -f "${TARGET_DIR}/ecosystem.config.cjs" ]]; then
    pm2_start_webcodex || true
  fi
}

on_exit() {
  status=$?
  trap - EXIT INT TERM
  set +e
  if [[ ${status} -ne 0 && ${activated} -eq 1 && ${completed} -eq 0 ]]; then
    rollback_update
  fi
  safe_remove_stage
  exit "${status}"
}

trap on_exit EXIT
trap 'exit 130' INT TERM

printf '[webcodex-update] 解压并预检新版本...\n'
tar -xzf "${PAYLOAD_FILE}" -C "${NEW_DIR}" --no-same-owner --no-same-permissions

for required_file in package.json package-lock.json ecosystem.config.cjs src/server/main.js scratch/asar/webview/index.html; do
  [[ -f "${NEW_DIR}/${required_file}" ]] || die "更新载荷缺少 ${required_file}。"
done
[[ ! -e "${NEW_DIR}/.env" ]] || die "更新载荷不应包含 .env。"
[[ ! -e "${NEW_DIR}/data" ]] || die "更新载荷不应包含 data。"
[[ ! -e "${NEW_DIR}/logs" ]] || die "更新载荷不应包含 logs。"

node -e '
const manifest = require(process.argv[1]);
if (manifest.name !== "webcodex" || manifest.scripts?.prepare) process.exit(1);
' "${NEW_DIR}/package.json" || die "更新载荷 package.json 无效。"

printf '[webcodex-update] 在临时目录安装 Linux 生产依赖...\n'
(
  cd "${NEW_DIR}"
  npm ci --omit=dev --no-audit --no-fund
  node --check src/server/main.js
  node --check ecosystem.config.cjs
  node -e 'require("better-sqlite3"); console.log("[webcodex-update] Linux 原生依赖正常")'
)

printf '[webcodex-update] 停止旧进程并切换版本...\n'
if ! pm2_remove_webcodex; then
  die "PM2 的 webcodex 记录无效，程序文件尚未替换。请先执行 pm2 delete webcodex；若仍失败，执行 pm2 update 后重试。"
fi
mkdir -p "${BACKUP_DIR}"
activated=1

for item in "${MANAGED_ITEMS[@]}"; do
  if [[ -e "${TARGET_DIR}/${item}" || -L "${TARGET_DIR}/${item}" ]]; then
    mv -- "${TARGET_DIR}/${item}" "${BACKUP_DIR}/${item}"
    moved_old_items+=("${item}")
  fi
done
for item in "${MANAGED_ITEMS[@]}"; do
  if [[ -e "${NEW_DIR}/${item}" || -L "${NEW_DIR}/${item}" ]]; then
    mv -- "${NEW_DIR}/${item}" "${TARGET_DIR}/${item}"
    moved_new_items+=("${item}")
  fi
done

chmod 600 "${TARGET_DIR}/.env"
[[ ! -d "${TARGET_DIR}/data" ]] || chmod 700 "${TARGET_DIR}/data"
[[ ! -d "${TARGET_DIR}/logs" ]] || chmod 700 "${TARGET_DIR}/logs"

pm2_start_webcodex

if command -v curl >/dev/null 2>&1; then
  port="$(node --env-file="${TARGET_DIR}/.env" -e 'process.stdout.write(process.env.WEBCODEX_PORT || "8214")')"
  healthy=0
  for _ in {1..30}; do
    if curl --fail --silent --show-error --max-time 2 "http://127.0.0.1:${port}/__auth/status" >/dev/null; then
      healthy=1
      break
    fi
    sleep 1
  done
  [[ ${healthy} -eq 1 ]] || die "新进程未在 30 秒内通过 HTTP 健康检查。"
else
  pm2 describe webcodex >/dev/null 2>&1 || die "PM2 中未找到 webcodex 进程。"
fi

completed=1
printf '\n[webcodex-update] 更新完成。\n'
printf '[webcodex-update] 账号、渠道、密码和 Vault 密钥均已保留。\n'
printf '[webcodex-update] 旧版本备份：%s\n' "${BACKUP_DIR}"
printf '[webcodex-update] 日志命令：pm2 logs webcodex --lines 100\n'
