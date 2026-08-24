const fs = require("node:fs");
const path = require("node:path");

const appDir = __dirname;
const envFile = path.join(appDir, ".env");

if (!fs.existsSync(envFile)) {
  throw new Error("Missing .env. Run ./install.sh before starting PM2.");
}

if (typeof process.loadEnvFile !== "function") {
  throw new Error("Node.js 22.12.0 or newer is required.");
}

process.loadEnvFile(envFile);

const host = process.env.WEBCODEX_HOST || "127.0.0.1";
const port = process.env.WEBCODEX_PORT || "8214";

module.exports = {
  apps: [
    {
      name: "webcodex",
      cwd: appDir,
      script: path.join(appDir, "src/server/main.js"),
      interpreter: process.execPath,
      args: ["--host", host, "--port", port],
      exec_mode: "fork",
      instances: 1,
      autorestart: true,
      watch: false,
      restart_delay: 3000,
      max_restarts: 20,
      min_uptime: "10s",
      kill_timeout: 15000,
      listen_timeout: 30000,
      time: true,
      merge_logs: true,
      out_file: path.join(appDir, "logs/webcodex.log"),
      error_file: path.join(appDir, "logs/webcodex-error.log"),
      max_memory_restart: "2G",
      env: {
        ...process.env,
        NODE_ENV: "production",
      },
    },
  ],
};
