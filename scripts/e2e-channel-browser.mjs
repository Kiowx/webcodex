import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const browserDebugUrl = process.env.E2E_BROWSER_DEBUG_URL ||
  "http://127.0.0.1:19222";
const webCodexUrl = process.env.WEBCODEX_E2E_BASE_URL ||
  "http://127.0.0.1:18214";
const password = process.env.WEBCODEX_E2E_PASSWORD ||
  "LocalE2E-Password-824";
const upstreamBaseUrl = process.env.WEBCODEX_E2E_UPSTREAM_URL ||
  "http://127.0.0.1:18315/v1";
const workspace = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const screenshotDirectory = path.join(
  workspace,
  ".e2e-channel",
  "screenshots",
);

async function main() {
if (process.env.E2E_CLOSE_BROWSER === "1") {
  const response = await fetch(`${browserDebugUrl}/json/version`);
  if (!response.ok) {
    console.error("[browser-e2e] debug browser is not running");
    return;
  }
  const version = await response.json();
  const browser = await CdpClient.connect(version.webSocketDebuggerUrl);
  await browser.send("Browser.close");
  browser.close();
  console.error("[browser-e2e] debug browser closed");
  return;
}
await fs.mkdir(screenshotDirectory, { recursive: true });

const targetResponse = await fetch(
  `${browserDebugUrl}/json/new?${encodeURIComponent(webCodexUrl)}`,
  { method: "PUT" },
);
if (!targetResponse.ok) {
  throw new Error(`Unable to create browser target: HTTP ${targetResponse.status}`);
}
const target = await targetResponse.json();
const cdp = await CdpClient.connect(target.webSocketDebuggerUrl);

const browserEvents = [];
const ipcFrames = [];
for (const method of [
  "Runtime.consoleAPICalled",
  "Runtime.exceptionThrown",
  "Network.loadingFailed",
]) {
  cdp.on(method, (params) => {
    if (browserEvents.length < 200) {
      browserEvents.push({ method, params });
    }
  });
}
for (const method of [
  "Network.webSocketFrameSent",
  "Network.webSocketFrameReceived",
]) {
  cdp.on(method, (params) => {
    const payload = params.response?.payloadData;
    if (
      typeof payload === "string" &&
      (payload.includes("ipc-renderer-post-message") ||
        payload.includes("message-port-message") ||
        payload.includes("message-port-close"))
    ) {
      ipcFrames.push({ method, payload: payload.slice(0, 12_000) });
    }
  });
}

try {
  await Promise.all([
    cdp.send("Page.enable"),
    cdp.send("Runtime.enable"),
    cdp.send("Network.enable"),
  ]);
  await cdp.send("Network.clearBrowserCache");
  console.error("[browser-e2e] navigating to login page");
  await cdp.send("Page.navigate", { url: webCodexUrl });
  await delay(800);

  const login = await cdp.evaluate(`(async () => {
    const response = await fetch('/__auth/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: ${JSON.stringify(password)} }),
    });
    return { status: response.status, body: await response.text() };
  })()`);
  if (login.status !== 200) {
    throw new Error(`Browser login failed: ${JSON.stringify(login)}`);
  }

  console.error("[browser-e2e] login accepted; loading desktop UI");
  await cdp.send("Page.navigate", { url: webCodexUrl });
  await waitForMainApp(cdp);
  console.error("[browser-e2e] capturing state before switch");
  await saveScreenshot(cdp, path.join(screenshotDirectory, "before-switch.png"));
  const before = await pageSnapshot(cdp);
  assertMainApp(before, "before channel switch");
  const beforeAuth = {
    account: await appServerRequest(cdp, "account/read", { refreshToken: false }),
    legacy: await appServerRequest(cdp, "getAuthStatus", {}),
  };
  if (process.env.E2E_PROBE_ONLY === "1") {
    console.log(JSON.stringify({
      before: {
        bodyText: before.bodyText,
        pathname: before.pathname,
        rootChildCount: before.rootChildCount,
        rootRenderRequested: before.rootRenderRequested,
        splashFiberPath: before.splashFiberPath,
      },
      beforeAuth,
      browserEvents: summarizeEvents(browserEvents).filter((event) =>
        !JSON.stringify(event).includes("[Statsig]")),
      ipcHandshake: ipcFrames.slice(0, 8),
      screenshots: screenshotDirectory,
    }, null, 2));
    return;
  }
  console.error("[browser-e2e] activating second channel");
  const switchResult = await cdp.evaluate(`(async () => {
    const stateResponse = await fetch('/__backend/control/state', {
      credentials: 'same-origin', cache: 'no-store'
    });
    const state = await stateResponse.json();
    const headers = {
      'content-type': 'application/json',
      'x-webcodex-csrf': state.csrfToken,
    };
    const firstName = 'Local E2E Browser Channel A';
    const secondName = 'Local E2E Browser Channel B';
    const activeChannel = state.active?.mode === 'channel'
      ? state.channels.find((item) => item.id === state.active.profileId)
      : null;
    const channelName = activeChannel?.name === firstName ? secondName : firstName;
    let channel = state.channels.find((item) => item.name === channelName);
    if (!channel) {
      const createResponse = await fetch('/__backend/control/channels', {
        method: 'POST', credentials: 'same-origin', headers,
        body: JSON.stringify({
          apiFormat: 'chat_completions',
          apiKey: 'local-e2e-key',
          baseUrl: ${JSON.stringify(upstreamBaseUrl)},
          enabled: true,
          failoverPriority: null,
          headers: {},
          model: 'local-e2e-model',
          models: [{ id: 'local-e2e-model' }],
          name: channelName,
          notes: 'Temporary browser channel switching test',
          queryParams: {},
          requestMaxRetries: 0,
          streamIdleTimeoutMs: 30000,
        }),
      });
      const created = await createResponse.json();
      if (!createResponse.ok) {
        return { stage: 'create', status: createResponse.status, created };
      }
      channel = created.channel;
    }
    const activateResponse = await fetch(
      '/__backend/control/channels/' + encodeURIComponent(channel.id) + '/activate',
      { method: 'POST', credentials: 'same-origin', headers, body: '{}' },
    );
    return {
      previousChannelId: state.active?.mode === 'channel'
        ? state.active.profileId
        : null,
      channelId: channel.id,
      status: activateResponse.status,
      result: await activateResponse.json(),
    };
  })()`);

  if (switchResult.status !== 200) {
    throw new Error(`Channel activation failed: ${JSON.stringify(switchResult)}`);
  }
  if (switchResult.previousChannelId === switchResult.channelId) {
    throw new Error("Channel regression test did not select a different channel");
  }
  await waitForMainApp(cdp);
  console.error("[browser-e2e] capturing state after switch");
  await saveScreenshot(cdp, path.join(screenshotDirectory, "after-switch.png"));
  const after = await pageSnapshot(cdp);
  assertMainApp(after, "after channel switch");
  const afterAuth = {
    account: await appServerRequest(cdp, "account/read", { refreshToken: false }),
    legacy: await appServerRequest(cdp, "getAuthStatus", {}),
  };

  console.log(JSON.stringify({
    after,
    afterAuth,
    before,
    beforeAuth,
    browserEvents: summarizeEvents(browserEvents),
    ipcFrames,
    screenshots: screenshotDirectory,
    switchResult,
  }, null, 2));
} finally {
  await cdp.send("Page.close").catch(() => undefined);
  cdp.close();
}

function assertMainApp(snapshot, stage) {
  const onboarding = snapshot.splashFiberPath.some(
    (item) => item.debugName === "OnboardingLoadingPage",
  );
  if (
    snapshot.pathname !== "/" ||
    onboarding ||
    snapshot.rootChildCount < 1 ||
    !snapshot.rootRenderRequested ||
    snapshot.startupLoaderVisible ||
    snapshot.interactiveCount < 1 ||
    !snapshot.bodyText.trim()
  ) {
    throw new Error(
      `Desktop UI did not reach the main app ${stage}: ${JSON.stringify({
        bodyText: snapshot.bodyText,
        interactiveCount: snapshot.interactiveCount,
        pathname: snapshot.pathname,
        onboarding,
        rootChildCount: snapshot.rootChildCount,
        rootRenderRequested: snapshot.rootRenderRequested,
        startupLoaderVisible: snapshot.startupLoaderVisible,
      })}`,
    );
  }
}

async function waitForMainApp(client, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let latest;
  while (Date.now() < deadline) {
    latest = await pageSnapshot(client);
    const onboarding = latest.splashFiberPath.some(
      (item) => item.debugName === "OnboardingLoadingPage",
    );
    if (
      latest.pathname === "/" &&
      latest.rootChildCount > 0 &&
      latest.rootRenderRequested &&
      !latest.startupLoaderVisible &&
      latest.interactiveCount > 0 &&
      latest.bodyText.trim() &&
      !onboarding
    ) {
      return latest;
    }
    await delay(500);
  }
  throw new Error(
    `Timed out waiting for the desktop main app: ${JSON.stringify(latest)}`,
  );
}
}

async function pageSnapshot(client) {
  return await client.evaluate(`(() => ({
    bodyText: document.body?.innerText?.slice(0, 4000) || '',
    htmlClass: document.documentElement.className,
    pathname: location.pathname,
    readyState: document.readyState,
    interactiveCount: document.querySelectorAll(
      'button, input, textarea, select, a[href], [role="button"]'
    ).length,
    rootChildCount: document.querySelector('#root')?.childElementCount ?? null,
    rootHtml: document.querySelector('#root')?.innerHTML?.slice(0, 4000) ?? null,
    rootRenderRequested: Boolean(window.__codexRoot),
    startupLoaderVisible: Boolean(document.querySelector('.startup-loader')),
    splashFiberPath: (() => {
      const node = document.querySelector(
        '.pointer-events-none.absolute.z-30 svg, .openai-blossom-shimmer svg'
      );
      const fiberKey = node && Object.keys(node).find((key) => key.startsWith('__reactFiber$'));
      const result = [];
      let fiber = fiberKey ? node[fiberKey] : null;
      while (fiber && result.length < 80) {
        const type = fiber.elementType ?? fiber.type;
        const name = typeof type === 'string'
          ? type
          : type?.displayName || type?.name || null;
        const props = fiber.memoizedProps;
        result.push({
          debugName: props && typeof props === 'object' ? props.debugName ?? null : null,
          name,
          tag: fiber.tag,
        });
        fiber = fiber.return;
      }
      return result;
    })(),
    title: document.title,
    visibleDialogs: Array.from(document.querySelectorAll('[role="dialog"]'))
      .filter((node) => {
        const style = getComputedStyle(node);
        return style.display !== 'none' && style.visibility !== 'hidden';
      })
      .map((node) => node.textContent?.slice(0, 500) || ''),
  }))()`);
}

async function appServerRequest(client, method, params) {
  return await client.evaluate(`(() => new Promise((resolve, reject) => {
    const requestId = 'webcodex_e2e_' + Date.now() + '_' + Math.random();
    const timeout = setTimeout(() => {
      window.removeEventListener('message', onMessage);
      reject(new Error('App-server request timed out: ' + ${JSON.stringify(method)}));
    }, 10000);
    function onMessage(event) {
      const data = event.data;
      if (data?.type !== 'mcp-response' || data?.message?.id !== requestId) return;
      clearTimeout(timeout);
      window.removeEventListener('message', onMessage);
      resolve(data.message);
    }
    window.addEventListener('message', onMessage);
    window.electronBridge.sendMessageFromView({
      type: 'mcp-request',
      hostId: 'local',
      request: {
        id: requestId,
        method: ${JSON.stringify(method)},
        params: ${JSON.stringify(params)},
      },
    }).catch(reject);
  }))()`);
}

async function saveScreenshot(client, destination) {
  const result = await client.send("Page.captureScreenshot", {
    format: "png",
    fromSurface: true,
  });
  await fs.writeFile(destination, Buffer.from(result.data, "base64"));
}

function summarizeEvents(events) {
  return events.flatMap(({ method, params }) => {
    if (method === "Runtime.consoleAPICalled") {
      const values = params.args?.map((item) => item.value ?? item.description).slice(0, 8);
      const rendered = JSON.stringify(values);
      if (params.type === "warning" && rendered.includes("[Statsig]")) {
        return [];
      }
      return [{
        method,
        type: params.type,
        values,
      }];
    }
    if (method === "Runtime.exceptionThrown") {
      return [{
        method,
        description: params.exceptionDetails?.exception?.description ??
          params.exceptionDetails?.text,
      }];
    }
    return [{
      method,
      errorText: params.errorText,
      type: params.type,
      url: params.url,
    }];
  }).slice(0, 30);
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

class CdpClient {
  static async connect(url) {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", reject, { once: true });
    });
    return new CdpClient(socket);
  }

  constructor(socket) {
    this.socket = socket;
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Map();
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        clearTimeout(pending.timeout);
        if (message.error) pending.reject(new Error(message.error.message));
        else pending.resolve(message.result);
        return;
      }
      for (const listener of this.listeners.get(message.method) ?? []) {
        listener(message.params);
      }
    });
    const rejectPending = (reason) => {
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timeout);
        pending.reject(reason);
      }
      this.pending.clear();
    };
    socket.addEventListener("close", () => {
      rejectPending(new Error("CDP websocket closed"));
    });
    socket.addEventListener("error", () => {
      rejectPending(new Error("CDP websocket failed"));
    });
  }

  close() {
    this.socket.close();
  }

  on(method, listener) {
    const listeners = this.listeners.get(method) ?? [];
    listeners.push(listener);
    this.listeners.set(method, listeners);
  }

  send(method, params = {}) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out: ${method}`));
      }, 30_000);
      this.pending.set(id, { reject, resolve, timeout });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", {
      awaitPromise: true,
      expression,
      returnByValue: true,
      timeout: 20_000,
      userGesture: true,
    });
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ??
          result.exceptionDetails.text ??
          "Browser evaluation failed",
      );
    }
    return result.result.value;
  }
}

await main();
