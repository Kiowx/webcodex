#!/usr/bin/env node

import assert from "node:assert/strict";
import WebSocket from "ws";

// Run against a dedicated Chrome/Edge instance with remote debugging enabled.
// Environment: WEB_CODEX_URL, CDP_URL, WEB_CODEX_PASSWORD.

const webCodexUrl = readHttpUrl(
  "WEB_CODEX_URL",
  process.env.WEB_CODEX_URL || "http://127.0.0.1:18214",
);
const cdpUrl = readHttpUrl(
  "CDP_URL",
  process.env.CDP_URL || "http://127.0.0.1:19222",
).replace(/\/$/, "");
const password = process.env.WEB_CODEX_PASSWORD || "LocalE2E-Password-824";
const cdpStartupTimeoutMs = readPositiveInteger(
  "CDP_STARTUP_TIMEOUT_MS",
  process.env.CDP_STARTUP_TIMEOUT_MS,
  30_000,
);

const VIEWPORTS = [
  {
    deviceScaleFactor: 2,
    height: 568,
    name: "phone-320x568-portrait",
    orientation: { angle: 0, type: "portraitPrimary" },
    width: 320,
  },
  {
    deviceScaleFactor: 3,
    height: 844,
    name: "phone-390x844-portrait",
    orientation: { angle: 0, type: "portraitPrimary" },
    width: 390,
  },
  {
    deviceScaleFactor: 3,
    height: 390,
    name: "phone-844x390-landscape",
    orientation: { angle: 90, type: "landscapePrimary" },
    width: 844,
  },
];

const GEOMETRY_EPSILON = 1.5;

async function main() {
  await waitForCdp();
  const results = [];
  for (const viewport of VIEWPORTS) {
    console.error(`[mobile-e2e] testing ${viewport.name}`);
    results.push(await runViewport(viewport));
  }

  process.stdout.write(
    `${JSON.stringify(
      {
        cdpUrl,
        results,
        status: "passed",
        webCodexUrl,
      },
      null,
      2,
    )}\n`,
  );
}

async function runViewport(viewport) {
  const target = await createTarget("about:blank");
  const client = await CdpClient.connect(target.webSocketDebuggerUrl);

  try {
    await Promise.all([
      client.send("Page.enable"),
      client.send("Runtime.enable"),
      client.send("Network.enable"),
    ]);
    await client.send("Network.clearBrowserCache");
    await client.send("Network.clearBrowserCookies");
    await client.send("Emulation.setDeviceMetricsOverride", {
      deviceScaleFactor: viewport.deviceScaleFactor,
      height: viewport.height,
      mobile: true,
      screenHeight: viewport.height,
      screenOrientation: viewport.orientation,
      screenWidth: viewport.width,
      width: viewport.width,
    });
    await client.send("Emulation.setTouchEmulationEnabled", {
      enabled: true,
      maxTouchPoints: 5,
    });

    await navigate(client, webCodexUrl);
    await waitForLoginPage(client);
    await client.evaluate(`(() => {
      try {
        localStorage.removeItem('webcodex-control-launcher-position-v1');
        localStorage.removeItem('webcodex-control-launcher-visibility-v1');
      } catch {}
    })()`);

    const login = await loginSnapshot(client);
    assertLoginLayout(login, viewport);

    const loginResult = await client.evaluate(`(async () => {
      const response = await fetch('/__auth/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: ${JSON.stringify(password)} }),
      });
      const body = await response.text();
      const statusResponse = await fetch('/__auth/status', {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      const statusBody = await statusResponse.text();
      return {
        body,
        status: response.status,
        statusBody,
        statusStatus: statusResponse.status,
      };
    })()`);
    assert.equal(
      loginResult.status,
      200,
      `Login failed for ${viewport.name}: ${JSON.stringify(loginResult)}`,
    );
    assert.equal(
      loginResult.statusStatus,
      200,
      `Login status check failed for ${viewport.name}: ${JSON.stringify(loginResult)}`,
    );
    assert.equal(
      parseJson(loginResult.statusBody)?.authenticated,
      true,
      `The browser did not retain the login session for ${viewport.name}: ${JSON.stringify(loginResult)}`,
    );

    await navigate(client, webCodexUrl);
    await waitForMainApp(client);
    await waitForControlLauncher(client);
    const main = await mainSnapshot(client);
    assertMainLayout(main, viewport);

    const launcherBeforeOpen = await launcherSnapshot(client);
    assertLauncher(launcherBeforeOpen, viewport);
    await openControlPanelWithTouch(client);
    const controlPanel = await waitForControlPanel(client);
    assertControlPanel(controlPanel, viewport);

    const overlap = {
      controlPanelComposerArea: overlapArea(
        controlPanel.panel,
        main.composer?.rect,
      ),
      launcherComposerArea: overlapArea(
        launcherBeforeOpen.rect,
        main.composer?.rect,
      ),
    };
    assert.equal(
      overlap.launcherComposerArea,
      0,
      `Control launcher overlaps the composer for ${viewport.name}: ${JSON.stringify({ composer: main.composer, launcher: launcherBeforeOpen })}`,
    );

    return {
      controlPanel,
      launcherBeforeOpen,
      login,
      main,
      name: viewport.name,
      overlap,
      viewport,
    };
  } finally {
    client.close();
    await fetch(`${cdpUrl}/json/close/${encodeURIComponent(target.id)}`).catch(
      () => undefined,
    );
  }
}

function assertLoginLayout(snapshot, viewport) {
  assert.match(
    snapshot.viewportMeta,
    /(?:^|,)\s*width\s*=\s*device-width(?:\s*,|$)/i,
    `Login viewport is missing width=device-width for ${viewport.name}: ${snapshot.viewportMeta}`,
  );
  assert.match(
    snapshot.viewportMeta,
    /(?:^|,)\s*initial-scale\s*=\s*1(?:\.0)?(?:\s*,|$)/i,
    `Login viewport is missing initial-scale=1 for ${viewport.name}: ${snapshot.viewportMeta}`,
  );
  assert.match(
    snapshot.viewportMeta,
    /(?:^|,)\s*viewport-fit\s*=\s*cover(?:\s*,|$)/i,
    `Login viewport is missing viewport-fit=cover for ${viewport.name}: ${snapshot.viewportMeta}`,
  );
  assert.ok(
    snapshot.passwordInput,
    `Login password input was not found for ${viewport.name}`,
  );
  assert.ok(
    snapshot.passwordInput.fontSize >= 16,
    `Login password font is below 16px for ${viewport.name}: ${JSON.stringify(snapshot.passwordInput)}`,
  );
  assertTouchTarget(
    snapshot.passwordInput.rect,
    `login password input (${viewport.name})`,
  );
  assertTouchTarget(
    snapshot.submitButton,
    `login submit button (${viewport.name})`,
  );
  assertNoHorizontalOverflow(snapshot.page, `login page (${viewport.name})`);
}

function assertMainLayout(snapshot, viewport) {
  assertNoHorizontalOverflow(snapshot.page, `main app (${viewport.name})`);
  assert.equal(
    snapshot.mobileMediaMatches,
    true,
    `Mobile media query did not match for ${viewport.name}`,
  );
  assert.equal(
    snapshot.mobileClass,
    true,
    `The main document is missing html.webcodex-mobile for ${viewport.name}`,
  );
  assert.equal(
    snapshot.initialSidebarState,
    false,
    `The initial sidebar state is not closed for ${viewport.name}`,
  );
  assert.equal(
    snapshot.sidebarVisible,
    false,
    `The floating sidebar is visibly open on initial mobile load for ${viewport.name}: ${JSON.stringify(snapshot.floatingSidebar)}`,
  );
  assert.ok(
    snapshot.shell,
    `The mobile shell marker was not installed for ${viewport.name}`,
  );
  assertRectWithinViewport(
    snapshot.shell.rect,
    snapshot.page.visualViewport,
    `main shell (${viewport.name})`,
  );
  assert.ok(
    Math.abs(
      snapshot.shell.rect.height - snapshot.page.visualViewport.height,
    ) <= GEOMETRY_EPSILON,
    `Main shell does not match the visual viewport height for ${viewport.name}: ${JSON.stringify({ shell: snapshot.shell, viewport: snapshot.page.visualViewport })}`,
  );
  if (snapshot.composer) {
    assertRectWithinHorizontalViewport(
      snapshot.composer.rect,
      snapshot.page.visualViewport,
      `composer (${viewport.name})`,
    );
  }
}

function assertLauncher(snapshot, viewport) {
  assert.ok(snapshot, `Control launcher was not found for ${viewport.name}`);
  assert.equal(
    snapshot.visible,
    true,
    `Control launcher is not visible for ${viewport.name}: ${JSON.stringify(snapshot)}`,
  );
  assertTouchTarget(snapshot.rect, `control launcher (${viewport.name})`);
  assertRectWithinViewport(
    snapshot.rect,
    snapshot.visualViewport,
    `control launcher (${viewport.name})`,
  );
}

function assertControlPanel(snapshot, viewport) {
  assert.equal(
    snapshot.open,
    true,
    `Touch did not open the control panel for ${viewport.name}`,
  );
  assert.equal(
    snapshot.ariaHidden,
    "false",
    `Open control panel is still aria-hidden for ${viewport.name}`,
  );
  assertRectWithinViewport(
    snapshot.overlay,
    snapshot.visualViewport,
    `control overlay (${viewport.name})`,
  );
  assertRectWithinViewport(
    snapshot.panel,
    snapshot.visualViewport,
    `control panel (${viewport.name})`,
  );
  assert.ok(
    snapshot.controls.length >= 4,
    `Control panel did not render its controls for ${viewport.name}: ${JSON.stringify(snapshot.controls)}`,
  );
  assert.deepEqual(
    snapshot.smallControls,
    [],
    `Control panel contains touch targets below 44x44 for ${viewport.name}: ${JSON.stringify(snapshot.smallControls)}`,
  );
  assert.ok(
    snapshot.panel.scrollWidth <= snapshot.panel.clientWidth + GEOMETRY_EPSILON,
    `Control panel has horizontal overflow for ${viewport.name}: ${JSON.stringify(snapshot.panel)}`,
  );
}

function assertTouchTarget(rect, label) {
  assert.ok(rect, `${label} was not found`);
  assert.ok(
    rect.width >= 44 - GEOMETRY_EPSILON && rect.height >= 44 - GEOMETRY_EPSILON,
    `${label} is below 44x44: ${JSON.stringify(rect)}`,
  );
}

function assertNoHorizontalOverflow(page, label) {
  assert.ok(
    page.horizontalOverflow <= GEOMETRY_EPSILON,
    `${label} has ${page.horizontalOverflow}px horizontal overflow: ${JSON.stringify(page)}`,
  );
}

function assertRectWithinHorizontalViewport(rect, viewport, label) {
  assert.ok(rect, `${label} was not found`);
  const right = viewport.offsetLeft + viewport.width;
  assert.ok(
    rect.left >= viewport.offsetLeft - GEOMETRY_EPSILON &&
      rect.right <= right + GEOMETRY_EPSILON,
    `${label} escapes the horizontal visual viewport: ${JSON.stringify({ rect, viewport })}`,
  );
}

function assertRectWithinViewport(rect, viewport, label) {
  assertRectWithinHorizontalViewport(rect, viewport, label);
  const bottom = viewport.offsetTop + viewport.height;
  assert.ok(
    rect.top >= viewport.offsetTop - GEOMETRY_EPSILON &&
      rect.bottom <= bottom + GEOMETRY_EPSILON,
    `${label} escapes the vertical visual viewport: ${JSON.stringify({ rect, viewport })}`,
  );
}

function overlapArea(first, second) {
  if (!first || !second) return 0;
  const width = Math.max(
    0,
    Math.min(first.right, second.right) - Math.max(first.left, second.left),
  );
  const height = Math.max(
    0,
    Math.min(first.bottom, second.bottom) - Math.max(first.top, second.top),
  );
  return width * height;
}

async function loginSnapshot(client) {
  return await client.evaluate(`(() => {
    const rect = (node) => {
      if (!(node instanceof Element)) return null;
      const value = node.getBoundingClientRect();
      return {
        bottom: value.bottom,
        height: value.height,
        left: value.left,
        right: value.right,
        top: value.top,
        width: value.width,
      };
    };
    const password = document.querySelector('input[type="password"]');
    const submit = document.querySelector('button[type="submit"], #submit');
    return {
      page: ${pageGeometrySource()},
      passwordInput: password ? {
        fontSize: Number.parseFloat(getComputedStyle(password).fontSize) || 0,
        rect: rect(password),
      } : null,
      submitButton: rect(submit),
      viewportMeta: document.querySelector('meta[name="viewport"]')?.content || '',
    };
  })()`);
}

async function mainSnapshot(client) {
  return await client.evaluate(`(() => {
    const rect = (node) => {
      if (!(node instanceof Element)) return null;
      const value = node.getBoundingClientRect();
      return {
        bottom: value.bottom,
        height: value.height,
        left: value.left,
        right: value.right,
        top: value.top,
        width: value.width,
      };
    };
    const elementState = (node) => {
      if (!(node instanceof Element)) return null;
      const style = getComputedStyle(node);
      return {
        clientHeight: node.clientHeight,
        clientWidth: node.clientWidth,
        computedHeight: style.height,
        computedWidth: style.width,
        rect: rect(node),
        scrollHeight: node.scrollHeight,
        scrollWidth: node.scrollWidth,
      };
    };
    const visible = (node) => {
      if (!(node instanceof Element)) return false;
      const style = getComputedStyle(node);
      const bounds = node.getBoundingClientRect();
      const viewport = window.visualViewport;
      const left = viewport?.offsetLeft ?? 0;
      const top = viewport?.offsetTop ?? 0;
      const right = left + (viewport?.width ?? innerWidth);
      const bottom = top + (viewport?.height ?? innerHeight);
      return style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        Number.parseFloat(style.opacity || '1') > 0 &&
        bounds.width > 0 && bounds.height > 0 &&
        bounds.right > left && bounds.left < right &&
        bounds.bottom > top && bounds.top < bottom;
    };
    const shell = document.querySelector('[data-webcodex-mobile-shell]');
    const composer = document.querySelector('[data-codex-composer-root]');
    const floatingObstacle = document.querySelector(
      '[data-pip-obstacle="app-shell-floating-left-panel"]'
    );
    const floatingPanel = document.querySelector(
      '[data-testid="app-shell-floating-left-panel"]'
    );
    return {
      composer: elementState(composer),
      floatingSidebar: {
        obstacle: elementState(floatingObstacle),
        panel: elementState(floatingPanel),
      },
      initialSidebarState: window.__ELECTRON_SHIM__?.initialSidebarState,
      mobileClass: document.documentElement.classList.contains('webcodex-mobile'),
      mobileMediaMatches: matchMedia(
        '(max-width: 768px), (hover: none) and (pointer: coarse) and (max-width: 1024px)'
      ).matches,
      page: ${pageGeometrySource()},
      root: elementState(document.querySelector('#root')),
      shell: elementState(shell),
      sidebarVisible: visible(floatingObstacle) || visible(floatingPanel),
    };
  })()`);
}

async function launcherSnapshot(client) {
  return await client.evaluate(`(() => {
    const host = document.querySelector('#webcodex-control-root');
    const launcher = host?.shadowRoot?.querySelector('.cw-launcher');
    if (!(launcher instanceof Element)) return null;
    const style = getComputedStyle(launcher);
    const bounds = launcher.getBoundingClientRect();
    const viewport = window.visualViewport;
    return {
      collapsed: launcher.classList.contains('collapsed'),
      rect: {
        bottom: bounds.bottom,
        height: bounds.height,
        left: bounds.left,
        right: bounds.right,
        top: bounds.top,
        width: bounds.width,
      },
      visible: style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        Number.parseFloat(style.opacity || '1') > 0 &&
        bounds.width > 0 && bounds.height > 0,
      visualViewport: {
        height: viewport?.height ?? innerHeight,
        offsetLeft: viewport?.offsetLeft ?? 0,
        offsetTop: viewport?.offsetTop ?? 0,
        width: viewport?.width ?? innerWidth,
      },
    };
  })()`);
}

async function controlPanelSnapshot(client) {
  return await client.evaluate(`(() => {
    const rect = (node) => {
      if (!(node instanceof Element)) return null;
      const value = node.getBoundingClientRect();
      return {
        bottom: value.bottom,
        clientHeight: node.clientHeight,
        clientWidth: node.clientWidth,
        height: value.height,
        left: value.left,
        right: value.right,
        scrollHeight: node.scrollHeight,
        scrollWidth: node.scrollWidth,
        top: value.top,
        width: value.width,
      };
    };
    const visible = (node) => {
      if (!(node instanceof Element)) return false;
      const style = getComputedStyle(node);
      const bounds = node.getBoundingClientRect();
      return style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        Number.parseFloat(style.opacity || '1') > 0 &&
        bounds.width > 0 && bounds.height > 0;
    };
    const label = (node) =>
      node.getAttribute('aria-label') ||
      node.getAttribute('placeholder') ||
      node.textContent?.trim().slice(0, 80) ||
      node.tagName.toLowerCase();
    const host = document.querySelector('#webcodex-control-root');
    const shadow = host?.shadowRoot;
    const overlay = shadow?.querySelector('.cw-overlay');
    const panel = shadow?.querySelector('.cw-panel');
    const controls = shadow
      ? Array.from(shadow.querySelectorAll([
          '.cw-panel button',
          '.cw-panel input:not([type="hidden"]):not([type="file"]):not([type="checkbox"]):not([type="radio"])',
          '.cw-panel textarea',
          '.cw-panel select',
        ].join(','))).filter(visible).map((node) => ({
          label: label(node),
          rect: rect(node),
          tag: node.tagName.toLowerCase(),
        }))
      : [];
    const viewport = window.visualViewport;
    return {
      ariaHidden: overlay?.getAttribute('aria-hidden') ?? null,
      controls,
      open: Boolean(overlay?.classList.contains('open')),
      overlay: rect(overlay),
      panel: rect(panel),
      smallControls: controls.filter(({ rect: bounds }) =>
        !bounds || bounds.width < ${44 - GEOMETRY_EPSILON} || bounds.height < ${44 - GEOMETRY_EPSILON}
      ),
      visualViewport: {
        height: viewport?.height ?? innerHeight,
        offsetLeft: viewport?.offsetLeft ?? 0,
        offsetTop: viewport?.offsetTop ?? 0,
        width: viewport?.width ?? innerWidth,
      },
    };
  })()`);
}

function pageGeometrySource() {
  return `(() => {
    const html = document.documentElement;
    const body = document.body;
    const viewport = window.visualViewport;
    const layoutWidth = html.clientWidth || innerWidth;
    const scrollWidth = Math.max(html.scrollWidth, body?.scrollWidth || 0);
    return {
      bodyScrollWidth: body?.scrollWidth ?? null,
      documentScrollWidth: html.scrollWidth,
      horizontalOverflow: Math.max(0, scrollWidth - layoutWidth),
      innerHeight,
      innerWidth,
      layoutHeight: html.clientHeight,
      layoutWidth,
      visualViewport: {
        height: viewport?.height ?? innerHeight,
        offsetLeft: viewport?.offsetLeft ?? 0,
        offsetTop: viewport?.offsetTop ?? 0,
        scale: viewport?.scale ?? 1,
        width: viewport?.width ?? innerWidth,
      },
    };
  })()`;
}

async function openControlPanelWithTouch(client) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const state = await client.evaluate(`(() => {
      const shadow = document.querySelector('#webcodex-control-root')?.shadowRoot;
      const overlay = shadow?.querySelector('.cw-overlay');
      if (overlay?.classList.contains('open')) return { open: true };
      const launcher = shadow?.querySelector('.cw-launcher');
      const label = shadow?.querySelector('.cw-label');
      if (!(launcher instanceof Element)) return { open: false, point: null };
      const labelRect = label instanceof Element ? label.getBoundingClientRect() : null;
      const launcherRect = launcher.getBoundingClientRect();
      const target = labelRect && labelRect.width > 0 && labelRect.height > 0
        ? labelRect
        : launcherRect;
      return {
        open: false,
        point: {
          x: target.left + target.width / 2,
          y: target.top + target.height / 2,
        },
      };
    })()`);
    if (state.open) return;
    assert.ok(
      state.point,
      "Control launcher disappeared before the touch event",
    );
    await dispatchTouchTap(client, state.point.x, state.point.y);
    await delay(180);
  }

  const finalState = await client.evaluate(`(() =>
    document.querySelector('#webcodex-control-root')?.shadowRoot
      ?.querySelector('.cw-overlay')?.classList.contains('open') === true
  )()`);
  assert.equal(finalState, true, "Touch did not open the control panel");
}

async function dispatchTouchTap(client, x, y) {
  const point = {
    force: 1,
    id: 1,
    radiusX: 6,
    radiusY: 6,
    x,
    y,
  };
  await client.send("Input.dispatchTouchEvent", {
    touchPoints: [point],
    type: "touchStart",
  });
  await delay(50);
  await client.send("Input.dispatchTouchEvent", {
    touchPoints: [],
    type: "touchEnd",
  });
}

async function waitForLoginPage(client, timeoutMs = 10_000) {
  await waitFor(
    async () =>
      await client.evaluate(`(() => ({
        isLogin: Boolean(document.querySelector('input[type="password"]')),
        readyState: document.readyState,
      }))()`),
    (state) => state.readyState !== "loading" && state.isLogin,
    timeoutMs,
    "login page",
  );
}

async function waitForMainApp(client, timeoutMs = 45_000) {
  await waitFor(
    async () =>
      await client.evaluate(`(() => ({
        bodyText: document.body?.innerText?.slice(0, 1000) || '',
        interactiveCount: document.querySelectorAll(
          'button, input, textarea, select, a[href], [role="button"]'
        ).length,
        isLogin: Boolean(document.querySelector('input[type="password"]')),
        rootChildCount: document.querySelector('#root')?.childElementCount ?? 0,
        rootRenderRequested: Boolean(window.__codexRoot),
        startupLoaderVisible: Boolean(document.querySelector('.startup-loader')),
      }))()`),
    (state) =>
      !state.isLogin &&
      state.rootChildCount > 0 &&
      state.rootRenderRequested &&
      !state.startupLoaderVisible &&
      state.interactiveCount > 0 &&
      Boolean(state.bodyText.trim()),
    timeoutMs,
    "main app",
  );

  await waitFor(
    async () =>
      await client.evaluate(`(() => ({
        mobileClass: document.documentElement.classList.contains('webcodex-mobile'),
        shell: Boolean(document.querySelector('[data-webcodex-mobile-shell]')),
      }))()`),
    (state) => state.mobileClass && state.shell,
    10_000,
    "mobile shell",
  );
}

async function waitForControlLauncher(client, timeoutMs = 10_000) {
  await waitFor(
    async () => await launcherSnapshot(client),
    (state) => Boolean(state?.visible),
    timeoutMs,
    "control launcher",
  );
}

async function waitForControlPanel(client, timeoutMs = 10_000) {
  return await waitFor(
    async () => await controlPanelSnapshot(client),
    (state) => state.open && state.controls.length >= 4,
    timeoutMs,
    "control panel content",
  );
}

async function waitFor(probe, predicate, timeoutMs, description) {
  const deadline = Date.now() + timeoutMs;
  let latest;
  while (Date.now() < deadline) {
    latest = await probe();
    if (predicate(latest)) return latest;
    await delay(100);
  }
  throw new Error(
    `Timed out waiting for ${description}: ${JSON.stringify(latest)}`,
  );
}

async function navigate(client, url) {
  await client.send("Page.navigate", { url });
  await waitFor(
    async () => await client.evaluate("document.readyState"),
    (readyState) => readyState === "interactive" || readyState === "complete",
    15_000,
    `navigation to ${url}`,
  );
}

async function createTarget(url) {
  const deadline = Date.now() + Math.min(cdpStartupTimeoutMs, 10_000);
  let latestError = "CDP target endpoint was not ready";
  while (Date.now() < deadline) {
    try {
      const response = await fetchWithTimeout(
        `${cdpUrl}/json/new?${encodeURIComponent(url)}`,
        { method: "PUT" },
      );
      if (!response.ok) {
        latestError = `HTTP ${response.status} ${response.statusText}`;
      } else {
        const target = await response.json();
        if (typeof target.webSocketDebuggerUrl === "string") {
          return target;
        }
        latestError = `missing webSocketDebuggerUrl: ${JSON.stringify(target)}`;
      }
    } catch (error) {
      latestError = errorMessage(error);
    }
    await delay(200);
  }
  throw new Error(`Unable to create a CDP target at ${cdpUrl}: ${latestError}`);
}

async function waitForCdp() {
  const deadline = Date.now() + cdpStartupTimeoutMs;
  let latestError = "CDP version endpoint was not ready";
  console.error(
    `[mobile-e2e] waiting up to ${cdpStartupTimeoutMs}ms for CDP at ${cdpUrl}`,
  );

  while (Date.now() < deadline) {
    try {
      const response = await fetchWithTimeout(`${cdpUrl}/json/version`);
      if (!response.ok) {
        latestError = `HTTP ${response.status} ${response.statusText}`;
      } else {
        const version = await response.json();
        if (typeof version.webSocketDebuggerUrl === "string") {
          console.error(
            `[mobile-e2e] CDP ready: ${version.Browser || "unknown browser"}`,
          );
          return version;
        }
        latestError = `missing webSocketDebuggerUrl: ${JSON.stringify(version)}`;
      }
    } catch (error) {
      latestError = errorMessage(error);
    }
    await delay(200);
  }

  throw new Error(
    `Timed out after ${cdpStartupTimeoutMs}ms waiting for CDP at ${cdpUrl}: ${latestError}. Start Chrome/Edge with --remote-debugging-port=${new URL(cdpUrl).port || "19222"}.`,
  );
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 1_500) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

function readHttpUrl(name, value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute HTTP(S) URL: ${value}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${name} must use http or https: ${value}`);
  }
  return parsed.href.replace(/\/$/, "");
}

function readPositiveInteger(name, value, fallback) {
  if (value == null || value === "") return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer: ${value}`);
  }
  return parsed;
}

function errorMessage(error) {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause;
  if (cause && typeof cause === "object" && "code" in cause) {
    return `${error.message} (${String(cause.code)})`;
  }
  return error.message;
}

function parseJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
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
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (!message.id) return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timeout);
      if (message.error) {
        pending.reject(
          new Error(`CDP ${pending.method} failed: ${message.error.message}`),
        );
      } else {
        pending.resolve(message.result);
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

  send(method, params = {}) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out: ${method}`));
      }, 30_000);
      this.pending.set(id, { method, reject, resolve, timeout });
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
