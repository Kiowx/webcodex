import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

const PACKAGE_NAME = "better-sqlite3";
const REPAIR_ATTEMPTED_ENV = "CODEX_WEB_NATIVE_REPAIR_ATTEMPTED";
const AUTO_REPAIR_ENV = "CODEX_WEB_AUTO_REPAIR_NATIVE";
const FALLBACK_VERSION = "12.9.0";

type DatabaseHandle = {
  close: () => void;
};

type DatabaseConstructor = new (filename: string) => DatabaseHandle;

type RepairLogger = Pick<Console, "log" | "warn">;

type EnsureNativeDependencyOptions = {
  environment?: NodeJS.ProcessEnv;
  logger?: RepairLogger;
  projectRoot?: string;
  removePackage?: () => Promise<void>;
  runNpm?: (args: string[]) => Promise<void>;
  verify?: () => void;
  version?: string;
};

function errorDetails(error: unknown): string {
  const details: string[] = [];
  const visited = new Set<unknown>();
  let current: unknown = error;

  for (let depth = 0; current && depth < 6; depth += 1) {
    if (visited.has(current)) {
      break;
    }
    visited.add(current);

    if (current instanceof Error) {
      details.push(current.stack ?? current.message);
      const extended = current as Error & {
        cause?: unknown;
        code?: unknown;
        originalError?: unknown;
      };
      if (extended.code !== undefined) {
        details.push(String(extended.code));
      }
      current = extended.cause ?? extended.originalError;
      continue;
    }

    details.push(String(current));
    break;
  }

  return details.join("\n");
}

export function isRepairableBetterSqlite3Error(error: unknown): boolean {
  const details = errorDetails(error);
  if (!/better[-_]sqlite3|better_sqlite3\.node/i.test(details)) {
    return false;
  }

  return [
    /invalid elf header/i,
    /wrong elf class/i,
    /not a valid win32 application/i,
    /not a valid mach-o/i,
    /incompatible architecture/i,
    /wrong architecture/i,
    /file too short/i,
    /undefined symbol/i,
    /node_module_version/i,
    /compiled against a different node\.js version/i,
    /err_dlopen_failed/i,
    /could not locate the bindings file/i,
    /cannot find module ['"]better-sqlite3/i,
  ].some((pattern) => pattern.test(details));
}

function autoRepairEnabled(environment: NodeJS.ProcessEnv): boolean {
  const configured = environment[AUTO_REPAIR_ENV]?.trim().toLowerCase();
  return !["0", "false", "no", "off"].includes(configured ?? "");
}

function verifyBetterSqlite3(): void {
  const Database = require(PACKAGE_NAME) as DatabaseConstructor;
  const database = new Database(":memory:");
  database.close();
}

function validPackageVersion(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value)
  );
}

async function installedPackageVersion(packageDirectory: string) {
  try {
    const manifest = JSON.parse(
      await fs.readFile(path.join(packageDirectory, "package.json"), "utf8"),
    ) as { version?: unknown };
    if (validPackageVersion(manifest.version)) {
      return manifest.version;
    }
  } catch {
    // Fall through to the lockfile or the version bundled with this release.
  }
  return null;
}

async function lockedPackageVersion(projectRoot: string) {
  try {
    const lockfile = JSON.parse(
      await fs.readFile(path.join(projectRoot, "package-lock.json"), "utf8"),
    ) as {
      packages?: Record<string, { version?: unknown }>;
    };
    const version =
      lockfile.packages?.[`node_modules/${PACKAGE_NAME}`]?.version;
    if (validPackageVersion(version)) {
      return version;
    }
  } catch {
    // Runtime npm packages do not necessarily include package-lock.json.
  }
  return null;
}

function clearPackageRequireCache(packageDirectory: string): void {
  const normalizedDirectory = path.resolve(packageDirectory);
  const prefix = `${normalizedDirectory}${path.sep}`;
  for (const cachedPath of Object.keys(require.cache)) {
    const normalizedCachedPath = path.resolve(cachedPath);
    if (
      normalizedCachedPath === normalizedDirectory ||
      normalizedCachedPath.startsWith(prefix)
    ) {
      delete require.cache[cachedPath];
    }
  }
}

function npmInvocation(environment: NodeJS.ProcessEnv): {
  args: string[];
  command: string;
} {
  const npmExecPath = environment.npm_execpath?.trim();
  if (npmExecPath && existsSync(npmExecPath)) {
    return {
      command: process.execPath,
      args: [npmExecPath],
    };
  }

  return {
    command: process.platform === "win32" ? "npm.cmd" : "npm",
    args: [],
  };
}

async function runNpmCommand(
  args: string[],
  projectRoot: string,
  environment: NodeJS.ProcessEnv,
): Promise<void> {
  const invocation = npmInvocation(environment);
  const childEnvironment = { ...environment };
  delete childEnvironment.npm_config_ignore_scripts;
  delete childEnvironment.NPM_CONFIG_IGNORE_SCRIPTS;

  await new Promise<void>((resolve, reject) => {
    const child = spawn(invocation.command, [...invocation.args, ...args], {
      cwd: projectRoot,
      env: childEnvironment,
      stdio: "inherit",
      windowsHide: true,
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(
        new Error(
          `npm ${args.join(" ")} failed with ${
            signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`
          }`,
        ),
      );
    });
  });
}

export async function ensureBetterSqlite3Native(
  options: EnsureNativeDependencyOptions = {},
): Promise<{ repaired: boolean }> {
  const environment = options.environment ?? process.env;
  const logger = options.logger ?? console;
  const projectRoot = options.projectRoot ?? path.resolve(__dirname, "../..");
  const packageDirectory = path.join(projectRoot, "node_modules", PACKAGE_NAME);
  const verify = options.verify ?? verifyBetterSqlite3;

  try {
    verify();
    return { repaired: false };
  } catch (error) {
    if (
      !isRepairableBetterSqlite3Error(error) ||
      !autoRepairEnabled(environment)
    ) {
      throw error;
    }
    if (environment[REPAIR_ATTEMPTED_ENV] === "1") {
      throw new Error(
        `Automatic ${PACKAGE_NAME} repair was already attempted, but the native module is still unusable: ${errorDetails(error)}`,
      );
    }

    environment[REPAIR_ATTEMPTED_ENV] = "1";
    logger.warn(
      `[webcodex] detected an incompatible ${PACKAGE_NAME} native module; forcing a platform-local reinstall`,
    );

    const version =
      options.version ??
      (await installedPackageVersion(packageDirectory)) ??
      (await lockedPackageVersion(projectRoot)) ??
      FALLBACK_VERSION;
    const runNpm =
      options.runNpm ??
      ((args: string[]) => runNpmCommand(args, projectRoot, environment));

    try {
      if (options.removePackage) {
        await options.removePackage();
      } else {
        await fs.rm(packageDirectory, { recursive: true, force: true });
      }
      await runNpm([
        "install",
        "--no-save",
        "--package-lock=false",
        "--ignore-scripts",
        "--force",
        "--no-audit",
        "--no-fund",
        `${PACKAGE_NAME}@${version}`,
      ]);
      await runNpm(["rebuild", PACKAGE_NAME, "--foreground-scripts"]);
      clearPackageRequireCache(packageDirectory);
      verify();
    } catch (repairError) {
      throw new Error(
        [
          `Automatic ${PACKAGE_NAME} repair failed.`,
          "Install Python 3, make and a C++ compiler, ensure npm registry access and free disk space, then restart WebCodex.",
          errorDetails(repairError),
        ].join(" "),
      );
    }

    logger.log(
      `[webcodex] ${PACKAGE_NAME} was reinstalled successfully for ${process.platform}/${process.arch}`,
    );
    return { repaired: true };
  }
}
