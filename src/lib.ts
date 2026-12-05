/**
 * setup-humanless logic, written against a small `Core` interface so it can be tested without a runner.
 *
 * The Humanless API has no labels or metadata on identities, so the action tracks what to delete in a state file:
 * $HUMANLESS_CLEANUP_FILE, one identity id per line. The action writes the identities it creates there, and the
 * Playwright fixture (@usehumanless/playwright) and the Cypress plugin (cypress-humanless) append every identity they
 * create. The post step deletes every id in the file (DELETE is idempotent), so a cancelled or crashed test run
 * leaves nothing behind.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { Humanless, HumanlessError, type IdentityChannel } from "humanless";

export interface Core {
  getInput(name: string): string;
  setSecret(value: string): void;
  exportVariable(name: string, value: string): void;
  setOutput(name: string, value: string): void;
  saveState(name: string, value: string): void;
  getState(name: string): string;
  info(msg: string): void;
  warning(msg: string): void;
  setFailed(msg: string): void;
}

export const DEFAULT_BASE_URL = "https://api.usehumanless.com";
const MAX_CREATE = 20;
const CLEANUP_MODES = ["recorded", "job", "none"] as const;
type CleanupMode = (typeof CLEANUP_MODES)[number];

export interface Env {
  [k: string]: string | undefined;
}

function resolveKey(core: Core, env: Env): string {
  return core.getInput("api-key").trim() || env.HUMANLESS_API_KEY?.trim() || "";
}

function resolveBaseUrl(core: Core, env: Env): string {
  return core.getInput("base-url").trim() || env.HUMANLESS_BASE_URL?.trim() || DEFAULT_BASE_URL;
}

export function parseChannels(raw: string): IdentityChannel[] {
  const list = raw
    .split(/[\s,]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const channels = [...new Set(list.length ? list : ["email"])];
  for (const c of channels) {
    if (c === "sms") throw new Error('channels: "sms" is not available yet; use "email" and/or "totp"');
    if (c !== "email" && c !== "totp") throw new Error(`channels: unknown channel "${c}" (use "email" and/or "totp")`);
  }
  return channels as IdentityChannel[];
}

export function parseCount(raw: string): number {
  const s = raw.trim() || "0";
  if (!/^\d+$/.test(s)) throw new Error(`create-identities must be a whole number, got "${raw}"`);
  const n = Number(s);
  if (n > MAX_CREATE) throw new Error(`create-identities is at most ${MAX_CREATE}, got ${n}`);
  return n;
}

function parseCleanup(raw: string): CleanupMode {
  const m = (raw.trim() || "recorded").toLowerCase();
  if (!(CLEANUP_MODES as readonly string[]).includes(m)) throw new Error(`cleanup must be one of ${CLEANUP_MODES.join(", ")}, got "${raw}"`);
  return m as CleanupMode;
}

function explain(e: unknown): string {
  if (e instanceof HumanlessError) {
    if (e.status === 401) return "the Humanless API key is invalid or revoked (401). Check the secret you pass as api-key.";
    return `${e.message} (HTTP ${e.status})`;
  }
  return e instanceof Error ? e.message : String(e);
}

/** The main step. Returns normally; failures go through core.setFailed. */
export async function runMain(core: Core, env: Env = process.env, fetchImpl?: typeof fetch): Promise<void> {
  try {
    const apiKey = resolveKey(core, env);
    if (!apiKey) {
      throw new Error(
        "No Humanless API key. Pass `api-key: ${{ secrets.HUMANLESS_API_KEY }}` (create a key at https://api.usehumanless.com/app).",
      );
    }
    core.setSecret(apiKey);
    const baseUrl = resolveBaseUrl(core, env);
    const count = parseCount(core.getInput("create-identities"));
    const channels = parseChannels(core.getInput("channels"));
    const ttlRaw = core.getInput("ttl-seconds").trim();
    const ttl = ttlRaw ? Number(ttlRaw) : undefined;
    if (ttl !== undefined && (!Number.isInteger(ttl) || ttl < 1 || ttl > 86400)) throw new Error(`ttl-seconds must be 1-86400, got "${ttlRaw}"`);
    const cleanup = parseCleanup(core.getInput("cleanup"));
    const hl = new Humanless({ apiKey, baseUrl, fetch: fetchImpl });

    // Started-at is saved before anything is created, for cleanup: job.
    core.saveState("started_at", new Date(Date.now() - 1000).toISOString());
    core.saveState("cleanup", cleanup);

    if ((core.getInput("validate").trim() || "true").toLowerCase() !== "false") {
      try {
        await hl.listIdentities({ limit: 1 });
        core.info("Humanless API key is valid.");
      } catch (e) {
        if (e instanceof HumanlessError && e.status === 403) {
          core.warning(`The key is valid but cannot list identities (${e.code}); the post step can still delete identities by id.`);
        } else {
          throw e;
        }
      }
    }

    const dir = env.RUNNER_TEMP || env.TMPDIR || "/tmp";
    const runTag = [env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT, env.GITHUB_JOB].filter(Boolean).join("-") || "local";
    const cleanupFile = join(dir, `humanless-${runTag}-${randomBytes(4).toString("hex")}.ids`);
    writeFileSync(cleanupFile, "");
    core.saveState("cleanup_file", cleanupFile);
    core.saveState("base_url", baseUrl);

    core.exportVariable("HUMANLESS_API_KEY", apiKey);
    if (baseUrl !== DEFAULT_BASE_URL) core.exportVariable("HUMANLESS_BASE_URL", baseUrl);
    core.exportVariable("HUMANLESS_CLEANUP_FILE", cleanupFile);
    core.setOutput("cleanup-file", cleanupFile);

    const created: { id: string; email: string | null; totp_secret: string | null; channels: string[]; expires_at: string }[] = [];
    for (let i = 0; i < count; i++) {
      const idn = await hl.createIdentity({ channels, ...(ttl ? { ttl_seconds: ttl } : {}) });
      appendFileSync(cleanupFile, `${idn.identity_id}\n`);
      if (idn.totp_secret) core.setSecret(idn.totp_secret);
      created.push({ id: idn.identity_id, email: idn.email, totp_secret: idn.totp_secret, channels: idn.channels, expires_at: idn.expires_at });
    }
    if (count > 0) core.info(`Created ${count} identit${count === 1 ? "y" : "ies"}: ${created.map((c) => c.email ?? c.id).join(", ")}`);
    core.setOutput("identities", JSON.stringify(created));
    core.setOutput("email", created[0]?.email ?? "");
  } catch (e) {
    core.setFailed(`setup-humanless: ${explain(e)}`);
  }
}

/** Ids in the cleanup file, de-duplicated, ignoring blank and malformed lines. */
export function readRecorded(file: string): string[] {
  if (!file || !existsSync(file)) return [];
  const ids = readFileSync(file, "utf8")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => /^[0-9a-zA-Z-]{8,64}$/.test(s));
  return [...new Set(ids)];
}

/** The post step: deletes what the job created. Never fails the job; problems are warnings. */
export async function runPost(core: Core, env: Env = process.env, fetchImpl?: typeof fetch): Promise<{ deleted: number; failed: number }> {
  const result = { deleted: 0, failed: 0 };
  try {
    const cleanup = (core.getState("cleanup") || "recorded") as CleanupMode;
    if (cleanup === "none") {
      core.info("cleanup: none; leaving identities in place (they expire on their own).");
      return result;
    }
    const apiKey = resolveKey(core, env);
    const file = core.getState("cleanup_file");
    if (!apiKey || !file) {
      core.info("Nothing to clean up (the main step did not finish setting up).");
      return result;
    }
    const hl = new Humanless({ apiKey, baseUrl: core.getState("base_url") || resolveBaseUrl(core, env), fetch: fetchImpl });
    const ids = new Set(readRecorded(file));

    if (cleanup === "job") {
      const startedAt = Date.parse(core.getState("started_at"));
      let cursor: string | undefined;
      try {
        do {
          const page = await hl.listIdentities({ status: "active", limit: 200, cursor });
          let older = false;
          for (const idn of page.identities) {
            if (Date.parse(idn.created_at) >= startedAt) ids.add(idn.identity_id);
            else older = true;
          }
          cursor = older ? undefined : (page.next_cursor ?? undefined); // newest first: stop at the first older page
        } while (cursor);
      } catch (e) {
        core.warning(`cleanup: job could not list identities (${explain(e)}); deleting the recorded ones only.`);
      }
    }

    for (const id of ids) {
      try {
        await hl.deleteIdentity(id);
        result.deleted++;
      } catch (e) {
        if (e instanceof HumanlessError && (e.status === 404 || e.status === 410)) {
          result.deleted++; // already gone
        } else {
          result.failed++;
          core.warning(`Could not delete identity ${id}: ${explain(e)}`);
        }
      }
    }
    core.info(`Humanless cleanup: deleted ${result.deleted} identit${result.deleted === 1 ? "y" : "ies"}${result.failed ? `, ${result.failed} failed` : ""}.`);
  } catch (e) {
    core.warning(`Humanless cleanup failed: ${explain(e)}`);
  }
  return result;
}
