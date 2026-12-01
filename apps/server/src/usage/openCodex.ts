import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  ProviderDriverKind,
  type ServerProviderUsageWindow,
  type UsageLimitSourceAccount,
} from "@t3tools/contracts";

const execute = promisify(execFile);

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function text(value: unknown) {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

function resetCredits(count: unknown) {
  return typeof count === "number" && Number.isSafeInteger(count) && count >= 0
    ? { availableCount: count }
    : undefined;
}

function resetTime(value: unknown) {
  if (typeof value !== "number" || value <= 0) return undefined;
  // OpenCodex stores both WHAM seconds and epoch milliseconds.
  const date = new Date(value < 10_000_000_000 ? value * 1000 : value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function quotaWindows(quota: Record<string, unknown>) {
  const windows: ServerProviderUsageWindow[] = [];
  function add(
    id: string,
    kind: ServerProviderUsageWindow["kind"],
    label: string,
    usedPercent: unknown,
    reset: unknown,
    windowDurationMins?: number,
  ) {
    if (
      typeof usedPercent !== "number" ||
      !Number.isFinite(usedPercent) ||
      usedPercent < 0 ||
      usedPercent > 100
    )
      return;
    windows.push({ id, kind, label, usedPercent, resetsAt: resetTime(reset), windowDurationMins });
  }

  const seconds = quota.shortWindowSeconds;
  const minutes =
    typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds > 0
      ? Math.round(seconds / 60)
      : undefined;
  const shortLabel = minutes
    ? minutes % 60 === 0
      ? `${minutes / 60}h`
      : `${minutes}m`
    : "Session";
  add("short", "session", shortLabel, quota.shortPercent, quota.shortResetAt, minutes);
  add("weekly", "weekly", "Weekly", quota.weeklyPercent, quota.weeklyResetAt);
  add("monthly", "monthly", "Monthly", quota.monthlyPercent, quota.monthlyResetAt);
  if (Array.isArray(quota.customWindows)) {
    for (const item of quota.customWindows) {
      const window = record(item);
      const label = text(window?.label);
      if (label && window) add(`custom:${label}`, "other", label, window.percent, window.resetAt);
    }
  }
  return windows;
}

export function parseOpenCodexAccounts(json: string, checkedAt: string): UsageLimitSourceAccount[] {
  const rows = record(JSON.parse(json))?.accounts;
  if (!Array.isArray(rows)) throw new Error("Invalid OpenCodex account list.");
  const ids = new Set<string>();
  return rows.map((item: unknown) => {
    const row = record(item);
    const id = text(row?.id);
    if (!row || row.provider !== "openai" || !id || ids.has(id)) {
      throw new Error("Invalid OpenCodex account.");
    }
    ids.add(id);
    const quota = record(row.quota) ?? {};
    const windows = quotaWindows(quota);
    const label = text(row.label);
    return {
      driver: ProviderDriverKind.make("codex"),
      id,
      email: text(row.email),
      label: label?.includes("@") ? undefined : label,
      plan: text(row.plan),
      usageLimits: {
        checkedAt,
        windows,
        resetCredits: resetCredits(quota.resetCredits),
        ...(windows.length ? {} : { unavailable: { reason: "probeFailed" as const } }),
      },
    };
  });
}

async function readOcx(args: string[], signal: AbortSignal) {
  const { stdout } = await execute("ocx", args, {
    encoding: "utf8",
    timeout: 10_000,
    maxBuffer: 1024 * 1024,
    signal,
  });
  return stdout;
}

export async function readOpenCodexAccounts(
  checkedAt: string,
  signal: AbortSignal,
  read = readOcx,
) {
  const list = await read(["account", "list", "openai", "--quota", "--json"], signal);
  const accounts = parseOpenCodexAccounts(list, checkedAt);
  const remaining = accounts.entries();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);

  async function readBalances() {
    for (const [index, account] of remaining) {
      if (deadline.aborted) return;
      if (account.usageLimits.resetCredits || account.id.startsWith("-")) continue;
      const id = account.id === "__main__" ? "main" : account.id;
      try {
        const json = await read(["account", "reset-credits", id, "--json"], deadline);
        const balance = resetCredits(record(JSON.parse(json))?.available_count);
        if (balance) {
          accounts[index] = {
            ...account,
            usageLimits: { ...account.usageLimits, resetCredits: balance },
          };
        }
      } catch {
        // A failed balance read leaves this account's quota windows usable.
      }
    }
  }

  await Promise.all([readBalances(), readBalances()]);
  signal.throwIfAborted();
  return accounts;
}
