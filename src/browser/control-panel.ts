import { MOBILE_LAYOUT_MEDIA_QUERY } from "./mobile-layout";

type ActiveProfile =
  | { mode: "account"; profileId: string }
  | { mode: "channel"; profileId: string };

type AccountProfile = {
  email?: string;
  id: string;
  name: string;
};

type ChannelProfile = {
  apiFormat: "responses" | "chat_completions" | "anthropic_messages";
  baseUrl: string;
  enabled: boolean;
  failoverPriority: number | null;
  hasApiKey: boolean;
  hasCustomHeaders: boolean;
  id: string;
  model: string;
  models: Array<{ id: string; displayName?: string; contextWindow?: number }>;
  name: string;
  notes: string;
  order: number;
  requestMaxRetries: number;
  streamIdleTimeoutMs: number;
};

type ChannelHealth = {
  circuit: "closed" | "open" | "half-open";
  consecutiveFailures: number;
  lastCheckedAt?: string;
  lastError?: string;
  lastLatencyMs?: number;
};

type ChannelRequestStat = {
  channelName: string;
  durationMs: number;
  error?: string;
  failedOverFrom?: string;
  inputTokens?: number;
  model?: string;
  outputTokens?: number;
  status: number;
  timestamp: string;
};

type OAuthLogin = {
  expiresAt: number;
  loginId: string;
  name: string;
  status: "pending" | "authorized" | "failed" | "expired";
  statusMessage?: string;
  userCode: string;
  verificationUrl: string;
};

type ControlState = {
  accounts: AccountProfile[];
  active: ActiveProfile | null;
  channels: ChannelProfile[];
  csrfToken: string;
  router: {
    health: Record<string, ChannelHealth>;
    recentRequests: ChannelRequestStat[];
    running: boolean;
  };
  settings: {
    retryFailedChannelRequests: boolean;
    shareAccountTasks: boolean;
    sharedAccountStateId: string | null;
    systemPrompt: string;
  };
  supervised: boolean;
};

type Mode = "account" | "channel" | "settings";

const CONTROL_ROOT_ID = "webcodex-control-root";
const LAUNCHER_EDGE_MARGIN = 8;
const LAUNCHER_POSITION_STORAGE_KEY = "webcodex-control-launcher-position-v1";
const LAUNCHER_VISIBILITY_STORAGE_KEY =
  "webcodex-control-launcher-visibility-v1";
const MOBILE_LAUNCHER_MEDIA_QUERY = MOBILE_LAYOUT_MEDIA_QUERY;

type LauncherPosition = {
  horizontal: number;
  vertical: number;
};

type LauncherEdge = "left" | "right";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeControlState(payload: Record<string, unknown>): ControlState {
  const accounts = Array.isArray(payload.accounts)
    ? payload.accounts.flatMap((value): AccountProfile[] => {
        if (!isRecord(value) || typeof value.id !== "string") return [];
        return [
          {
            id: value.id,
            name: typeof value.name === "string" ? value.name : value.id,
            ...(typeof value.email === "string" ? { email: value.email } : {}),
          },
        ];
      })
    : [];
  const channels = Array.isArray(payload.channels)
    ? payload.channels.flatMap((value, index): ChannelProfile[] => {
        if (!isRecord(value) || typeof value.id !== "string") return [];
        const model =
          typeof value.model === "string" && value.model
            ? value.model
            : "未设置模型";
        const models = Array.isArray(value.models)
          ? value.models.flatMap(
              (
                candidate,
              ): Array<{
                id: string;
                displayName?: string;
                contextWindow?: number;
              }> => {
                const entry =
                  typeof candidate === "string" ? { id: candidate } : candidate;
                if (!isRecord(entry) || typeof entry.id !== "string") {
                  return [];
                }
                return [
                  {
                    id: entry.id,
                    ...(typeof entry.displayName === "string"
                      ? { displayName: entry.displayName }
                      : {}),
                    ...(typeof entry.contextWindow === "number"
                      ? { contextWindow: entry.contextWindow }
                      : {}),
                  },
                ];
              },
            )
          : [{ id: model }];
        const apiFormat =
          value.apiFormat === "chat_completions" ||
          value.apiFormat === "anthropic_messages"
            ? value.apiFormat
            : "responses";
        return [
          {
            apiFormat,
            baseUrl: typeof value.baseUrl === "string" ? value.baseUrl : "",
            enabled: value.enabled !== false,
            failoverPriority:
              typeof value.failoverPriority === "number"
                ? value.failoverPriority
                : null,
            hasApiKey: value.hasApiKey === true,
            hasCustomHeaders: value.hasCustomHeaders === true,
            id: value.id,
            model,
            models,
            name: typeof value.name === "string" ? value.name : value.id,
            notes: typeof value.notes === "string" ? value.notes : "",
            order: typeof value.order === "number" ? value.order : index,
            requestMaxRetries:
              typeof value.requestMaxRetries === "number"
                ? value.requestMaxRetries
                : 0,
            streamIdleTimeoutMs:
              typeof value.streamIdleTimeoutMs === "number"
                ? value.streamIdleTimeoutMs
                : 300_000,
          },
        ];
      })
    : [];
  const activeValue = isRecord(payload.active) ? payload.active : null;
  const active =
    activeValue &&
    (activeValue.mode === "account" || activeValue.mode === "channel") &&
    typeof activeValue.profileId === "string"
      ? activeValue.mode === "account"
        ? {
            mode: "account" as const,
            profileId: activeValue.profileId,
          }
        : {
            mode: "channel" as const,
            profileId: activeValue.profileId,
          }
      : null;
  const routerValue = isRecord(payload.router) ? payload.router : {};
  const health = isRecord(routerValue.health)
    ? (routerValue.health as Record<string, ChannelHealth>)
    : {};
  const recentRequests = Array.isArray(routerValue.recentRequests)
    ? (routerValue.recentRequests.filter(isRecord) as ChannelRequestStat[])
    : [];
  const settingsValue = isRecord(payload.settings) ? payload.settings : {};
  return {
    accounts,
    active,
    channels,
    csrfToken: typeof payload.csrfToken === "string" ? payload.csrfToken : "",
    router: {
      health,
      recentRequests,
      running: routerValue.running === true,
    },
    settings: {
      retryFailedChannelRequests:
        settingsValue.retryFailedChannelRequests !== false,
      shareAccountTasks: settingsValue.shareAccountTasks === true,
      sharedAccountStateId:
        typeof settingsValue.sharedAccountStateId === "string"
          ? settingsValue.sharedAccountStateId
          : null,
      systemPrompt:
        typeof settingsValue.systemPrompt === "string"
          ? settingsValue.systemPrompt
          : "",
    },
    supervised: payload.supervised === true,
  };
}

function element<K extends keyof HTMLElementTagNameMap>(
  name: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(name);
  if (className) {
    node.className = className;
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

function button(
  label: string,
  onClick: () => void | Promise<void>,
  options: { danger?: boolean; disabled?: boolean; quiet?: boolean } = {},
): HTMLButtonElement {
  const node = element("button", "cw-button", label);
  node.type = "button";
  node.disabled = Boolean(options.disabled);
  if (options.danger) node.classList.add("danger");
  if (options.quiet) node.classList.add("quiet");
  node.addEventListener("click", () => void onClick());
  return node;
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const payload = (await response.json().catch(() => ({}))) as Record<
    string,
    unknown
  >;
  if (response.status === 401) {
    window.location.reload();
    throw new Error("登录已过期");
  }
  if (!response.ok) {
    throw new Error(
      typeof payload.error === "string"
        ? payload.error
        : `请求失败 (${response.status})`,
    );
  }
  return payload;
}

export function installControlPanel(): void {
  const mount = () => {
    if (document.getElementById(CONTROL_ROOT_ID)) {
      return;
    }

    const host = element("div");
    host.id = CONTROL_ROOT_ID;
    document.body.append(host);
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `
      <style>
        :host { all: initial; color-scheme: light dark; font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
        * { box-sizing: border-box; }
        button, input, textarea, select { font: inherit; }
        .cw-launcher { position: fixed; z-index: 2147483600; right: 18px; bottom: 18px; display: inline-flex; width: max-content; max-width: calc(var(--webcodex-viewport-width, 100vw) - 16px); min-height: 42px; align-items: center; gap: 8px; padding: 10px 14px; border: 1px solid rgba(255,255,255,.16); border-radius: 999px; color: #f7f8fc; background: rgba(19,22,30,.92); box-shadow: 0 12px 38px rgba(0,0,0,.32); cursor: grab; touch-action: none; user-select: none; backdrop-filter: blur(14px); transition: opacity .15s ease, background-color .15s ease; }
        .cw-launcher:hover { background: rgba(34,38,49,.96); }
        .cw-launcher.dragging { cursor: grabbing; }
        .cw-label { white-space: nowrap; }
        .cw-dot { width: 8px; height: 8px; border-radius: 50%; background: #788397; }
        .cw-dot.active { background: #56d7a0; box-shadow: 0 0 0 4px rgba(86,215,160,.13); }
        .cw-mobile-toggle { display: none; align-items: center; justify-content: center; min-width: 18px; height: 22px; margin: -2px -5px -2px 1px; border-left: 1px solid rgba(255,255,255,.14); color: #c7cedd; font-size: 17px; line-height: 1; }
        .cw-safe-area { position: fixed; left: 0; top: 0; width: 0; height: 0; padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left); visibility: hidden; pointer-events: none; }
        .cw-overlay { position: fixed; z-index: 2147483601; left: var(--webcodex-viewport-left, 0px); top: var(--webcodex-viewport-top, 0px); width: var(--webcodex-viewport-width, 100vw); height: var(--webcodex-viewport-height, 100dvh); display: none; align-items: stretch; justify-content: flex-end; overflow: hidden; background: rgba(5,7,11,.58); backdrop-filter: blur(4px); overscroll-behavior: contain; }
        .cw-overlay.open { display: flex; }
        .cw-panel { display: flex; width: min(100%, 520px); min-width: 0; height: 100%; min-height: 0; flex-direction: column; overflow-y: auto; color: #eef1f8; background: #10131a; border-left: 1px solid rgba(255,255,255,.1); box-shadow: -22px 0 70px rgba(0,0,0,.38); overscroll-behavior: contain; -webkit-overflow-scrolling: touch; }
        .cw-header { position: sticky; z-index: 2; top: 0; display: flex; align-items: flex-start; justify-content: space-between; gap: 20px; padding: 24px; background: rgba(16,19,26,.94); border-bottom: 1px solid rgba(255,255,255,.08); backdrop-filter: blur(16px); }
        .cw-title { margin: 0; font-size: 21px; letter-spacing: -.02em; }
        .cw-subtitle { margin: 6px 0 0; color: #929bad; font-size: 13px; line-height: 1.5; }
        .cw-icon-button { flex: none; width: 44px; height: 44px; border: 0; border-radius: 11px; color: #c8cede; background: rgba(255,255,255,.07); cursor: pointer; touch-action: manipulation; }
        .cw-content { min-width: 0; padding: 20px 24px max(36px, env(safe-area-inset-bottom)); }
        .cw-status { display: flex; align-items: center; justify-content: space-between; gap: 14px; padding: 13px 14px; margin-bottom: 16px; border: 1px solid rgba(255,255,255,.08); border-radius: 13px; background: rgba(255,255,255,.035); }
        .cw-status-text { min-width: 0; }
        .cw-status-label { color: #8d96a9; font-size: 11px; text-transform: uppercase; letter-spacing: .08em; }
        .cw-status-value { margin-top: 3px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; }
        .cw-tabs { display: grid; grid-template-columns: repeat(3, 1fr); padding: 4px; margin-bottom: 14px; border-radius: 12px; background: rgba(255,255,255,.06); }
        .cw-tab { border: 0; border-radius: 9px; padding: 9px 12px; color: #9ca5b7; background: transparent; cursor: pointer; }
        .cw-tab.active { color: #11151d; background: #f1f3f8; font-weight: 700; }
        .cw-note { margin-bottom: 18px; padding: 11px 13px; border-radius: 11px; color: #b7c0d1; background: rgba(105,128,190,.1); font-size: 12px; line-height: 1.55; }
        .cw-section-title { display: flex; align-items: center; justify-content: space-between; margin: 20px 0 10px; color: #dfe3ed; font-size: 13px; font-weight: 700; }
        .cw-list { display: grid; gap: 9px; }
        .cw-empty { padding: 22px; border: 1px dashed rgba(255,255,255,.13); border-radius: 13px; color: #7f899c; text-align: center; font-size: 13px; }
        .cw-card { padding: 13px; border: 1px solid rgba(255,255,255,.09); border-radius: 13px; background: rgba(255,255,255,.025); }
        .cw-card.active { border-color: rgba(83,211,156,.48); background: rgba(54,167,119,.08); }
        .cw-card-top { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
        .cw-card-name { color: #f0f2f7; font-size: 14px; font-weight: 700; overflow-wrap: anywhere; }
        .cw-badges { display: flex; flex: none; flex-wrap: wrap; justify-content: flex-end; gap: 5px; }
        .cw-badge { flex: none; padding: 3px 7px; border-radius: 999px; color: #74e5b4; background: rgba(70,190,137,.13); font-size: 10px; font-weight: 700; }
        .cw-badge.warning { color: #ffd37a; background: rgba(222,163,54,.14); }
        .cw-badge.danger { color: #ff9e9e; background: rgba(211,68,68,.14); }
        .cw-meta { margin-top: 5px; color: #8e97a9; font-size: 12px; line-height: 1.5; overflow-wrap: anywhere; }
        .cw-card-notes { margin-top: 7px; color: #b3bbca; font-size: 12px; line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; }
        .cw-card-model { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: 9px; margin-top: 10px; }
        .cw-card-model label { color: #9aa4b7; font-size: 11px; font-weight: 700; }
        .cw-card-model select { min-width: 0; width: 100%; border: 1px solid rgba(255,255,255,.11); border-radius: 9px; padding: 7px 28px 7px 9px; outline: 0; color: #eef1f7; background: rgba(4,6,10,.48); }
        .cw-card-model select:focus { border-color: #738cff; box-shadow: 0 0 0 3px rgba(92,119,247,.13); }
        .cw-card-model select:disabled { opacity: .55; }
        .cw-actions { display: flex; flex-wrap: wrap; gap: 7px; margin-top: 11px; }
        .cw-button { border: 1px solid rgba(255,255,255,.09); border-radius: 9px; padding: 7px 10px; color: #171b24; background: #edf0f6; cursor: pointer; font-size: 12px; font-weight: 700; }
        .cw-button:hover:not(:disabled) { filter: brightness(.94); }
        .cw-button:disabled { cursor: default; opacity: .45; }
        .cw-button.quiet { color: #c5cbd8; background: rgba(255,255,255,.055); }
        .cw-button.danger { color: #ffb8b8; background: rgba(211,68,68,.1); }
        .cw-form { display: grid; gap: 11px; padding: 14px; border: 1px solid rgba(255,255,255,.08); border-radius: 13px; background: rgba(255,255,255,.025); }
        .cw-field { display: grid; gap: 6px; }
        .cw-field label { color: #b6bdcb; font-size: 12px; }
        .cw-field input, .cw-field textarea, .cw-field select { width: 100%; border: 1px solid rgba(255,255,255,.11); border-radius: 9px; padding: 9px 10px; outline: 0; color: #eef1f7; background: rgba(4,6,10,.48); }
        .cw-field input:focus, .cw-field textarea:focus, .cw-field select:focus { border-color: #738cff; box-shadow: 0 0 0 3px rgba(92,119,247,.13); }
        .cw-field textarea { min-height: 94px; resize: vertical; font: 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
        .cw-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
        .cw-check { display: flex; align-items: center; gap: 8px; color: #b6bdcb; font-size: 12px; }
        .cw-check input { width: auto; }
        .cw-stats { display: grid; gap: 6px; margin-top: 10px; }
        .cw-stat { display: grid; grid-template-columns: 1fr auto; gap: 8px; padding: 8px 10px; border-radius: 9px; background: rgba(255,255,255,.035); color: #aeb6c6; font-size: 11px; }
        .cw-stat strong { color: #e0e4ed; font-weight: 650; }
        .cw-form-actions { display: flex; flex-wrap: wrap; gap: 8px; }
        .cw-message { min-height: 19px; margin: 12px 0 0; color: #8eddb9; font-size: 12px; line-height: 1.5; }
        .cw-message.error { color: #ff9e9e; }
        .cw-footer { display: flex; justify-content: space-between; gap: 8px; padding-top: 24px; margin-top: 24px; border-top: 1px solid rgba(255,255,255,.07); }
        @media (max-width: 768px), (hover: none) and (pointer: coarse) and (max-width: 1024px) {
          .cw-launcher { right: max(8px, env(safe-area-inset-right)); top: max(8px, env(safe-area-inset-top)); bottom: auto; min-width: 44px; min-height: 44px; }
          .cw-mobile-toggle { display: inline-flex; }
          .cw-launcher.edge-left:not(.collapsed) .cw-mobile-toggle { order: -1; margin: -2px 1px -2px -5px; border-left: 0; border-right: 1px solid rgba(255,255,255,.14); }
          .cw-launcher.collapsed { gap: 0; min-width: 44px; min-height: 44px; padding: 9px 10px; }
          .cw-launcher.collapsed .cw-dot, .cw-launcher.collapsed .cw-label { display: none; }
          .cw-launcher.collapsed .cw-mobile-toggle { min-width: 22px; height: 26px; margin: 0; border-left: 0; }
          .cw-launcher.collapsed.edge-left { border-radius: 0 999px 999px 0; }
          .cw-launcher.collapsed.edge-right { border-radius: 999px 0 0 999px; }
          .cw-panel { width: 100%; max-width: none; border-left: 0; box-shadow: none; }
          .cw-header { padding: max(14px, env(safe-area-inset-top)) max(14px, env(safe-area-inset-right)) 14px max(14px, env(safe-area-inset-left)); }
          .cw-content { padding: 16px max(14px, env(safe-area-inset-right)) max(18px, env(safe-area-inset-bottom)) max(14px, env(safe-area-inset-left)); }
          .cw-title { font-size: 19px; }
          .cw-status { align-items: stretch; flex-direction: column; gap: 10px; }
          .cw-status-value { white-space: normal; overflow-wrap: anywhere; }
          .cw-tab, .cw-button, .cw-field input, .cw-field textarea, .cw-field select, .cw-card-model select { min-height: 44px; }
          .cw-button { display: inline-flex; align-items: center; justify-content: center; padding: 10px 13px; font-size: 13px; touch-action: manipulation; }
          .cw-field input, .cw-field textarea, .cw-field select, .cw-card-model select { font-size: 16px; }
          .cw-grid { grid-template-columns: 1fr; }
          .cw-actions, .cw-form-actions { gap: 9px; }
          .cw-actions .cw-button, .cw-form-actions .cw-button { flex: 1 1 128px; }
          .cw-footer { align-items: stretch; flex-direction: column; }
          .cw-footer .cw-button { width: 100%; }
          :host-context(html.webcodex-keyboard-open) .cw-launcher { opacity: 0; pointer-events: none; }
        }
        @media (max-width: 420px) {
          .cw-card-top, .cw-card-model { align-items: stretch; grid-template-columns: 1fr; flex-direction: column; }
          .cw-badges { justify-content: flex-start; }
          .cw-stat { grid-template-columns: 1fr; }
          .cw-stat strong { overflow-wrap: anywhere; }
        }
        @media (orientation: landscape) and (max-height: 500px) {
          .cw-header { padding-top: max(8px, env(safe-area-inset-top)); padding-bottom: 8px; }
          .cw-subtitle { display: none; }
          .cw-content { padding-top: 10px; }
        }
      </style>
      <span class="cw-safe-area" aria-hidden="true"></span>
      <button class="cw-launcher edge-right" type="button" aria-controls="webcodex-control-overlay" aria-expanded="false" title="点击打开，拖动可调整位置"><span class="cw-dot"></span><span class="cw-label">账号 / 渠道</span><span class="cw-mobile-toggle" aria-hidden="true">›</span></button>
      <div class="cw-overlay" id="webcodex-control-overlay" role="dialog" aria-modal="true" aria-hidden="true" aria-label="Codex 账号与渠道管理">
        <aside class="cw-panel">
          <header class="cw-header"><div><h2 class="cw-title">Codex 连接管理</h2><p class="cw-subtitle">账号模式与渠道模式互斥，凭据分别隔离保存。</p></div><button class="cw-icon-button" type="button" aria-label="关闭">✕</button></header>
          <div class="cw-content"></div>
        </aside>
      </div>`;

    const launcher = shadow.querySelector<HTMLButtonElement>(".cw-launcher")!;
    const mobileToggle =
      shadow.querySelector<HTMLElement>(".cw-mobile-toggle")!;
    const safeAreaProbe = shadow.querySelector<HTMLElement>(".cw-safe-area")!;
    const dot = shadow.querySelector<HTMLElement>(".cw-dot")!;
    const overlay = shadow.querySelector<HTMLElement>(".cw-overlay")!;
    const closeButton =
      shadow.querySelector<HTMLButtonElement>(".cw-icon-button")!;
    const content = shadow.querySelector<HTMLElement>(".cw-content")!;

    let controlState: ControlState | null = null;
    let activeTab: Mode = "account";
    let editingChannelId: string | null = null;
    let busy = false;
    let channelOperation: {
      channelId: string;
      kind: "model" | "models" | "test";
    } | null = null;
    let panelMessage = { error: false, text: "" };
    let oauthLogin: OAuthLogin | null = null;
    let oauthPollTimer: number | null = null;
    let launcherDrag: {
      offsetX: number;
      offsetY: number;
      pointerId: number;
      startX: number;
      startY: number;
      wasDragged: boolean;
    } | null = null;
    let suppressLauncherClick = false;
    let launcherPosition: LauncherPosition | null = null;
    let launcherCollapsed = false;
    let launcherEdge: LauncherEdge = "right";
    let lastPanelFocus: HTMLElement | null = null;
    const mobileLauncherMedia = window.matchMedia(MOBILE_LAUNCHER_MEDIA_QUERY);

    const clamp = (value: number, minimum: number, maximum: number) =>
      Math.min(Math.max(value, minimum), maximum);

    const viewportBounds = () => {
      const visualViewport =
        window.visualViewport &&
        Math.abs(window.visualViewport.scale - 1) <= 0.01
          ? window.visualViewport
          : null;
      const safeAreaStyle = window.getComputedStyle(safeAreaProbe);
      const safeArea = {
        bottom: Number.parseFloat(safeAreaStyle.paddingBottom) || 0,
        left: Number.parseFloat(safeAreaStyle.paddingLeft) || 0,
        right: Number.parseFloat(safeAreaStyle.paddingRight) || 0,
        top: Number.parseFloat(safeAreaStyle.paddingTop) || 0,
      };
      const visualWidth =
        visualViewport?.width ??
        (document.documentElement.clientWidth || window.innerWidth);
      const visualHeight =
        visualViewport?.height ??
        (document.documentElement.clientHeight || window.innerHeight);
      return {
        height: Math.max(0, visualHeight - safeArea.top - safeArea.bottom),
        left: (visualViewport?.offsetLeft ?? 0) + safeArea.left,
        top: (visualViewport?.offsetTop ?? 0) + safeArea.top,
        width: Math.max(0, visualWidth - safeArea.left - safeArea.right),
      };
    };

    const launcherLimits = () => {
      const bounds = launcher.getBoundingClientRect();
      const viewport = viewportBounds();
      const horizontalMargin =
        viewport.width >= bounds.width + LAUNCHER_EDGE_MARGIN * 2
          ? LAUNCHER_EDGE_MARGIN
          : 0;
      const verticalMargin =
        viewport.height >= bounds.height + LAUNCHER_EDGE_MARGIN * 2
          ? LAUNCHER_EDGE_MARGIN
          : 0;
      const minimumLeft = viewport.left + horizontalMargin;
      const minimumTop = viewport.top + verticalMargin;
      return {
        bounds,
        maximumLeft: Math.max(
          minimumLeft,
          viewport.left + viewport.width - bounds.width - horizontalMargin,
        ),
        maximumTop: Math.max(
          minimumTop,
          viewport.top + viewport.height - bounds.height - verticalMargin,
        ),
        minimumLeft,
        minimumTop,
        viewport,
      };
    };

    const moveLauncher = (left: number, top: number) => {
      const limits = launcherLimits();
      const resolvedLeft =
        launcherCollapsed && mobileLauncherMedia.matches
          ? launcherEdge === "left"
            ? limits.viewport.left
            : Math.max(
                limits.viewport.left,
                limits.viewport.left +
                  limits.viewport.width -
                  limits.bounds.width,
              )
          : clamp(left, limits.minimumLeft, limits.maximumLeft);
      launcher.style.left = `${resolvedLeft}px`;
      launcher.style.top = `${clamp(top, limits.minimumTop, limits.maximumTop)}px`;
      launcher.style.right = "auto";
      launcher.style.bottom = "auto";
    };

    const syncLauncherAppearance = () => {
      const effectivelyCollapsed =
        launcherCollapsed && mobileLauncherMedia.matches;
      launcher.classList.toggle("collapsed", effectivelyCollapsed);
      launcher.classList.toggle("edge-left", launcherEdge === "left");
      launcher.classList.toggle("edge-right", launcherEdge === "right");
      mobileToggle.textContent = effectivelyCollapsed
        ? launcherEdge === "left"
          ? "›"
          : "‹"
        : launcherEdge === "left"
          ? "‹"
          : "›";
      launcher.setAttribute(
        "aria-label",
        effectivelyCollapsed
          ? "显示账号与渠道悬浮按钮"
          : "打开或拖动账号与渠道切换面板；箭头可收起",
      );
      launcher.title = effectivelyCollapsed
        ? "显示账号 / 渠道"
        : "点击打开，拖动可调整位置，箭头可收起";
    };

    const applyLauncherPosition = (position: LauncherPosition) => {
      const limits = launcherLimits();
      moveLauncher(
        limits.minimumLeft +
          position.horizontal * (limits.maximumLeft - limits.minimumLeft),
        limits.minimumTop +
          position.vertical * (limits.maximumTop - limits.minimumTop),
      );
    };

    const persistLauncherPosition = () => {
      const limits = launcherLimits();
      const bounds = launcher.getBoundingClientRect();
      const horizontalTravel = limits.maximumLeft - limits.minimumLeft;
      const verticalTravel = limits.maximumTop - limits.minimumTop;
      launcherPosition = {
        horizontal:
          horizontalTravel > 0
            ? clamp((bounds.left - limits.minimumLeft) / horizontalTravel, 0, 1)
            : 0,
        vertical:
          verticalTravel > 0
            ? clamp((bounds.top - limits.minimumTop) / verticalTravel, 0, 1)
            : 0,
      };
      if (!launcherCollapsed) {
        launcherEdge = launcherPosition.horizontal <= 0.5 ? "left" : "right";
      }
      syncLauncherAppearance();
      try {
        window.localStorage.setItem(
          LAUNCHER_POSITION_STORAGE_KEY,
          JSON.stringify(launcherPosition),
        );
      } catch {
        // Position persistence is optional in restricted browser contexts.
      }
    };

    const persistLauncherVisibility = () => {
      try {
        window.localStorage.setItem(
          LAUNCHER_VISIBILITY_STORAGE_KEY,
          launcherCollapsed ? "collapsed" : "visible",
        );
      } catch {
        // Visibility persistence is optional in restricted browser contexts.
      }
    };

    const restoreLauncherPosition = () => {
      let restored = false;
      try {
        const stored = JSON.parse(
          window.localStorage.getItem(LAUNCHER_POSITION_STORAGE_KEY) ?? "null",
        ) as Partial<LauncherPosition> | null;
        if (
          stored &&
          typeof stored.horizontal === "number" &&
          Number.isFinite(stored.horizontal) &&
          stored.horizontal >= 0 &&
          stored.horizontal <= 1 &&
          typeof stored.vertical === "number" &&
          Number.isFinite(stored.vertical) &&
          stored.vertical >= 0 &&
          stored.vertical <= 1
        ) {
          launcherPosition = {
            horizontal: stored.horizontal,
            vertical: stored.vertical,
          };
          applyLauncherPosition(launcherPosition);
          restored = true;
        }
      } catch {
        // Keep the CSS default when storage is unavailable or malformed.
      }
      if (!restored && mobileLauncherMedia.matches) {
        launcherPosition = { horizontal: 1, vertical: 0 };
        applyLauncherPosition(launcherPosition);
      }
    };

    const restoreLauncherVisibility = () => {
      try {
        const stored = window.localStorage.getItem(
          LAUNCHER_VISIBILITY_STORAGE_KEY,
        );
        launcherCollapsed =
          stored === "collapsed" ||
          (stored === null && mobileLauncherMedia.matches);
      } catch {
        launcherCollapsed = mobileLauncherMedia.matches;
      }
      if (launcherPosition) {
        launcherEdge = launcherPosition.horizontal <= 0.5 ? "left" : "right";
      }
      syncLauncherAppearance();
      if (launcherPosition) {
        applyLauncherPosition(launcherPosition);
      } else if (launcherCollapsed) {
        launcherPosition = {
          horizontal: launcherEdge === "left" ? 0 : 1,
          vertical: mobileLauncherMedia.matches ? 0 : 1,
        };
        applyLauncherPosition(launcherPosition);
      }
    };

    const setLauncherCollapsed = (collapsed: boolean) => {
      if (collapsed === launcherCollapsed) return;
      if (collapsed) {
        persistLauncherPosition();
      }
      launcherCollapsed = collapsed;
      syncLauncherAppearance();
      if (launcherPosition) {
        applyLauncherPosition(launcherPosition);
      }
      persistLauncherVisibility();
    };

    const finishLauncherDrag = (event: PointerEvent) => {
      if (!launcherDrag || event.pointerId !== launcherDrag.pointerId) return;
      const wasDragged = launcherDrag.wasDragged;
      if (launcher.hasPointerCapture(event.pointerId)) {
        launcher.releasePointerCapture(event.pointerId);
      }
      launcher.classList.remove("dragging");
      launcherDrag = null;
      if (!wasDragged) return;
      persistLauncherPosition();
      suppressLauncherClick = true;
      window.setTimeout(() => {
        suppressLauncherClick = false;
      }, 0);
    };

    launcher.addEventListener("pointerdown", (event) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      const bounds = launcher.getBoundingClientRect();
      launcherDrag = {
        offsetX: event.clientX - bounds.left,
        offsetY: event.clientY - bounds.top,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        wasDragged: false,
      };
    });
    const updateLauncherDrag = (event: PointerEvent) => {
      if (!launcherDrag || event.pointerId !== launcherDrag.pointerId) return;
      if (
        Math.hypot(
          event.clientX - launcherDrag.startX,
          event.clientY - launcherDrag.startY,
        ) > 6
      ) {
        launcherDrag.wasDragged = true;
        launcher.classList.add("dragging");
      }
      if (!launcherDrag.wasDragged) return;
      event.preventDefault();
      moveLauncher(
        event.clientX - launcherDrag.offsetX,
        event.clientY - launcherDrag.offsetY,
      );
    };
    window.addEventListener("pointermove", updateLauncherDrag, {
      capture: true,
    });
    window.addEventListener("pointerup", finishLauncherDrag, {
      capture: true,
    });
    window.addEventListener("pointercancel", finishLauncherDrag, {
      capture: true,
    });
    launcher.addEventListener("dragstart", (event) => event.preventDefault());
    const syncLauncherToViewport = () => {
      if (launcherPosition) applyLauncherPosition(launcherPosition);
    };
    window.addEventListener("resize", syncLauncherToViewport, {
      passive: true,
    });
    window.visualViewport?.addEventListener("resize", syncLauncherToViewport, {
      passive: true,
    });
    window.visualViewport?.addEventListener("scroll", syncLauncherToViewport, {
      passive: true,
    });
    mobileLauncherMedia.addEventListener("change", () => {
      syncLauncherAppearance();
      if (launcherPosition) applyLauncherPosition(launcherPosition);
    });
    window.requestAnimationFrame(() => {
      restoreLauncherPosition();
      restoreLauncherVisibility();
    });

    const showMessage = (message: string, error = false) => {
      panelMessage = { error, text: message };
      for (const target of content.querySelectorAll<HTMLElement>(
        ".cw-message",
      )) {
        target.textContent = message;
        target.classList.toggle("error", error);
      }
    };

    const api = async (
      url: string,
      options: RequestInit = {},
    ): Promise<Record<string, unknown>> => {
      const method = options.method ?? "GET";
      const requestBody =
        method !== "GET" && method !== "HEAD" && options.body === undefined
          ? "{}"
          : options.body;
      const headers = new Headers(options.headers);
      if (requestBody && !headers.has("content-type")) {
        headers.set("content-type", "application/json");
      }
      if (method !== "GET" && method !== "HEAD" && controlState?.csrfToken) {
        headers.set("x-webcodex-csrf", controlState.csrfToken);
      }
      return await readJson(
        await fetch(url, {
          ...options,
          body: requestBody,
          credentials: "same-origin",
          headers,
        }),
      );
    };

    const loadState = async () => {
      const firstLoad = controlState === null;
      const state = normalizeControlState(
        await api("/__backend/control/state"),
      );
      controlState = state;
      if (firstLoad && state.active) activeTab = state.active.mode;
      dot.classList.toggle("active", Boolean(state.active));
    };

    const run = async (
      operation: () => Promise<string | void>,
      success?: string,
    ) => {
      if (busy) {
        showMessage("已有操作正在处理，请稍候。");
        return;
      }
      busy = true;
      try {
        showMessage("处理中…");
        const operationMessage = await operation();
        await loadState();
        render();
        if (operationMessage || success)
          showMessage(operationMessage || success || "");
      } catch (error) {
        try {
          await loadState();
          render();
        } catch {
          // Preserve the original operation error when refreshing also fails.
        }
        showMessage(
          error instanceof Error ? error.message : String(error),
          true,
        );
      } finally {
        busy = false;
      }
    };

    const runChannelOperation = async (
      channelId: string,
      kind: "model" | "models" | "test",
      operation: () => Promise<string | void>,
    ) => {
      if (busy) {
        showMessage("已有操作正在处理，请稍候。");
        return;
      }
      channelOperation = { channelId, kind };
      render();
      try {
        await run(operation);
      } finally {
        channelOperation = null;
        render();
      }
    };

    const clearOAuthPolling = () => {
      if (oauthPollTimer !== null) {
        window.clearTimeout(oauthPollTimer);
        oauthPollTimer = null;
      }
    };

    const pollOAuthLogin = async (): Promise<void> => {
      const login = oauthLogin;
      if (!login) return;
      try {
        const response = await api(
          `/__backend/control/accounts/oauth/${encodeURIComponent(login.loginId)}`,
        );
        if (oauthLogin?.loginId !== login.loginId) return;
        const status = response.status;
        if (
          status !== "pending" &&
          status !== "authorized" &&
          status !== "failed" &&
          status !== "expired"
        ) {
          throw new Error("OAuth 状态响应无效");
        }
        login.status = status;
        login.statusMessage =
          typeof response.statusMessage === "string"
            ? response.statusMessage
            : undefined;
        if (status === "pending") {
          clearOAuthPolling();
          oauthPollTimer = window.setTimeout(() => {
            void pollOAuthLogin();
          }, 1_000);
          return;
        }
        clearOAuthPolling();
        render();
      } catch (error) {
        if (oauthLogin?.loginId !== login.loginId) return;
        login.status = "failed";
        login.statusMessage =
          error instanceof Error ? error.message : String(error);
        clearOAuthPolling();
        render();
      }
    };

    const renderOAuthLogin = (container: HTMLElement) => {
      if (!oauthLogin) return;
      const login = oauthLogin;
      container.append(element("div", "cw-section-title", "OAuth 设备授权"));
      const form = element("div", "cw-form");
      const nameField = element("div", "cw-field");
      const nameLabel = element("label", undefined, "账号名称");
      const nameInput = element("input");
      nameInput.maxLength = 80;
      nameInput.required = true;
      nameInput.value = login.name;
      nameInput.addEventListener("input", () => {
        login.name = nameInput.value;
      });
      nameField.append(nameLabel, nameInput);
      const statusText =
        login.status === "pending"
          ? `在 OpenAI 验证页完成登录后，输入一次性代码：${login.userCode}`
          : login.status === "authorized"
            ? "授权已完成，可以保存账号"
            : login.statusMessage || "授权未完成";
      form.append(nameField, element("div", "cw-note", statusText));
      const actions = element("div", "cw-form-actions");
      actions.append(
        button(
          "打开验证页面",
          () => {
            window.open(login.verificationUrl, "_blank", "noopener,noreferrer");
          },
          { quiet: true },
        ),
        button(
          "保存授权账号",
          () =>
            run(async () => {
              if (!oauthLogin || oauthLogin.loginId !== login.loginId) {
                return;
              }
              if (!login.name.trim()) {
                throw new Error("账号名称不能为空");
              }
              await api(
                `/__backend/control/accounts/oauth/${encodeURIComponent(login.loginId)}/complete`,
                {
                  body: JSON.stringify({ name: login.name }),
                  method: "POST",
                },
              );
              oauthLogin = null;
              clearOAuthPolling();
            }, "OAuth 账号已加密保存"),
          { disabled: login.status !== "authorized" },
        ),
        button(
          "取消授权",
          () =>
            run(async () => {
              if (!oauthLogin || oauthLogin.loginId !== login.loginId) {
                return;
              }
              await api(
                `/__backend/control/accounts/oauth/${encodeURIComponent(login.loginId)}/cancel`,
                { method: "POST" },
              );
              oauthLogin = null;
              clearOAuthPolling();
            }, "OAuth 授权已取消"),
          { danger: true, quiet: true },
        ),
      );
      form.append(actions);
      container.append(form);
    };

    const restartMessage = (payload: Record<string, unknown>): string =>
      payload.restarting === true
        ? "切换完成，Codex 后端正在重新连接。"
        : "配置已切换；自动重连失败，请重启 webcodex。";

    const renderAccounts = (container: HTMLElement) => {
      const accounts = controlState?.accounts ?? [];
      const list = element("div", "cw-list");
      if (accounts.length === 0) {
        list.append(element("div", "cw-empty", "尚未添加账号"));
      }
      for (const account of accounts) {
        const active =
          controlState?.active?.mode === "account" &&
          controlState.active.profileId === account.id;
        const sharedStateOwner =
          controlState?.settings.shareAccountTasks === true &&
          controlState.settings.sharedAccountStateId === account.id;
        const card = element("div", `cw-card${active ? " active" : ""}`);
        const top = element("div", "cw-card-top");
        top.append(element("div", "cw-card-name", account.name));
        const badges = element("div", "cw-badges");
        if (active) badges.append(element("span", "cw-badge", "已启用"));
        if (sharedStateOwner) {
          badges.append(element("span", "cw-badge", "共享任务库"));
        }
        top.append(badges);
        card.append(top);
        if (account.email)
          card.append(element("div", "cw-meta", account.email));
        const actions = element("div", "cw-actions");
        actions.append(
          button(
            active ? "当前账号" : "启用账号",
            () =>
              run(async () => {
                const result = await api(
                  `/__backend/control/accounts/${encodeURIComponent(account.id)}/activate`,
                  { method: "POST" },
                );
                return restartMessage(result);
              }),
            { disabled: active },
          ),
          button(
            "删除",
            async () => {
              if (!window.confirm(`删除账号“${account.name}”？`)) return;
              await run(async () => {
                await api(
                  `/__backend/control/accounts/${encodeURIComponent(account.id)}`,
                  { method: "DELETE" },
                );
              }, "账号已删除");
            },
            {
              danger: true,
              disabled: active || sharedStateOwner,
              quiet: true,
            },
          ),
        );
        card.append(actions);
        list.append(card);
      }
      container.append(list);

      container.append(element("div", "cw-section-title", "添加账号"));
      const form = element("form", "cw-form");
      const nameField = element("div", "cw-field");
      const nameLabel = element("label", undefined, "账号名称");
      const nameInput = element("input");
      nameInput.required = true;
      nameInput.maxLength = 80;
      nameInput.placeholder = "例如：工作账号";
      nameField.append(nameLabel, nameInput);
      const authField = element("div", "cw-field");
      const authLabel = element(
        "label",
        undefined,
        "auth.json 内容（仅发送到本机加密保存）",
      );
      const authInput = element("textarea");
      authInput.placeholder =
        '{\n  "auth_mode": "chatgpt",\n  "tokens": { ... }\n}';
      authField.append(authLabel, authInput);
      const formActions = element("div", "cw-form-actions");
      const save = button("保存账号", () => undefined);
      save.type = "submit";
      formActions.append(
        save,
        button(
          "OAuth 设备授权登录",
          () =>
            run(async () => {
              const result = await api("/__backend/control/accounts/oauth", {
                method: "POST",
              });
              if (
                typeof result.expiresAt !== "number" ||
                typeof result.loginId !== "string" ||
                typeof result.userCode !== "string" ||
                typeof result.verificationUrl !== "string"
              ) {
                throw new Error("OAuth 启动响应无效");
              }
              oauthLogin = {
                expiresAt: result.expiresAt,
                loginId: result.loginId,
                name: nameInput.value.trim() || "OAuth 账号",
                status: "pending",
                userCode: result.userCode,
                verificationUrl: result.verificationUrl,
              };
              clearOAuthPolling();
              void pollOAuthLogin();
            }, "OAuth 设备授权已准备就绪"),
          { quiet: true },
        ),
        button(
          "导入服务器当前登录",
          () =>
            run(async () => {
              await api("/__backend/control/accounts/import-current", {
                body: JSON.stringify({ name: nameInput.value || "当前账号" }),
                method: "POST",
              });
            }, "当前 Codex 登录已导入"),
          { quiet: true },
        ),
      );
      form.append(nameField, authField, formActions);
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        void run(async () => {
          await api("/__backend/control/accounts", {
            body: JSON.stringify({
              authJson: authInput.value,
              name: nameInput.value,
            }),
            method: "POST",
          });
        }, "账号已加密保存");
      });
      container.append(form);
      renderOAuthLogin(container);
    };

    const renderChannels = (container: HTMLElement) => {
      const channels = [...(controlState?.channels ?? [])].sort(
        (left, right) => left.order - right.order,
      );
      const reorder = async (index: number, offset: number) => {
        const targetIndex = index + offset;
        if (targetIndex < 0 || targetIndex >= channels.length) return;
        const ids = channels.map((channel) => channel.id);
        [ids[index], ids[targetIndex]] = [ids[targetIndex]!, ids[index]!];
        await run(async () => {
          await api("/__backend/control/channels/reorder", {
            body: JSON.stringify({ ids }),
            method: "POST",
          });
        }, "渠道顺序已更新");
      };

      const list = element("div", "cw-list");
      if (channels.length === 0) {
        list.append(element("div", "cw-empty", "尚未添加渠道"));
      }
      channels.forEach((channel, index) => {
        const active =
          controlState?.active?.mode === "channel" &&
          controlState.active.profileId === channel.id;
        const health = controlState?.router.health[channel.id];
        const card = element("div", `cw-card${active ? " active" : ""}`);
        const top = element("div", "cw-card-top");
        top.append(element("div", "cw-card-name", channel.name));
        const badges = element("div", "cw-badges");
        if (active) badges.append(element("span", "cw-badge", "当前"));
        if (!channel.enabled) {
          badges.append(element("span", "cw-badge warning", "已停用"));
        }
        if (health?.circuit === "open") {
          badges.append(element("span", "cw-badge danger", "熔断中"));
        } else if (health?.lastError) {
          badges.append(element("span", "cw-badge warning", "最近异常"));
        } else if (health?.lastCheckedAt) {
          badges.append(element("span", "cw-badge", "健康"));
        }
        top.append(badges);
        card.append(top);
        const format =
          channel.apiFormat === "chat_completions"
            ? "Chat Completions"
            : channel.apiFormat === "anthropic_messages"
              ? "Anthropic Messages"
              : "Responses";
        const priority =
          channel.failoverPriority === null
            ? "不作为备用"
            : `备用优先级 ${channel.failoverPriority}`;
        const latency =
          health?.lastLatencyMs === undefined
            ? ""
            : ` · ${health.lastLatencyMs} ms`;
        card.append(
          element(
            "div",
            "cw-meta",
            `${channel.model} · ${format} · ${priority}${latency}`,
          ),
          element("div", "cw-meta", channel.baseUrl),
        );
        if (channel.notes) {
          card.append(element("div", "cw-card-notes", channel.notes));
        }
        const detecting =
          channelOperation?.channelId === channel.id &&
          channelOperation.kind === "test";
        const syncingModels =
          channelOperation?.channelId === channel.id &&
          channelOperation.kind === "models";
        const channelOperationPending = channelOperation !== null;
        const modelEntries = new Map(
          [{ id: channel.model }, ...channel.models].map((model) => [
            model.id,
            model,
          ]),
        );
        const modelPicker = element("div", "cw-card-model");
        modelPicker.append(element("label", undefined, "模型"));
        const modelSelect = element("select");
        modelSelect.setAttribute("aria-label", `选择 ${channel.name} 的模型`);
        modelSelect.disabled = channelOperationPending;
        for (const model of modelEntries.values()) {
          const option = element("option");
          option.value = model.id;
          option.textContent = model.displayName
            ? `${model.displayName} (${model.id})`
            : model.id;
          option.selected = model.id === channel.model;
          modelSelect.append(option);
        }
        modelSelect.addEventListener("change", () => {
          const nextModel = modelSelect.value;
          if (!nextModel || nextModel === channel.model) return;
          void runChannelOperation(channel.id, "model", async () => {
            const result = await api(
              `/__backend/control/channels/${encodeURIComponent(channel.id)}`,
              {
                body: JSON.stringify({
                  apiFormat: channel.apiFormat,
                  baseUrl: channel.baseUrl,
                  enabled: channel.enabled,
                  failoverPriority: channel.failoverPriority,
                  model: nextModel,
                  models: channel.models,
                  name: channel.name,
                  notes: channel.notes,
                  requestMaxRetries: channel.requestMaxRetries,
                  streamIdleTimeoutMs: channel.streamIdleTimeoutMs,
                }),
                method: "PUT",
              },
            );
            return result.applied === true
              ? restartMessage(result)
              : `模型已切换为 ${nextModel}`;
          });
        });
        modelPicker.append(modelSelect);
        card.append(modelPicker);

        const actions = element("div", "cw-actions");
        actions.append(
          button(
            active ? "当前渠道" : "启用",
            () =>
              run(async () => {
                const result = await api(
                  `/__backend/control/channels/${encodeURIComponent(channel.id)}/activate`,
                  { method: "POST" },
                );
                return restartMessage(result);
              }),
            { disabled: active || !channel.enabled },
          ),
          button(
            detecting ? "检测中…" : "检测",
            () =>
              runChannelOperation(channel.id, "test", async () => {
                const result = await api(
                  `/__backend/control/channels/${encodeURIComponent(channel.id)}/test`,
                  { method: "POST" },
                );
                return `检测通过：${String(result.modelCount)} 个模型，${String(result.latencyMs)} ms`;
              }),
            { disabled: channelOperationPending, quiet: true },
          ),
          button(
            syncingModels ? "同步中…" : "同步模型",
            () =>
              runChannelOperation(channel.id, "models", async () => {
                const result = await api(
                  `/__backend/control/channels/${encodeURIComponent(channel.id)}/models`,
                  { method: "POST" },
                );
                const models = Array.isArray(result.models)
                  ? result.models.length
                  : 0;
                return `已同步 ${models} 个模型`;
              }),
            { disabled: channelOperationPending, quiet: true },
          ),
          button(
            "编辑",
            () => {
              editingChannelId = channel.id;
              render();
            },
            { quiet: true },
          ),
          button(
            "复制",
            () =>
              run(async () => {
                await api(
                  `/__backend/control/channels/${encodeURIComponent(channel.id)}/duplicate`,
                  { method: "POST" },
                );
              }, "渠道已复制"),
            { quiet: true },
          ),
          button("上移", () => reorder(index, -1), {
            disabled: index === 0,
            quiet: true,
          }),
          button("下移", () => reorder(index, 1), {
            disabled: index === channels.length - 1,
            quiet: true,
          }),
          button(
            "删除",
            async () => {
              if (!window.confirm(`删除渠道“${channel.name}”？`)) return;
              await run(async () => {
                await api(
                  `/__backend/control/channels/${encodeURIComponent(channel.id)}`,
                  { method: "DELETE" },
                );
              }, "渠道已删除");
            },
            { danger: true, disabled: active, quiet: true },
          ),
        );
        card.append(actions);
        list.append(card);
      });
      container.append(list);

      const transferActions = element("div", "cw-form-actions");
      const importInput = element("input");
      importInput.type = "file";
      importInput.accept = "application/json,.json";
      importInput.hidden = true;
      importInput.addEventListener("change", () => {
        const file = importInput.files?.[0];
        if (!file) return;
        void run(async () => {
          const parsed = JSON.parse(await file.text()) as unknown;
          const result = await api("/__backend/control/channels/import", {
            body: JSON.stringify(parsed),
            method: "POST",
          });
          importInput.value = "";
          return `已导入 ${String(result.imported)} 个渠道`;
        });
      });
      transferActions.append(
        button(
          "导出渠道",
          () =>
            run(async () => {
              const exported = await api("/__backend/control/channels/export", {
                method: "POST",
              });
              const blob = new Blob(
                [`${JSON.stringify(exported, null, 2)}\n`],
                { type: "application/json" },
              );
              const url = URL.createObjectURL(blob);
              const link = element("a");
              link.href = url;
              link.download = `webcodex-channels-${new Date().toISOString().slice(0, 10)}.json`;
              link.click();
              window.setTimeout(() => URL.revokeObjectURL(url), 0);
              return "渠道配置已导出；文件包含 API Key，请妥善保存";
            }),
          { disabled: channels.length === 0, quiet: true },
        ),
        button("导入渠道", () => importInput.click(), { quiet: true }),
        importInput,
      );
      container.append(transferActions);

      const editing = channels.find((item) => item.id === editingChannelId);
      container.append(
        element("div", "cw-section-title", editing ? "编辑渠道" : "添加渠道"),
      );
      const form = element("form", "cw-form");
      const inputField = (
        label: string,
        placeholder: string,
        value: string,
        type = "text",
      ) => {
        const field = element("div", "cw-field");
        field.append(element("label", undefined, label));
        const input = element("input");
        input.type = type;
        input.placeholder = placeholder;
        input.value = value;
        field.append(input);
        return { field, input };
      };
      const nameField = inputField(
        "渠道名称",
        "例如：公司 API 网关",
        editing?.name ?? "",
      );
      nameField.input.required = true;
      const baseUrlField = inputField(
        "Base URL",
        "https://api.example.com/v1",
        editing?.baseUrl ?? "",
        "url",
      );
      baseUrlField.input.required = true;
      const knownModels = [
        ...new Set(
          channels.flatMap((channel) => channel.models.map(({ id }) => id)),
        ),
      ];
      const modelField = inputField(
        "模型",
        "例如：gpt-5.6",
        editing?.model ?? "",
      );
      modelField.input.required = true;
      if (knownModels.length > 0) {
        const modelSelect = element("select");
        modelSelect.setAttribute("aria-label", "从已同步模型中选择");
        const placeholder = element("option", undefined, "从已同步模型中选择…");
        placeholder.value = "";
        modelSelect.append(placeholder);
        for (const model of knownModels) {
          const option = element("option");
          option.value = model;
          option.textContent = model;
          modelSelect.append(option);
        }
        modelSelect.value = knownModels.includes(modelField.input.value)
          ? modelField.input.value
          : "";
        modelSelect.addEventListener("change", () => {
          if (modelSelect.value) {
            modelField.input.value = modelSelect.value;
          }
        });
        modelField.field.append(modelSelect);
      }
      const apiKeyField = inputField(
        editing?.hasApiKey
          ? "API Key（留空保持不变）"
          : "API Key（本地渠道可留空）",
        "sk-…",
        "",
        "password",
      );
      form.append(
        nameField.field,
        baseUrlField.field,
        modelField.field,
        apiKeyField.field,
      );

      const settingsGrid = element("div", "cw-grid");
      const presetField = element("div", "cw-field");
      presetField.append(element("label", undefined, "配置模板"));
      const presetSelect = element("select");
      for (const [value, label] of [
        ["custom", "自定义"],
        ["openai-responses", "OpenAI Responses"],
        ["openai-chat", "OpenAI Chat Completions"],
        ["anthropic", "Anthropic Messages"],
        ["ollama", "Ollama 本地兼容接口"],
      ] as const) {
        const option = element("option", undefined, label);
        option.value = value;
        presetSelect.append(option);
      }
      presetField.append(presetSelect);
      const formatField = element("div", "cw-field");
      formatField.append(element("label", undefined, "上游 API 格式"));
      const formatSelect = element("select");
      for (const [value, label] of [
        ["responses", "Responses API"],
        ["chat_completions", "Chat Completions（自动转换）"],
        ["anthropic_messages", "Anthropic Messages（自动转换）"],
      ] as const) {
        const option = element("option", undefined, label);
        option.value = value;
        option.selected = (editing?.apiFormat ?? "responses") === value;
        formatSelect.append(option);
      }
      formatField.append(formatSelect);
      const priorityField = inputField(
        "备用优先级（1–100，留空不参与）",
        "例如：10",
        editing?.failoverPriority?.toString() ?? "",
        "number",
      );
      priorityField.input.min = "1";
      priorityField.input.max = "100";
      const retriesField = inputField(
        "失败重试次数（0–10）",
        "0",
        String(editing?.requestMaxRetries ?? 0),
        "number",
      );
      retriesField.input.min = "0";
      retriesField.input.max = "10";
      retriesField.input.required = true;
      const timeoutField = inputField(
        "请求超时（秒）",
        "300",
        String((editing?.streamIdleTimeoutMs ?? 300_000) / 1_000),
        "number",
      );
      timeoutField.input.min = "5";
      timeoutField.input.max = "3600";
      timeoutField.input.required = true;
      settingsGrid.append(
        presetField,
        formatField,
        priorityField.field,
        retriesField.field,
        timeoutField.field,
      );
      form.append(settingsGrid);
      presetSelect.addEventListener("change", () => {
        switch (presetSelect.value) {
          case "openai-responses":
            baseUrlField.input.value = "https://api.openai.com/v1";
            formatSelect.value = "responses";
            break;
          case "openai-chat":
            baseUrlField.input.value = "https://api.openai.com/v1";
            formatSelect.value = "chat_completions";
            break;
          case "anthropic":
            baseUrlField.input.value = "https://api.anthropic.com/v1";
            formatSelect.value = "anthropic_messages";
            break;
          case "ollama":
            baseUrlField.input.value = "http://127.0.0.1:11434/v1";
            formatSelect.value = "chat_completions";
            break;
        }
      });

      const enabledLabel = element("label", "cw-check");
      const enabledInput = element("input");
      enabledInput.type = "checkbox";
      enabledInput.checked = editing?.enabled ?? true;
      const editingIsActive =
        editing !== undefined &&
        controlState?.active?.mode === "channel" &&
        controlState.active.profileId === editing.id;
      enabledInput.disabled = editingIsActive;
      enabledLabel.append(
        enabledInput,
        document.createTextNode(
          editingIsActive
            ? "渠道已激活，当前不能停用"
            : "允许启用及参与故障转移",
        ),
      );
      form.append(enabledLabel);

      const notesField = element("div", "cw-field");
      notesField.append(element("label", undefined, "备注"));
      const notesInput = element("textarea");
      notesInput.placeholder = "用途、额度、区域或维护说明";
      notesInput.value = editing?.notes ?? "";
      notesField.append(notesInput);
      form.append(notesField);

      const headersField = element("div", "cw-field");
      headersField.append(element("label", undefined, "自定义请求头（JSON）"));
      const headersInput = element("textarea");
      headersInput.placeholder = editing?.hasCustomHeaders
        ? "已有配置；留空保持不变，输入 {} 可清空请求头"
        : '{"X-Organization":"example"}';
      headersField.append(headersInput);
      const queryField = element("div", "cw-field");
      queryField.append(element("label", undefined, "查询参数（JSON）"));
      const queryInput = element("textarea");
      queryInput.placeholder = editing?.hasCustomHeaders
        ? "已有配置；留空保持不变，输入 {} 可清空查询参数"
        : '{"api-version":"2025-01-01"}';
      queryField.append(queryInput);
      form.append(headersField, queryField);

      const formActions = element("div", "cw-form-actions");
      const submit = button(editing ? "保存修改" : "添加渠道", () => undefined);
      submit.type = "submit";
      formActions.append(submit);
      if (editing) {
        formActions.append(
          button(
            "取消",
            () => {
              editingChannelId = null;
              render();
            },
            { quiet: true },
          ),
        );
      }
      form.append(formActions);
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        const apiKey = apiKeyField.input.value;
        const priority = priorityField.input.value.trim();
        const payload: Record<string, unknown> = {
          apiFormat: formatSelect.value,
          baseUrl: baseUrlField.input.value,
          enabled: enabledInput.checked,
          failoverPriority: priority ? Number(priority) : null,
          model: modelField.input.value,
          name: nameField.input.value,
          notes: notesInput.value,
          requestMaxRetries: Number(retriesField.input.value),
          streamIdleTimeoutMs: Number(timeoutField.input.value) * 1_000,
        };
        if (!editing || apiKey) payload.apiKey = apiKey;
        if (!editing || headersInput.value.trim()) {
          payload.headers = headersInput.value;
        }
        if (!editing || queryInput.value.trim()) {
          payload.queryParams = queryInput.value;
        }
        void run(async () => {
          const result = await api(
            editing
              ? `/__backend/control/channels/${encodeURIComponent(editing.id)}`
              : "/__backend/control/channels",
            {
              body: JSON.stringify(payload),
              method: editing ? "PUT" : "POST",
            },
          );
          editingChannelId = null;
          if (editing && result.applied === true) {
            return restartMessage(result);
          }
          return editing ? "渠道已更新" : "渠道已添加";
        });
      });
      container.append(form);

      const recentRequests = controlState?.router.recentRequests ?? [];
      const statsTitle = element("div", "cw-section-title");
      statsTitle.append(
        document.createTextNode("最近请求"),
        button(
          "清空",
          () =>
            run(async () => {
              await api("/__backend/control/router/stats/clear", {
                method: "POST",
              });
            }, "请求统计已清空"),
          { disabled: recentRequests.length === 0, quiet: true },
        ),
      );
      container.append(statsTitle);
      const stats = element("div", "cw-stats");
      if (recentRequests.length === 0) {
        stats.append(element("div", "cw-empty", "尚无渠道请求记录"));
      }
      for (const stat of recentRequests.slice(0, 10)) {
        const item = element("div", "cw-stat");
        const left = element("div");
        left.append(element("strong", undefined, stat.channelName));
        const details = [
          stat.model,
          new Date(stat.timestamp).toLocaleString(),
          stat.failedOverFrom ? "已故障转移" : "",
          stat.error,
        ].filter(Boolean);
        left.append(
          document.createTextNode(
            details.length > 0 ? ` · ${details.join(" · ")}` : "",
          ),
        );
        const tokenCount = (stat.inputTokens ?? 0) + (stat.outputTokens ?? 0);
        item.append(
          left,
          element(
            "div",
            undefined,
            `${stat.status} · ${stat.durationMs} ms${tokenCount ? ` · ${tokenCount} tokens` : ""}`,
          ),
        );
        stats.append(item);
      }
      container.append(stats);
    };

    const renderSettings = (container: HTMLElement) => {
      if (!controlState) return;
      container.append(element("div", "cw-section-title", "网络与重试"));

      const retryForm = element("form", "cw-form");
      const retryHeading = element("div", "cw-card-top");
      retryHeading.append(
        element("div", "cw-card-name", "渠道失败自动无限重试"),
        element(
          "span",
          controlState.settings.retryFailedChannelRequests
            ? "cw-badge"
            : "cw-badge warning",
          controlState.settings.retryFailedChannelRequests
            ? "已开启"
            : "未开启",
        ),
      );
      retryForm.append(retryHeading);

      const retryToggleLabel = element("label", "cw-check");
      const retryToggle = element("input");
      retryToggle.type = "checkbox";
      retryToggle.checked = controlState.settings.retryFailedChannelRequests;
      retryToggleLabel.append(
        retryToggle,
        document.createTextNode(
          "所有渠道因网络错误、408、429 或 5xx 失败时持续重试",
        ),
      );
      retryForm.append(retryToggleLabel);
      retryForm.append(
        element(
          "div",
          "cw-note",
          "默认开启。重试会逐步延长间隔，直到请求成功、关闭此设置，或在对话中手动停止。401、403 等不可重试错误会立即返回。少数网关可能已处理请求后才返回 5xx，因此存在重复执行风险。",
        ),
      );
      const retryActions = element("div", "cw-form-actions");
      const saveRetry = button("保存重试设置", () => undefined);
      saveRetry.type = "submit";
      retryActions.append(saveRetry);
      retryForm.append(retryActions);
      retryForm.addEventListener("submit", (event) => {
        event.preventDefault();
        const enabled = retryToggle.checked;
        void run(async () => {
          const result = await api(
            "/__backend/control/settings/channel-infinite-retry",
            {
              body: JSON.stringify({ enabled }),
              method: "POST",
            },
          );
          return result.applied === true
            ? enabled
              ? "渠道失败无限重试已开启。"
              : "渠道失败无限重试已关闭。"
            : "重试设置没有变化。";
        });
      });
      container.append(retryForm);

      container.append(element("div", "cw-section-title", "任务与历史"));

      const form = element("form", "cw-form");
      const heading = element("div", "cw-card-top");
      heading.append(element("div", "cw-card-name", "所有账号统一共享任务"));
      heading.append(
        element(
          "span",
          "cw-badge",
          controlState.settings.shareAccountTasks ? "已开启" : "未开启",
        ),
      );
      form.append(heading);

      const toggleLabel = element("label", "cw-check");
      const toggle = element("input");
      toggle.type = "checkbox";
      toggle.checked = controlState.settings.shareAccountTasks;
      toggleLabel.append(
        toggle,
        document.createTextNode("让所有账号使用同一个任务列表和任务数据库"),
      );
      form.append(toggleLabel);

      const sharedStateOwner = controlState.accounts.find(
        (account) => account.id === controlState?.settings.sharedAccountStateId,
      );
      const prospectiveOwner =
        sharedStateOwner ??
        (controlState.active?.mode === "account"
          ? controlState.accounts.find(
              (account) => account.id === controlState?.active?.profileId,
            )
          : controlState.accounts[0]);
      form.append(
        element(
          "div",
          "cw-meta",
          controlState.settings.shareAccountTasks
            ? `当前共享任务库：${sharedStateOwner?.name ?? "独立共享存储"}`
            : prospectiveOwner
              ? `首次开启将使用“${prospectiveOwner.name}”现有的任务库。`
              : "首次开启时会创建一个空的共享任务库。",
        ),
      );
      form.append(
        element(
          "div",
          "cw-note",
          "开启后，各账号原有的旧任务不会自动合并；以后新建和继续的任务会统一显示。账号登录凭据仍各自隔离，渠道模式的任务也不受影响。",
        ),
      );

      const actions = element("div", "cw-form-actions");
      const save = button("保存设置", () => undefined);
      save.type = "submit";
      actions.append(save);
      form.append(actions);
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        const enabled = toggle.checked;
        void run(async () => {
          const result = await api(
            "/__backend/control/settings/account-task-sharing",
            {
              body: JSON.stringify({ enabled }),
              method: "POST",
            },
          );
          if (result.applied === true) {
            return result.restarting === true
              ? "设置已保存，Codex 后端正在重新连接。"
              : "设置已保存；自动重连失败，请重启 webcodex。";
          }
          return enabled ? "账号任务共享已开启。" : "账号任务共享已关闭。";
        });
      });
      container.append(form);

      container.append(element("div", "cw-section-title", "系统提示词"));
      const promptForm = element("form", "cw-form");
      const promptHeading = element("div", "cw-card-top");
      promptHeading.append(
        element("div", "cw-card-name", "长期系统提示词"),
        element(
          "span",
          controlState.settings.systemPrompt ? "cw-badge" : "cw-badge warning",
          controlState.settings.systemPrompt ? "已启用" : "未启用",
        ),
      );
      promptForm.append(promptHeading);

      const promptField = element("div", "cw-field");
      promptField.append(
        element("label", undefined, "每次 Codex 会话自动附加的长期指令"),
      );
      const promptInput = element("textarea");
      promptInput.placeholder =
        "例如：始终使用中文回答；修改代码后运行相关测试；不要提交包含密钥的文件。";
      promptInput.value = controlState.settings.systemPrompt;
      promptInput.style.minHeight = "180px";
      promptField.append(promptInput);
      promptForm.append(promptField);

      const promptCount = element("div", "cw-meta");
      promptForm.append(promptCount);
      promptForm.append(
        element(
          "div",
          "cw-note",
          "以 Codex developer instructions 追加，不替换内置安全与工具指令。该配置对默认登录、所有账号和所有渠道全局生效；请勿填写密码、Token 或 API Key。",
        ),
      );

      const saveSystemPrompt = async (systemPrompt: string) => {
        const result = await api("/__backend/control/settings/system-prompt", {
          body: JSON.stringify({ systemPrompt }),
          method: "POST",
        });
        if (result.applied === true) {
          return result.restarting === true
            ? "系统提示词已保存，Codex 后端正在重新连接。"
            : "系统提示词已保存；自动重连失败，请重启 webcodex。";
        }
        return systemPrompt.trim()
          ? "系统提示词没有变化。"
          : "系统提示词已停用。";
      };
      const promptActions = element("div", "cw-form-actions");
      const savePrompt = button("保存系统提示词", () => undefined);
      savePrompt.type = "submit";
      const clearPrompt = button(
        "清空并停用",
        () => {
          promptInput.value = "";
          updatePromptState();
          return run(() => saveSystemPrompt(""));
        },
        { quiet: true },
      );
      const updatePromptState = () => {
        promptCount.textContent = `${promptInput.value.length.toLocaleString()} 字符`;
        clearPrompt.disabled = !promptInput.value.trim();
      };
      promptInput.addEventListener("input", updatePromptState);
      updatePromptState();
      promptActions.append(savePrompt, clearPrompt);
      promptForm.append(promptActions);
      promptForm.addEventListener("submit", (event) => {
        event.preventDefault();
        void run(() => saveSystemPrompt(promptInput.value));
      });
      container.append(promptForm);
    };

    const render = () => {
      if (!controlState) return;
      content.replaceChildren();
      const status = element("div", "cw-status");
      const statusText = element("div", "cw-status-text");
      statusText.append(element("div", "cw-status-label", "当前连接"));
      let activeLabel = "使用服务器默认 Codex 登录";
      if (controlState.active?.mode === "account") {
        activeLabel = `账号：${controlState.accounts.find((item) => item.id === controlState!.active!.profileId)?.name ?? "未知"}`;
      } else if (controlState.active?.mode === "channel") {
        activeLabel = `渠道：${controlState.channels.find((item) => item.id === controlState!.active!.profileId)?.name ?? "未知"}`;
      }
      statusText.append(element("div", "cw-status-value", activeLabel));
      status.append(statusText);
      if (controlState.active) {
        status.append(
          button(
            "停用",
            () =>
              run(async () => {
                const result = await api("/__backend/control/disable", {
                  method: "POST",
                });
                return restartMessage(result);
              }),
            { quiet: true },
          ),
        );
      }
      content.append(status);

      const tabs = element("div", "cw-tabs");
      for (const [mode, label] of [
        ["account", "多账号"],
        ["channel", "渠道切换"],
        ["settings", "设置"],
      ] as const) {
        const tab = element(
          "button",
          `cw-tab${activeTab === mode ? " active" : ""}`,
          label,
        );
        tab.type = "button";
        tab.addEventListener("click", () => {
          activeTab = mode;
          render();
        });
        tabs.append(tab);
      }
      content.append(tabs);
      content.append(
        element(
          "div",
          "cw-note",
          activeTab === "settings"
            ? "这里的设置对整台服务器生效，所有已登录浏览器共用。"
            : "这是服务器级切换：所有浏览器共用一个激活项。启用账号会自动停用渠道，启用渠道也会自动停用账号；两套凭据分别存储，不会互相覆盖。",
        ),
      );
      const message = element("div", "cw-message", panelMessage.text);
      message.setAttribute("role", "status");
      message.setAttribute("aria-live", "polite");
      message.classList.toggle("error", panelMessage.error);
      content.append(message);
      try {
        if (activeTab === "account") renderAccounts(content);
        else if (activeTab === "channel") renderChannels(content);
        else renderSettings(content);
      } catch (error) {
        console.error("[webcodex] connection panel render failed", error);
        content.append(
          element(
            "div",
            "cw-message error",
            `连接管理界面渲染失败：${
              error instanceof Error ? error.message : String(error)
            }。请刷新页面；若仍出现，请重新构建浏览器和服务器产物。`,
          ),
        );
      }

      const footer = element("div", "cw-footer");
      footer.append(
        button("刷新", () => run(async () => undefined, "状态已刷新"), {
          quiet: true,
        }),
        button(
          "退出 Web GUI",
          async () => {
            try {
              await api("/__auth/logout", { method: "POST" });
              window.location.reload();
            } catch (error) {
              showMessage(
                error instanceof Error ? error.message : String(error),
                true,
              );
            }
          },
          { danger: true, quiet: true },
        ),
      );
      content.append(footer);
    };

    const open = async () => {
      if (!overlay.classList.contains("open")) {
        lastPanelFocus =
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;
      }
      overlay.classList.add("open");
      overlay.setAttribute("aria-hidden", "false");
      launcher.setAttribute("aria-expanded", "true");
      document.documentElement.classList.add("webcodex-control-open");
      window.requestAnimationFrame(() => {
        closeButton.focus({ preventScroll: true });
      });
      try {
        await loadState();
        render();
      } catch (error) {
        content.replaceChildren(
          element(
            "div",
            "cw-message error",
            error instanceof Error ? error.message : String(error),
          ),
        );
      }
    };
    const close = () => {
      if (!overlay.classList.contains("open")) return;
      overlay.classList.remove("open");
      overlay.setAttribute("aria-hidden", "true");
      launcher.setAttribute("aria-expanded", "false");
      document.documentElement.classList.remove("webcodex-control-open");
      const focusTarget =
        lastPanelFocus?.isConnected === true ? lastPanelFocus : launcher;
      lastPanelFocus = null;
      focusTarget.focus({ preventScroll: true });
    };
    launcher.addEventListener("click", (event) => {
      if (suppressLauncherClick) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (mobileLauncherMedia.matches && launcherCollapsed) {
        setLauncherCollapsed(false);
        return;
      }
      if (
        mobileLauncherMedia.matches &&
        event.target instanceof Node &&
        mobileToggle.contains(event.target)
      ) {
        setLauncherCollapsed(true);
        return;
      }
      void open();
    });
    closeButton.addEventListener("click", close);
    overlay.addEventListener("click", (event) => {
      if (event.target === overlay) close();
    });
    window.addEventListener("keydown", (event) => {
      if (event.key === "Escape") close();
    });

    void loadState().then(() =>
      dot.classList.toggle("active", Boolean(controlState?.active)),
    );
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mount, { once: true });
  } else {
    mount();
  }
}
