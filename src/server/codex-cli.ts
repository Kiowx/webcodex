import fs from "node:fs";
import path from "node:path";

type CliEnvironment = Record<string, string | undefined>;

type CodexCliProbe = (
  candidatePath: string,
  platform: NodeJS.Platform,
) => string | null;

export type CodexCliResolution = {
  path: string;
  source: "configured" | "path" | "resources" | "vscode-extension";
};

export type CodexCliResolutionOptions = {
  architecture?: NodeJS.Architecture;
  environment?: CliEnvironment;
  platform?: NodeJS.Platform;
  probe?: CodexCliProbe;
  resourcesPath?: string;
  vscodeExtensionDirectories?: string[];
};

function readEnvironmentVariable(
  environment: CliEnvironment,
  name: string,
): string | undefined {
  const directValue = environment[name];
  if (directValue !== undefined) {
    return directValue;
  }

  const normalizedName = name.toUpperCase();
  for (const [candidateName, value] of Object.entries(environment)) {
    if (candidateName.toUpperCase() === normalizedName) {
      return value;
    }
  }
  return undefined;
}

function defaultProbe(
  candidatePath: string,
  platform: NodeJS.Platform,
): string | null {
  try {
    if (!fs.statSync(candidatePath).isFile()) {
      return null;
    }
    if (platform !== "win32") {
      fs.accessSync(candidatePath, fs.constants.X_OK);
    }
    return fs.realpathSync.native(candidatePath);
  } catch {
    return null;
  }
}

function executableNames(platform: NodeJS.Platform): string[] {
  if (platform !== "win32") {
    return ["codex"];
  }
  // child_process.spawn(..., { shell: false }) cannot reliably execute .cmd
  // or .bat shims. Codex ships a native .exe on Windows.
  return ["codex.exe"];
}

function normalizedPathEntry(rawEntry: string): string | null {
  const trimmed = rawEntry.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    const unquoted = trimmed.slice(1, -1).trim();
    return unquoted || null;
  }
  return trimmed;
}

function resolveCandidates(
  candidates: string[],
  platform: NodeJS.Platform,
  probe: CodexCliProbe,
): string | null {
  for (const candidate of candidates) {
    const resolved = probe(candidate, platform);
    if (resolved) {
      return resolved;
    }
  }
  return null;
}

function vscodeExtensionRoots(
  environment: CliEnvironment,
  platform: NodeJS.Platform,
): string[] {
  const homeDirectory =
    readEnvironmentVariable(
      environment,
      platform === "win32" ? "USERPROFILE" : "HOME",
    )?.trim() || null;
  if (!homeDirectory) {
    return [];
  }

  const pathApi = platform === "win32" ? path.win32 : path.posix;
  return [
    pathApi.join(homeDirectory, ".vscode", "extensions"),
    pathApi.join(homeDirectory, ".vscode-insiders", "extensions"),
  ];
}

function discoverVSCodeExtensionDirectories(
  environment: CliEnvironment,
  platform: NodeJS.Platform,
): string[] {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const discovered: Array<{ path: string; modifiedAt: number }> = [];

  for (const root of vscodeExtensionRoots(environment, platform)) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (
        !entry.isDirectory() ||
        !entry.name.toLowerCase().startsWith("openai.chatgpt-")
      ) {
        continue;
      }
      const extensionDirectory = pathApi.join(root, entry.name);
      let modifiedAt = 0;
      try {
        modifiedAt = fs.statSync(extensionDirectory).mtimeMs;
      } catch {
        // The executable probe below remains the source of truth.
      }
      discovered.push({ path: extensionDirectory, modifiedAt });
    }
  }

  return discovered
    .sort((left, right) => right.modifiedAt - left.modifiedAt)
    .map((entry) => entry.path);
}

function vscodePlatformDirectory(
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
): string | null {
  const architectureName =
    architecture === "x64"
      ? "x86_64"
      : architecture === "arm64"
        ? "aarch64"
        : null;
  if (!architectureName) {
    return null;
  }

  if (platform === "win32") {
    return `windows-${architectureName}`;
  }
  if (platform === "darwin") {
    return `darwin-${architectureName}`;
  }
  if (platform === "linux") {
    return `linux-${architectureName}`;
  }
  return null;
}

function findCodexCliInVSCodeExtensions(
  options: CodexCliResolutionOptions,
): string | null {
  const environment = options.environment ?? process.env;
  const platform = options.platform ?? process.platform;
  const architecture = options.architecture ?? process.arch;
  const probe = options.probe ?? defaultProbe;
  const platformDirectory = vscodePlatformDirectory(platform, architecture);
  if (!platformDirectory) {
    return null;
  }

  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const names = executableNames(platform);
  const extensionDirectories =
    options.vscodeExtensionDirectories ??
    discoverVSCodeExtensionDirectories(environment, platform);
  const candidates = extensionDirectories.flatMap((extensionDirectory) =>
    names.map((name) =>
      pathApi.join(extensionDirectory, "bin", platformDirectory, name),
    ),
  );
  return resolveCandidates(candidates, platform, probe);
}

export function findCodexCliOnPath(
  options: CodexCliResolutionOptions = {},
): string | null {
  const environment = options.environment ?? process.env;
  const platform = options.platform ?? process.platform;
  const probe = options.probe ?? defaultProbe;
  const pathValue = readEnvironmentVariable(environment, "PATH");
  if (!pathValue) {
    return null;
  }

  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const delimiter = platform === "win32" ? ";" : ":";
  const names = executableNames(platform);
  for (const rawEntry of pathValue.split(delimiter)) {
    const entry = normalizedPathEntry(rawEntry);
    if (!entry || !pathApi.isAbsolute(entry)) {
      continue;
    }
    const resolved = resolveCandidates(
      names.map((name) => pathApi.join(entry, name)),
      platform,
      probe,
    );
    if (resolved) {
      return resolved;
    }
  }
  return null;
}

function configuredCommandCandidates(
  configuredPath: string,
  environment: CliEnvironment,
  platform: NodeJS.Platform,
): string[] {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const isPath =
    pathApi.isAbsolute(configuredPath) ||
    configuredPath.includes("/") ||
    configuredPath.includes("\\") ||
    (platform === "win32" && /^[a-zA-Z]:/.test(configuredPath));
  if (isPath) {
    if (
      platform === "win32" &&
      pathApi.extname(configuredPath).toLowerCase() !== ".exe"
    ) {
      return [];
    }
    return [pathApi.resolve(configuredPath)];
  }

  if (
    platform === "win32" &&
    pathApi.extname(configuredPath).toLowerCase() &&
    pathApi.extname(configuredPath).toLowerCase() !== ".exe"
  ) {
    return [];
  }

  const pathValue = readEnvironmentVariable(environment, "PATH");
  if (!pathValue) {
    return [];
  }
  const delimiter = platform === "win32" ? ";" : ":";
  const commandNames =
    platform === "win32" && !configuredPath.toLowerCase().endsWith(".exe")
      ? [`${configuredPath}.exe`]
      : [configuredPath];
  const candidates: string[] = [];
  for (const rawEntry of pathValue.split(delimiter)) {
    const entry = normalizedPathEntry(rawEntry);
    if (!entry || !pathApi.isAbsolute(entry)) {
      continue;
    }
    candidates.push(...commandNames.map((name) => pathApi.join(entry, name)));
  }
  return candidates;
}

export function ensureCodexCliPath(
  options: CodexCliResolutionOptions = {},
): CodexCliResolution | null {
  const environment = options.environment ?? process.env;
  const platform = options.platform ?? process.platform;
  const probe = options.probe ?? defaultProbe;
  const configuredPath = readEnvironmentVariable(
    environment,
    "CODEX_CLI_PATH",
  )?.trim();
  if (configuredPath) {
    const resolvedConfiguredPath = resolveCandidates(
      configuredCommandCandidates(configuredPath, environment, platform),
      platform,
      probe,
    );
    if (!resolvedConfiguredPath) {
      return null;
    }
    environment.CODEX_CLI_PATH = resolvedConfiguredPath;
    return {
      path: resolvedConfiguredPath,
      source: "configured",
    };
  }

  const names = executableNames(platform);
  if (options.resourcesPath) {
    const pathApi = platform === "win32" ? path.win32 : path.posix;
    const resourceCandidates = names.flatMap((name) => [
      pathApi.join(options.resourcesPath!, name),
      pathApi.join(options.resourcesPath!, "bin", name),
      pathApi.join(options.resourcesPath!, "app.asar.unpacked", name),
    ]);
    const resourcePath = resolveCandidates(resourceCandidates, platform, probe);
    if (resourcePath) {
      environment.CODEX_CLI_PATH = resourcePath;
      return {
        path: resourcePath,
        source: "resources",
      };
    }
  }

  const pathResult = findCodexCliOnPath({
    environment,
    platform,
    probe,
  });
  if (pathResult) {
    environment.CODEX_CLI_PATH = pathResult;
    return {
      path: pathResult,
      source: "path",
    };
  }

  const vscodeExtensionResult = findCodexCliInVSCodeExtensions({
    ...options,
    environment,
    platform,
    probe,
  });
  if (!vscodeExtensionResult) {
    return null;
  }

  environment.CODEX_CLI_PATH = vscodeExtensionResult;
  return {
    path: vscodeExtensionResult,
    source: "vscode-extension",
  };
}
