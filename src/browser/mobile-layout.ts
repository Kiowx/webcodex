const MOBILE_LAYOUT_STYLE_ID = "webcodex-mobile-layout";
const MOBILE_SIDEBAR_SCRIM_ID = "webcodex-mobile-sidebar-scrim";
export const MOBILE_LAYOUT_MEDIA_QUERY =
  "(max-width: 768px), (hover: none) and (pointer: coarse) and (max-width: 1024px)";

const MOBILE_STYLES = String.raw`
:root {
  --webcodex-viewport-left: 0px;
  --webcodex-viewport-top: 0px;
  --webcodex-viewport-width: 100vw;
  --webcodex-viewport-height: 100dvh;
  --webcodex-keyboard-inset: 0px;
}

#${MOBILE_SIDEBAR_SCRIM_ID} {
  display: none;
}

@media ${MOBILE_LAYOUT_MEDIA_QUERY} {
  html.webcodex-mobile,
  html.webcodex-mobile body,
  html.webcodex-mobile #root {
    width: 100%;
    min-width: 0;
    height: var(--webcodex-viewport-height, 100dvh);
    min-height: 0;
    margin: 0;
    overflow: hidden;
    overscroll-behavior: none;
  }

  html.webcodex-mobile [data-webcodex-mobile-shell] {
    position: fixed !important;
    left: var(--webcodex-viewport-left, 0px) !important;
    top: var(--webcodex-viewport-top, 0px) !important;
    width: var(--webcodex-viewport-width, 100vw) !important;
    min-width: 0 !important;
    max-width: var(--webcodex-viewport-width, 100vw) !important;
    height: var(--webcodex-viewport-height, 100dvh) !important;
    min-height: 0 !important;
    max-height: var(--webcodex-viewport-height, 100dvh) !important;
    transform: none !important;
    zoom: 1 !important;
  }

  html.webcodex-mobile .main-surface,
  html.webcodex-mobile .app-shell-main-content-viewport,
  html.webcodex-mobile .app-shell-main-content-frame,
  html.webcodex-mobile [data-app-shell-main-content-layout] {
    min-width: 0 !important;
    max-width: 100% !important;
    min-height: 0 !important;
  }

  html.webcodex-mobile .main-surface {
    width: 100% !important;
    height: 100% !important;
    border: 0 !important;
    border-radius: 0 !important;
    box-shadow: none !important;
    --spacing-token-safe-header-left: max(0px, env(safe-area-inset-left));
    --spacing-token-safe-header-right: max(0px, env(safe-area-inset-right));
  }

  html.webcodex-mobile [data-app-shell-sidebar-trigger] {
    min-width: 44px;
    min-height: 44px;
  }

  html.webcodex-mobile [data-pip-obstacle="app-shell-floating-left-panel"] {
    position: fixed !important;
    z-index: 42 !important;
    left: var(--webcodex-viewport-left, 0px) !important;
    top: var(--webcodex-viewport-top, 0px) !important;
    width: min(88vw, 360px) !important;
    max-width: calc(var(--webcodex-viewport-width, 100vw) - 44px) !important;
    height: var(--webcodex-viewport-height, 100dvh) !important;
    max-height: var(--webcodex-viewport-height, 100dvh) !important;
    transform: none !important;
  }

  html.webcodex-mobile [data-testid="app-shell-floating-left-panel"] {
    width: 100% !important;
    height: 100% !important;
    max-height: 100% !important;
    padding-top: env(safe-area-inset-top) !important;
    padding-bottom: env(safe-area-inset-bottom) !important;
    padding-left: env(safe-area-inset-left) !important;
    border-radius: 0 16px 16px 0 !important;
    overscroll-behavior: contain;
  }

  html.webcodex-mobile #${MOBILE_SIDEBAR_SCRIM_ID} {
    position: fixed;
    z-index: 41;
    left: var(--webcodex-viewport-left, 0px);
    top: var(--webcodex-viewport-top, 0px);
    width: var(--webcodex-viewport-width, 100vw);
    height: var(--webcodex-viewport-height, 100dvh);
    margin: 0;
    padding: 0;
    border: 0;
    background: rgb(0 0 0 / 45%);
    backdrop-filter: blur(2px);
    touch-action: manipulation;
  }

  html.webcodex-mobile.webcodex-sidebar-open #${MOBILE_SIDEBAR_SCRIM_ID} {
    display: block;
  }

  html.webcodex-mobile [data-app-shell-focus-area="right-panel"] {
    position: fixed !important;
    z-index: 41 !important;
    left: var(--webcodex-viewport-left, 0px) !important;
    top: var(--webcodex-viewport-top, 0px) !important;
    width: var(--webcodex-viewport-width, 100vw) !important;
    min-width: 0 !important;
    max-width: var(--webcodex-viewport-width, 100vw) !important;
    height: var(--webcodex-viewport-height, 100dvh) !important;
    max-height: var(--webcodex-viewport-height, 100dvh) !important;
    background: var(--color-token-bg-primary, Canvas);
  }

  html.webcodex-mobile [data-app-shell-focus-area="bottom-panel"] {
    position: fixed !important;
    z-index: 30 !important;
    left: var(--webcodex-viewport-left, 0px) !important;
    right: auto !important;
    bottom: max(0px, env(safe-area-inset-bottom)) !important;
    width: var(--webcodex-viewport-width, 100vw) !important;
    min-width: 0 !important;
    max-width: var(--webcodex-viewport-width, 100vw) !important;
    height: min(68vh, 560px) !important;
    max-height: calc(var(--webcodex-viewport-height, 100dvh) - env(safe-area-inset-top)) !important;
    border-radius: 16px 16px 0 0;
    background: var(--color-token-bg-primary, Canvas);
  }

  html.webcodex-mobile [data-app-shell-focus-area="right-panel"] > div.absolute.inset-0,
  html.webcodex-mobile [data-app-shell-focus-area="bottom-panel"] > div.absolute.inset-0 {
    width: 100% !important;
    min-width: 0 !important;
    max-width: 100% !important;
    height: 100% !important;
    min-height: 0 !important;
    max-height: 100% !important;
  }

  html.webcodex-mobile [data-app-shell-focus-area="right-panel"] > div.absolute.inset-0 > div.absolute.top-0.bottom-0.left-0 {
    right: 0 !important;
    width: 100% !important;
    min-width: 0 !important;
    max-width: 100% !important;
    height: 100% !important;
    box-sizing: border-box;
    padding-top: env(safe-area-inset-top);
    padding-right: env(safe-area-inset-right);
    padding-bottom: env(safe-area-inset-bottom);
    padding-left: env(safe-area-inset-left);
  }

  html.webcodex-mobile [data-app-shell-focus-area="bottom-panel"] > div.absolute.inset-0 > div.absolute.inset-x-0.top-0 {
    bottom: 0 !important;
    width: 100% !important;
    height: 100% !important;
    min-height: 0 !important;
    max-height: 100% !important;
    box-sizing: border-box;
    padding-right: env(safe-area-inset-right);
    padding-bottom: env(safe-area-inset-bottom);
    padding-left: env(safe-area-inset-left);
  }

  html.webcodex-mobile [data-codex-composer-root] {
    width: 100% !important;
    min-width: 0 !important;
    max-width: 100% !important;
    margin-bottom: max(4px, env(safe-area-inset-bottom)) !important;
  }

  html.webcodex-mobile [data-codex-composer-root] .ProseMirror,
  html.webcodex-mobile input:not([type="checkbox"]):not([type="radio"]),
  html.webcodex-mobile textarea,
  html.webcodex-mobile select {
    font-size: max(16px, 1em);
  }

  html.webcodex-mobile [data-codex-composer-root] .ProseMirror {
    max-height: min(32vh, 240px);
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  html.webcodex-mobile [data-composer-utility-bar-scroll-area],
  html.webcodex-mobile [data-composer-attachments-row] {
    min-width: 0;
    overflow-x: auto;
    overscroll-behavior-inline: contain;
    scrollbar-width: none;
  }

  html.webcodex-mobile [data-composer-utility-bar-scroll-area]::-webkit-scrollbar,
  html.webcodex-mobile [data-composer-attachments-row]::-webkit-scrollbar {
    display: none;
  }

  html.webcodex-mobile [role="dialog"],
  html.webcodex-mobile [role="menu"],
  html.webcodex-mobile [role="listbox"] {
    max-width: calc(var(--webcodex-viewport-width, 100vw) - 16px);
    max-height: calc(var(--webcodex-viewport-height, 100dvh) - 16px);
  }

  html.webcodex-mobile pre,
  html.webcodex-mobile table {
    max-width: 100%;
  }

  html.webcodex-mobile pre {
    overflow-x: auto;
    overscroll-behavior-inline: contain;
  }

  html.webcodex-mobile .webcodex-workspace-dialog {
    left: var(--webcodex-viewport-left, 0px) !important;
    top: var(--webcodex-viewport-top, 0px) !important;
    width: var(--webcodex-viewport-width, 100vw) !important;
    max-width: var(--webcodex-viewport-width, 100vw) !important;
    height: var(--webcodex-viewport-height, 100dvh) !important;
    max-height: var(--webcodex-viewport-height, 100dvh) !important;
    border-radius: 0 !important;
    transform: none !important;
    overflow: hidden;
  }

  html.webcodex-mobile .webcodex-workspace-dialog-form,
  html.webcodex-mobile .webcodex-workspace-dialog-body {
    width: 100%;
    height: 100%;
    min-height: 0;
  }

  html.webcodex-mobile .webcodex-workspace-dialog-body {
    padding: max(14px, env(safe-area-inset-top)) max(14px, env(safe-area-inset-right)) max(12px, env(safe-area-inset-bottom)) max(14px, env(safe-area-inset-left)) !important;
    overflow: hidden;
  }

  html.webcodex-mobile .webcodex-workspace-dialog-picker,
  html.webcodex-mobile .webcodex-workspace-dialog-picker > div,
  html.webcodex-mobile .webcodex-workspace-dialog-browser {
    min-height: 0 !important;
    flex: 1 1 auto;
  }

  html.webcodex-mobile .webcodex-workspace-dialog-browser {
    height: auto !important;
  }

  html.webcodex-mobile .webcodex-workspace-dialog-list {
    overscroll-behavior: contain;
  }

  html.webcodex-mobile .webcodex-workspace-dialog-up,
  html.webcodex-mobile .webcodex-workspace-dialog-close,
  html.webcodex-mobile .webcodex-workspace-dialog-actions button,
  html.webcodex-mobile .webcodex-directory-select,
  html.webcodex-mobile .webcodex-directory-enter {
    min-width: 44px !important;
    min-height: 44px !important;
  }

  html.webcodex-mobile .webcodex-directory-row {
    min-width: 0;
  }

  html.webcodex-mobile .webcodex-directory-select {
    flex: 1 1 auto;
    min-width: 0;
    padding-block: 10px !important;
  }

  html.webcodex-mobile .webcodex-directory-enter {
    display: inline-flex;
    flex: 0 0 44px;
    align-items: center;
    justify-content: center;
    border-radius: 8px;
    font-size: 24px;
    touch-action: manipulation;
  }

  html.webcodex-mobile .webcodex-workspace-dialog-actions {
    flex: 0 0 auto;
    padding-top: 10px !important;
  }

  html.webcodex-mobile .webcodex-workspace-dialog-actions > div {
    display: grid !important;
    grid-template-columns: 1fr 1fr;
    gap: 10px !important;
  }

  html.webcodex-mobile.webcodex-keyboard-open [data-codex-composer-root] {
    margin-bottom: 0 !important;
  }
}

@media (max-width: 380px) {
  html.webcodex-mobile [data-pip-obstacle="app-shell-floating-left-panel"] {
    width: calc(var(--webcodex-viewport-width, 100vw) - 36px) !important;
    max-width: calc(var(--webcodex-viewport-width, 100vw) - 36px) !important;
  }
}

@media (max-width: 768px) and (orientation: landscape) and (max-height: 500px),
  (hover: none) and (pointer: coarse) and (max-width: 1024px) and (orientation: landscape) and (max-height: 500px) {
  html.webcodex-mobile .webcodex-workspace-dialog-body {
    padding-top: max(8px, env(safe-area-inset-top)) !important;
    padding-bottom: max(8px, env(safe-area-inset-bottom)) !important;
  }

  html.webcodex-mobile .webcodex-workspace-dialog-header {
    display: none !important;
  }

  html.webcodex-mobile [data-codex-composer-root] .ProseMirror {
    max-height: min(24vh, 116px);
  }
}

@media (prefers-reduced-motion: reduce) {
  html.webcodex-mobile *,
  html.webcodex-mobile *::before,
  html.webcodex-mobile *::after {
    scroll-behavior: auto !important;
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
  }
}
`;

function ensureViewportMetadata(): void {
  let viewport = document.querySelector<HTMLMetaElement>(
    'meta[name="viewport"]',
  );
  if (!viewport) {
    viewport = document.createElement("meta");
    viewport.name = "viewport";
    document.head.append(viewport);
  }

  const values = new Map<string, string>();
  for (const entry of viewport.content.split(",")) {
    const [rawName, ...rawValue] = entry.trim().split("=");
    if (rawName) values.set(rawName.toLowerCase(), rawValue.join("=") || "1");
  }
  values.set("width", "device-width");
  values.set("initial-scale", "1");
  values.set("viewport-fit", "cover");
  values.set("interactive-widget", "resizes-content");
  viewport.content = [...values]
    .map(([name, value]) => `${name}=${value}`)
    .join(", ");

  let themeColor = document.querySelector<HTMLMetaElement>(
    'meta[name="theme-color"]',
  );
  if (!themeColor) {
    themeColor = document.createElement("meta");
    themeColor.name = "theme-color";
    themeColor.content = "#101114";
    document.head.append(themeColor);
  }
}

function ensureStyles(): void {
  if (document.getElementById(MOBILE_LAYOUT_STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = MOBILE_LAYOUT_STYLE_ID;
  style.textContent = MOBILE_STYLES;
  document.head.append(style);
}

function isEditableElement(target: EventTarget | null): target is HTMLElement {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    target.matches(
      'input:not([type="button"]):not([type="submit"]), textarea, select',
    )
  );
}

function activeElementDeep(): Element | null {
  let activeElement: Element | null = document.activeElement;
  while (activeElement?.shadowRoot?.activeElement) {
    activeElement = activeElement.shadowRoot.activeElement;
  }
  return activeElement;
}

export function installMobileLayout(): void {
  if (document.documentElement.dataset.webcodexMobileLayout === "installed") {
    return;
  }
  document.documentElement.dataset.webcodexMobileLayout = "installed";

  ensureViewportMetadata();
  ensureStyles();

  const mobileMedia = window.matchMedia(MOBILE_LAYOUT_MEDIA_QUERY);
  let animationFrame = 0;
  let markedShell: HTMLElement | null = null;
  let baselineVisualHeight =
    window.visualViewport?.height ?? window.innerHeight;
  let baselineVisualWidth = window.visualViewport?.width ?? window.innerWidth;

  const syncViewport = () => {
    animationFrame = 0;
    const root = document.documentElement;
    const visualViewport = window.visualViewport;
    const layoutWidth = window.innerWidth || root.clientWidth;
    const layoutHeight = window.innerHeight || root.clientHeight;
    const isPinchZoomed =
      visualViewport != null && Math.abs(visualViewport.scale - 1) > 0.01;
    const left = isPinchZoomed ? 0 : (visualViewport?.offsetLeft ?? 0);
    const top = isPinchZoomed ? 0 : (visualViewport?.offsetTop ?? 0);
    const width = isPinchZoomed
      ? layoutWidth
      : (visualViewport?.width ?? layoutWidth);
    const height = isPinchZoomed
      ? layoutHeight
      : (visualViewport?.height ?? layoutHeight);
    const editableFocused = isEditableElement(activeElementDeep());
    if (
      Math.abs(width - baselineVisualWidth) > 32 ||
      !editableFocused ||
      height > baselineVisualHeight
    ) {
      baselineVisualHeight = height;
      baselineVisualWidth = width;
    }
    const keyboardInset = isPinchZoomed
      ? 0
      : Math.max(0, layoutHeight - height - top, baselineVisualHeight - height);
    const keyboardOpen =
      mobileMedia.matches &&
      !isPinchZoomed &&
      editableFocused &&
      keyboardInset > Math.max(100, Math.round(layoutHeight * 0.15));

    root.style.setProperty("--webcodex-viewport-left", `${left}px`);
    root.style.setProperty("--webcodex-viewport-top", `${top}px`);
    root.style.setProperty("--webcodex-viewport-width", `${width}px`);
    root.style.setProperty("--webcodex-viewport-height", `${height}px`);
    root.style.setProperty("--webcodex-keyboard-inset", `${keyboardInset}px`);
    root.classList.toggle("webcodex-mobile", mobileMedia.matches);
    root.classList.toggle("webcodex-keyboard-open", keyboardOpen);
  };

  const scheduleViewportSync = () => {
    if (animationFrame) return;
    animationFrame = window.requestAnimationFrame(syncViewport);
  };

  const syncShellAndSidebar = () => {
    const mainSurface = document.querySelector<HTMLElement>(".main-surface");
    let shell: HTMLElement | null = mainSurface;
    while (shell && shell.parentElement && shell.parentElement.id !== "root") {
      const inlineStyle = shell.getAttribute("style") ?? "";
      if (
        /100v[hw]|calc\(100v|\bzoom\s*:/i.test(inlineStyle) ||
        shell.dataset.webcodexMobileShell === "true"
      ) {
        break;
      }
      shell = shell.parentElement;
    }
    if (!shell && document.getElementById("root")?.firstElementChild) {
      shell = document.getElementById("root")!.firstElementChild as HTMLElement;
    }
    if (shell !== markedShell) {
      markedShell?.removeAttribute("data-webcodex-mobile-shell");
      shell?.setAttribute("data-webcodex-mobile-shell", "true");
      markedShell = shell;
    }

    const sidebarScrim = document.getElementById(MOBILE_SIDEBAR_SCRIM_ID);
    if (shell && sidebarScrim && sidebarScrim.parentElement !== shell) {
      shell.append(sidebarScrim);
    }

    const sidebar = document.querySelector<HTMLElement>(
      '[data-testid="app-shell-floating-left-panel"]',
    );
    const sidebarVisible = Boolean(
      sidebar &&
      !sidebar.hidden &&
      sidebar.getAttribute("aria-hidden") !== "true" &&
      sidebar.getClientRects().length,
    );
    document.documentElement.classList.toggle(
      "webcodex-sidebar-open",
      mobileMedia.matches && sidebarVisible,
    );
  };

  const scheduleDomSync = (() => {
    let pending = false;
    return () => {
      if (pending) return;
      pending = true;
      window.requestAnimationFrame(() => {
        pending = false;
        syncShellAndSidebar();
      });
    };
  })();

  const mount = () => {
    if (!document.getElementById(MOBILE_SIDEBAR_SCRIM_ID)) {
      const scrim = document.createElement("button");
      scrim.id = MOBILE_SIDEBAR_SCRIM_ID;
      scrim.type = "button";
      scrim.tabIndex = -1;
      scrim.setAttribute("aria-label", "关闭侧栏");
      scrim.addEventListener("click", () => {
        window.__ELECTRON_SHIM__?.closeSidebar?.();
      });
      document.body.append(scrim);
    }

    const observer = new MutationObserver(scheduleDomSync);
    observer.observe(document.body, {
      attributes: true,
      childList: true,
      subtree: true,
      attributeFilter: ["aria-hidden", "class", "data-state", "style"],
    });
    syncShellAndSidebar();
  };

  window.visualViewport?.addEventListener("resize", scheduleViewportSync, {
    passive: true,
  });
  window.visualViewport?.addEventListener("scroll", scheduleViewportSync, {
    passive: true,
  });
  window.addEventListener("resize", scheduleViewportSync, { passive: true });
  window.addEventListener("orientationchange", scheduleViewportSync, {
    passive: true,
  });
  mobileMedia.addEventListener("change", () => {
    scheduleViewportSync();
    scheduleDomSync();
  });

  document.addEventListener("focusin", (event) => {
    if (!mobileMedia.matches || !isEditableElement(event.target)) return;
    window.setTimeout(() => {
      (event.target as HTMLElement).scrollIntoView({
        behavior: "auto",
        block: "nearest",
        inline: "nearest",
      });
    }, 180);
  });
  document.addEventListener("focusout", scheduleViewportSync);

  syncViewport();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mount, { once: true });
  } else {
    mount();
  }
}
