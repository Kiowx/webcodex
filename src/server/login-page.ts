import { randomBytes } from "node:crypto";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

export function renderLoginPage({
  errorMessage,
}: {
  errorMessage?: string;
} = {}): { contentSecurityPolicy: string; html: string } {
  const nonce = randomBytes(18).toString("base64url");
  const initialError = errorMessage ? escapeHtml(errorMessage) : "";
  const html = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content" />
    <meta name="color-scheme" content="dark light" />
    <meta name="theme-color" content="#090b10" />
    <meta name="apple-mobile-web-app-capable" content="yes" />
    <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
    <title>WebCodex 登录</title>
    <style nonce="${nonce}">
      :root { color-scheme: dark; font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #090b10; color: #f6f7fb; }
      * { box-sizing: border-box; }
      html, body { min-height: 100%; }
      body { min-height: 100vh; min-height: 100dvh; margin: 0; display: grid; place-items: center; padding: max(24px, env(safe-area-inset-top)) max(24px, env(safe-area-inset-right)) max(24px, env(safe-area-inset-bottom)) max(24px, env(safe-area-inset-left)); background: radial-gradient(circle at 20% 20%, rgba(71, 112, 255, .2), transparent 35%), radial-gradient(circle at 85% 80%, rgba(22, 190, 150, .14), transparent 35%), #090b10; }
      main { width: min(100%, 420px); padding: 34px; border: 1px solid rgba(255,255,255,.1); border-radius: 24px; background: rgba(17,20,28,.88); box-shadow: 0 24px 80px rgba(0,0,0,.45); backdrop-filter: blur(18px); }
      .mark { width: 48px; height: 48px; display: grid; place-items: center; border-radius: 15px; background: linear-gradient(135deg, #f8f8fb, #9ea9c7); color: #11141b; font-size: 23px; font-weight: 800; }
      h1 { margin: 24px 0 8px; font-size: 28px; letter-spacing: -.03em; }
      p { margin: 0 0 26px; color: #aeb5c7; line-height: 1.6; }
      label { display: block; margin-bottom: 9px; color: #d8dcea; font-size: 14px; }
      input { width: 100%; min-height: 48px; border: 1px solid rgba(255,255,255,.13); border-radius: 13px; padding: 13px 14px; background: rgba(5,7,11,.72); color: inherit; font: inherit; font-size: 16px; outline: none; transition: border-color .15s, box-shadow .15s; }
      input:focus { border-color: #7e97ff; box-shadow: 0 0 0 4px rgba(92,122,255,.16); }
      button { width: 100%; min-height: 48px; margin-top: 14px; border: 0; border-radius: 13px; padding: 13px 16px; background: #f4f6ff; color: #10131b; font: inherit; font-size: 16px; font-weight: 700; cursor: pointer; touch-action: manipulation; }
      button:disabled { cursor: wait; opacity: .65; }
      #error { min-height: 22px; margin: 12px 0 0; color: #ff9a9a; font-size: 13px; }
      .hint { margin-top: 20px; font-size: 12px; color: #747d92; }
      @media (max-width: 520px) {
        body { place-items: stretch; padding: max(12px, env(safe-area-inset-top)) max(12px, env(safe-area-inset-right)) max(12px, env(safe-area-inset-bottom)) max(12px, env(safe-area-inset-left)); }
        main { align-self: center; width: 100%; padding: 24px 20px; border-radius: 19px; }
        h1 { margin-top: 20px; font-size: 25px; }
        p { margin-bottom: 22px; }
      }
      @media (orientation: landscape) and (max-height: 520px) {
        body { place-items: start center; overflow-y: auto; }
        main { margin-block: 8px; padding: 18px 20px; }
        .mark { width: 40px; height: 40px; border-radius: 12px; font-size: 20px; }
        h1 { margin: 12px 0 4px; font-size: 22px; }
        p { margin-bottom: 12px; line-height: 1.4; }
        .hint { margin-top: 12px; }
      }
    </style>
  </head>
  <body>
    <main>
      <div class="mark">C</div>
      <h1>登录 WebCodex</h1>
      <p>输入服务器设置的访问密码后继续。</p>
      <form id="login-form">
        <label for="password">访问密码</label>
        <input id="password" name="password" type="password" autocomplete="current-password" autofocus required />
        <button id="submit" type="submit">登录</button>
        <div id="error" role="alert">${initialError}</div>
      </form>
      <div class="hint">此密码保护对话、文件接口与后端连接。</div>
    </main>
    <script nonce="${nonce}">
      const form = document.getElementById("login-form");
      const button = document.getElementById("submit");
      const error = document.getElementById("error");
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        button.disabled = true;
        error.textContent = "";
        try {
          const response = await fetch("/__auth/login", {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ password: document.getElementById("password").value }),
          });
          const result = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(result.error || "登录失败");

          const statusResponse = await fetch("/__auth/status", {
            cache: "no-store",
            credentials: "same-origin",
          });
          const status = await statusResponse.json().catch(() => ({}));
          if (!statusResponse.ok || status.authenticated !== true) {
            throw new Error(
              location.protocol === "https:"
                ? "登录请求成功，但浏览器未保存会话 Cookie。请清除该站点的 Cookie 后重试，并检查反向代理是否保留 Host。"
                : "登录请求成功，但浏览器未保存会话 Cookie。通过 HTTP 访问时不要设置 CODEX_WEB_SECURE_COOKIE=1；生产环境请使用 HTTPS。",
            );
          }
          location.replace(location.href);
        } catch (caught) {
          error.textContent = caught instanceof Error ? caught.message : "登录失败";
          button.disabled = false;
        }
      });
    </script>
  </body>
</html>`;

  return {
    contentSecurityPolicy: `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
    html,
  };
}
