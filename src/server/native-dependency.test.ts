import assert from "node:assert/strict";
import test from "node:test";
import {
  ensureBetterSqlite3Native,
  isRepairableBetterSqlite3Error,
} from "./native-dependency";

test("recognizes a better-sqlite3 binary copied from another platform", () => {
  assert.equal(
    isRepairableBetterSqlite3Error(
      new Error(
        "/root/webcodex/node_modules/better-sqlite3/build/Release/better_sqlite3.node: invalid ELF header",
      ),
    ),
    true,
  );
  assert.equal(
    isRepairableBetterSqlite3Error(
      new Error(
        "better_sqlite3.node is not a valid Win32 application (ERR_DLOPEN_FAILED)",
      ),
    ),
    true,
  );
});

test("does not repair unrelated startup failures", () => {
  assert.equal(
    isRepairableBetterSqlite3Error(new Error("address already in use")),
    false,
  );
  assert.equal(
    isRepairableBetterSqlite3Error(
      new Error("another_native_module.node: invalid ELF header"),
    ),
    false,
  );
});

test("forces one package-only reinstall and verifies the repaired module", async () => {
  const environment: NodeJS.ProcessEnv = {};
  const npmCalls: string[][] = [];
  let verifyCount = 0;
  let removed = false;

  const result = await ensureBetterSqlite3Native({
    environment,
    logger: {
      log: () => undefined,
      warn: () => undefined,
    },
    removePackage: async () => {
      removed = true;
    },
    runNpm: async (args) => {
      npmCalls.push(args);
    },
    verify: () => {
      verifyCount += 1;
      if (verifyCount === 1) {
        throw new Error(
          "/root/webcodex/node_modules/better-sqlite3/build/Release/better_sqlite3.node: invalid ELF header",
        );
      }
    },
    version: "12.9.0",
  });

  assert.deepEqual(result, { repaired: true });
  assert.equal(removed, true);
  assert.equal(environment.CODEX_WEB_NATIVE_REPAIR_ATTEMPTED, "1");
  assert.equal(verifyCount, 2);
  assert.deepEqual(npmCalls, [
    [
      "install",
      "--no-save",
      "--package-lock=false",
      "--ignore-scripts",
      "--force",
      "--no-audit",
      "--no-fund",
      "better-sqlite3@12.9.0",
    ],
    ["rebuild", "better-sqlite3", "--foreground-scripts"],
  ]);
});

test("supports disabling automatic native dependency repair", async () => {
  const originalError = new Error("better_sqlite3.node: invalid ELF header");

  await assert.rejects(
    ensureBetterSqlite3Native({
      environment: {
        CODEX_WEB_AUTO_REPAIR_NATIVE: "0",
      },
      verify: () => {
        throw originalError;
      },
    }),
    (error) => error === originalError,
  );
});
