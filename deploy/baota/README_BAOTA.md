# WebCodex 宝塔部署

## 1. 上传与解压

把部署包上传到 `/www/wwwroot` 后解压，目录示例：

```bash
cd /www/wwwroot/webcodex
chmod +x install.sh
./install.sh
```

安装脚本会：

- 校验 Node.js 版本（要求 22.12.0 或更高）。
- 仅安装 Linux 生产依赖，不使用包内任何 Windows `node_modules`。
- 自动生成 `.env`、Web 登录密码和独立 Vault 密钥。
- 把首次登录密码显示在终端，并保存到 `initial-login.txt`。
- 检查 Linux `better-sqlite3` 原生模块。

如未找到 `codex`，先安装与当前 WebCodex 兼容的 Codex CLI，并在 `.env` 中设置：

```dotenv
CODEX_CLI_PATH=/absolute/path/to/codex
```

确认 CLI：

```bash
codex --version
codex login status
```

## 2. PM2 启动

```bash
cd /www/wwwroot/webcodex
pm2 start ecosystem.config.cjs
pm2 save
pm2 status webcodex
pm2 logs webcodex --lines 100
```

必须保持 `instances: 1`，同一个数据目录不能由多个进程同时使用。

重启与停止：

```bash
pm2 restart webcodex --update-env
pm2 stop webcodex
```

## 3. 宝塔反向代理

在宝塔网站配置中，把站点反向代理到：

```text
http://127.0.0.1:8214
```

启用 WebSocket，保留原始 `Host`，并给网站配置有效 HTTPS 证书。默认 `.env` 已设置：

```dotenv
CODEX_WEB_SECURE_COOKIE=1
CODEX_WEB_TRUST_PROXY=127.0.0.1
```

如果尚未配置 HTTPS、只做临时 HTTP 测试，把 `CODEX_WEB_SECURE_COOKIE` 改为 `0` 后执行：

```bash
pm2 restart webcodex --update-env
```

## 4. 密码与备份

查看首次生成的密码：

```bash
cat /www/wwwroot/webcodex/initial-login.txt
```

长期备份以下内容：

- `.env`
- `data/`

不要只修改或丢失 `CODEX_WEB_VAULT_KEY`，否则已保存账号和渠道无法解密。记录密码后可删除 `initial-login.txt`，实际配置仍保存在权限为 `600` 的 `.env` 中。
