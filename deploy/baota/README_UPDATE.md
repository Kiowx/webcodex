# WebCodex 宝塔更新包

本更新包用于已经通过宝塔运行的 WebCodex。它不会覆盖以下内容：

- `.env`、登录密码和 `CODEX_WEB_VAULT_KEY`
- `data/` 中的账号、渠道、会话及运行数据
- `logs/`
- `initial-login.txt`

## 更新命令

把 ZIP 上传到 `/www/wwwroot` 并解压，然后执行：

```bash
cd /www/wwwroot/webcodex-update
chmod +x update.sh
./update.sh /www/wwwroot/webcodex
```

如果现有程序位于 `/root/webcodex`，建议把 ZIP 上传到 `/root` 后解压，再执行：

```bash
cd /root/webcodex-update
chmod +x update.sh
./update.sh /root/webcodex
```

脚本会先在临时目录完成 Linux 依赖安装与入口校验，再短暂停止 PM2、切换文件并执行 HTTP 健康检查。切换或启动失败时自动恢复旧版本。

更新器会先删除并重新创建单独的 `webcodex` PM2 记录，不再对已停止或陈旧的进程 ID 执行 `restart`。如果 PM2 自身状态已经损坏，脚本会在替换程序文件之前退出并给出修复命令。

更新完成后：

```bash
pm2 status webcodex
pm2 logs webcodex --lines 100
```

旧程序备份保存在：

```text
/www/wwwroot/webcodex/.update-backups/<UTC时间>/
```

确认新版本长期运行正常后，可手动删除不再需要的旧备份。不要删除 `.env` 或 `data/`。
