import {
  AuthProvidersManageScope,
  DEFAULT_SERVER_SETTINGS,
  requiredScopesForServerSettingsPatch,
  EnvironmentId,
  ProviderDriverKind,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import {
  collectLimitAccounts,
  collectLimitPools,
  hasProviderUsageLimits,
} from "@t3tools/shared/usageLimits";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { parseOpenCodexAccounts, readOpenCodexAccounts } from "./openCodex.ts";

const checkedAt = "2026-12-01T00:00:00.000Z";
const account = {
  provider: "openai",
  id: "personal",
  label: "Personal",
  email: "demo@example.test",
};
const read = (accounts: unknown[]) =>
  parseOpenCodexAccounts(JSON.stringify({ accounts }), checkedAt);

describe("OpenCodex account list", () => {
  it("projects account identity, used percentages and normalized reset clocks", () => {
    const [result] = read([
      {
        ...account,
        unexpectedField: "omit",
        quota: {
          shortPercent: 0,
          shortWindowSeconds: 18000,
          shortResetAt: 1800000000,
          weeklyPercent: 100,
          weeklyResetAt: 1800000000000,
          monthlyPercent: 27,
          customWindows: [{ label: "Review", percent: 12 }],
          resetCredits: 0,
        },
      },
    ]);
    expect(result).toMatchObject({
      id: "personal",
      label: "Personal",
      email: account.email,
      usageLimits: {
        checkedAt,
        resetCredits: { availableCount: 0 },
        windows: [
          {
            kind: "session",
            label: "5h",
            usedPercent: 0,
            windowDurationMins: 300,
            resetsAt: "2027-01-15T08:00:00.000Z",
          },
          { kind: "weekly", usedPercent: 100, resetsAt: "2027-01-15T08:00:00.000Z" },
          { kind: "monthly", usedPercent: 27, resetsAt: undefined },
          { kind: "other", label: "Review", usedPercent: 12 },
        ],
      },
    });
    expect(result).not.toHaveProperty("unexpectedField");
  });

  it("distinguishes missing readings from full or exhausted quota", () => {
    const [result] = read([
      { ...account, quota: { shortPercent: null, weeklyPercent: 101, monthlyPercent: "0" } },
    ]);
    expect(result?.usageLimits.windows).toEqual([]);
    expect(result?.usageLimits.unavailable?.reason).toBe("probeFailed");
    expect(result?.usageLimits.resetCredits).toBeUndefined();
  });

  it("rejects malformed lists and ambiguous accounts", () => {
    expect(() => parseOpenCodexAccounts("{}", checkedAt)).toThrow();
    expect(() => read([account, account])).toThrow();
    expect(() => read([{ ...account, provider: "other" }])).toThrow();
  });
});

it("reads missing balances independently with passive account commands", async () => {
  const ids = ["__main__", "broken", "work", "-invalid", "listed", "malformed"];
  const commands: string[][] = [];
  const accounts = await readOpenCodexAccounts(
    checkedAt,
    new AbortController().signal,
    async (args) => {
      commands.push(args);
      if (args[1] === "list") {
        return JSON.stringify({
          accounts: ids.map((id) => ({
            ...account,
            id,
            quota: { weeklyPercent: 25, resetCredits: id === "listed" ? 2 : undefined },
          })),
        });
      }
      if (args[2] === "broken") throw new Error("offline");
      if (args[2] === "malformed") return '{"available_count":-1}';
      return JSON.stringify({
        available_count: args[2] === "main" ? 3 : 0,
        total_earned_count: 10,
      });
    },
  );
  expect(commands[0]).toEqual(["account", "list", "openai", "--quota", "--json"]);
  expect(commands.slice(1).sort()).toEqual(
    ["broken", "main", "malformed", "work"].map((id) => ["account", "reset-credits", id, "--json"]),
  );
  expect(accounts.map((row) => row.usageLimits.resetCredits?.availableCount)).toEqual([
    3,
    undefined,
    0,
    undefined,
    2,
    undefined,
  ]);
  expect(accounts.map((row) => row.usageLimits.windows[0]?.usedPercent)).toEqual(ids.map(() => 25));
});

it("cancels active balance reads and skips queued accounts on interruption", async () => {
  const controller = new AbortController();
  const started: string[] = [];
  const result = readOpenCodexAccounts(checkedAt, controller.signal, async (args, signal) => {
    if (args[1] === "list") {
      return JSON.stringify({
        accounts: ["one", "two", "three"].map((id) => ({ ...account, id })),
      });
    }
    started.push(args[2]!);
    queueMicrotask(() => controller.abort());
    return new Promise<string>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(started).toEqual(["one", "two"]);
});

it("keeps accounts with identical masked emails separate in native pools", () => {
  const rows = read([
    { ...account, email: "a***@example.test", quota: { weeklyPercent: 100 } },
    {
      ...account,
      id: "second",
      label: "Work",
      email: "a***@example.test",
      quota: { weeklyPercent: 0, shortPercent: 25 },
    },
  ]);
  const source = Schema.decodeUnknownSync(UsageLimitSourceSnapshot)({
    kind: "opencodex",
    label: "OpenCodex",
    id: "opencodex",
    checkedAt,
    accounts: rows,
  });
  const presentations = new Map([
    [
      EnvironmentId.make("local"),
      {
        entry: { target: { label: "Local" } },
        serverConfig: { providers: [], usageLimitSources: [source] },
      },
    ],
  ]);
  const accounts = collectLimitAccounts(presentations);
  expect(accounts.map((row) => row.displayName)).toEqual(["Personal", "Work"]);
  expect(accounts.every((row) => row.redeem === null)).toBe(true);
  const [pool] = collectLimitPools(accounts, Date.parse(checkedAt));
  expect(pool?.windows.map((w) => [w.kind, w.remainingPercent])).toEqual([
    ["session", 75],
    ["weekly", 50],
  ]);
  expect(pool?.windows[0]?.columns.filter((column) => column.window === null)).toHaveLength(1);
  expect(hasProviderUsageLimits(ProviderDriverKind.make("codex"), [], [source])).toBe(false);
});

it("requires provider management permission to opt in or opt out", () => {
  expect(DEFAULT_SERVER_SETTINGS.openCodexUsageEnabled).toBe(false);
  for (const openCodexUsageEnabled of [true, false]) {
    expect(requiredScopesForServerSettingsPatch({ openCodexUsageEnabled })).toEqual([
      AuthProvidersManageScope,
    ]);
  }
});
