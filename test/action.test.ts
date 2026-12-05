import { mkdtempSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { FakeApi } from "./fake-api.js";
import { parseChannels, parseCount, readRecorded, runMain, runPost, type Core } from "../src/lib.js";

/** An in-memory runner: inputs in, outputs / exported env / state / logs out. State carries from main to post. */
class FakeCore implements Core {
  outputs: Record<string, string> = {};
  exported: Record<string, string> = {};
  state: Record<string, string> = {};
  secrets: string[] = [];
  logs: string[] = [];
  warnings: string[] = [];
  failed?: string;
  constructor(public inputs: Record<string, string> = {}) {}
  getInput = (n: string) => this.inputs[n] ?? "";
  setSecret = (v: string) => void this.secrets.push(v);
  exportVariable = (n: string, v: string) => void (this.exported[n] = v);
  setOutput = (n: string, v: string) => void (this.outputs[n] = v);
  saveState = (n: string, v: string) => void (this.state[n] = v);
  getState = (n: string) => this.state[n] ?? "";
  info = (m: string) => void this.logs.push(m);
  warning = (m: string) => void this.warnings.push(m);
  setFailed = (m: string) => void (this.failed = m);
}

let api: FakeApi;
let env: Record<string, string>;
const base = "http://api.test";

beforeEach(() => {
  api = new FakeApi();
  env = { RUNNER_TEMP: mkdtempSync(join(tmpdir(), "setup-hl-")), GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: "1", GITHUB_JOB: "e2e" };
});

const main = (inputs: Record<string, string>) => {
  const core = new FakeCore({ "base-url": base, validate: "true", channels: "email", cleanup: "recorded", "create-identities": "0", ...inputs });
  return runMain(core, env, api.fetch).then(() => core);
};

describe("main step", () => {
  it("validates the key, masks it, exports it and the cleanup file", async () => {
    const core = await main({ "api-key": api.key });
    expect(core.failed).toBeUndefined();
    expect(core.secrets).toContain(api.key);
    expect(core.exported.HUMANLESS_API_KEY).toBe(api.key);
    expect(core.exported.HUMANLESS_BASE_URL).toBe(base);
    expect(core.exported.HUMANLESS_CLEANUP_FILE).toMatch(/humanless-42-1-e2e-[0-9a-f]{8}\.ids$/);
    expect(core.outputs["cleanup-file"]).toBe(core.exported.HUMANLESS_CLEANUP_FILE);
    expect(core.outputs.identities).toBe("[]");
    expect(api.calls[0]).toMatchObject({ method: "GET", path: "/v1/identities", query: { limit: "1" } });
  });

  it("falls back to HUMANLESS_API_KEY from the environment", async () => {
    env.HUMANLESS_API_KEY = api.key;
    const core = await main({});
    expect(core.failed).toBeUndefined();
  });

  it("fails clearly without a key or with a bad key", async () => {
    expect((await main({})).failed).toMatch(/No Humanless API key/);
    expect((await main({ "api-key": "hl_live_wrong" })).failed).toMatch(/invalid or revoked \(401\)/);
  });

  it("skips validation with validate: false", async () => {
    const core = await main({ "api-key": api.key, validate: "false" });
    expect(core.failed).toBeUndefined();
    expect(api.calls).toHaveLength(0);
  });

  it("treats a 403 on validation as a valid key with a warning", async () => {
    api.failNext = { status: 403, code: "forbidden", message: "Missing permission: read" };
    const core = await main({ "api-key": api.key });
    expect(core.failed).toBeUndefined();
    expect(core.warnings[0]).toMatch(/cannot list identities/);
  });

  it("create-identities: n creates n identities, outputs JSON, masks TOTP secrets and records ids", async () => {
    const core = await main({ "api-key": api.key, "create-identities": "2", channels: "email, totp", "ttl-seconds": "900" });
    expect(core.failed).toBeUndefined();
    const out = JSON.parse(core.outputs.identities!);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ email: expect.stringContaining("@"), totp_secret: "JBSWY3DPEHPK3PXP", channels: ["email", "totp"] });
    expect(core.outputs.email).toBe(out[0].email);
    expect(core.secrets).toContain("JBSWY3DPEHPK3PXP");
    expect(api.calls.filter((c) => c.method === "POST")[0]!.body).toEqual({ channels: ["email", "totp"], ttl_seconds: 900 });
    expect(readRecorded(core.outputs["cleanup-file"]!)).toEqual(out.map((o: { id: string }) => o.id));
  });

  it("rejects bad inputs", async () => {
    expect((await main({ "api-key": api.key, "create-identities": "many" })).failed).toMatch(/whole number/);
    expect((await main({ "api-key": api.key, "create-identities": "21" })).failed).toMatch(/at most 20/);
    expect((await main({ "api-key": api.key, channels: "sms" })).failed).toMatch(/not available yet/);
    expect((await main({ "api-key": api.key, "ttl-seconds": "0" })).failed).toMatch(/ttl-seconds/);
    expect((await main({ "api-key": api.key, cleanup: "everything" })).failed).toMatch(/cleanup must be/);
  });
});

describe("post step", () => {
  const post = (core: FakeCore) => runPost(core, env, api.fetch);

  it("deletes the identities it created plus every id the tests appended to the cleanup file", async () => {
    const core = await main({ "api-key": api.key, "create-identities": "1" });
    const file = core.exported.HUMANLESS_CLEANUP_FILE!;
    // What @usehumanless/playwright / cypress-humanless do during the test step:
    const hl = (await import("humanless")).Humanless;
    const client = new hl({ apiKey: api.key, baseUrl: base, fetch: api.fetch });
    const fromTests = await client.createIdentity();
    appendFileSync(file, `${fromTests.identity_id}\n${fromTests.identity_id}\n\n`);
    const untracked = await client.createIdentity(); // not recorded: left alone in "recorded" mode

    const r = await post(core);
    expect(r).toEqual({ deleted: 2, failed: 0 });
    expect(api.identities.get(fromTests.identity_id)!.status).toBe("deleted");
    expect(api.identities.get(untracked.identity_id)!.status).toBe("active");
  });

  it("cleanup: job also deletes identities the key created after the step started", async () => {
    const hl = (await import("humanless")).Humanless;
    const client = new hl({ apiKey: api.key, baseUrl: base, fetch: api.fetch });
    const before = await client.createIdentity();
    api.identities.get(before.identity_id)!.created_at = new Date(Date.now() - 3_600_000).toISOString();
    const core = await main({ "api-key": api.key, cleanup: "job" });
    const during = await client.createIdentity();
    const r = await post(core);
    expect(r.deleted).toBe(1);
    expect(api.identities.get(during.identity_id)!.status).toBe("deleted");
    expect(api.identities.get(before.identity_id)!.status).toBe("active");
  });

  it("cleanup: none deletes nothing", async () => {
    const core = await main({ "api-key": api.key, "create-identities": "1", cleanup: "none" });
    expect(await post(core)).toEqual({ deleted: 0, failed: 0 });
    expect([...api.identities.values()][0]!.status).toBe("active");
  });

  it("treats already-deleted ids as done and never fails the job", async () => {
    const core = await main({ "api-key": api.key });
    writeFileSync(core.exported.HUMANLESS_CLEANUP_FILE!, "00000000-0000-4000-8000-999999999999\n");
    const r = await post(core);
    expect(r).toEqual({ deleted: 1, failed: 0 });
    expect(core.failed).toBeUndefined();

    const { Humanless } = await import("humanless");
    const live = await new Humanless({ apiKey: api.key, baseUrl: base, fetch: api.fetch }).createIdentity();
    writeFileSync(core.exported.HUMANLESS_CLEANUP_FILE!, `${live.identity_id}\n`);
    api.failNext = { status: 500, code: "internal", message: "boom" };
    const r2 = await post(core);
    expect(r2.failed).toBe(1);
    expect(core.warnings.at(-1)).toMatch(/Could not delete/);
    expect(core.failed).toBeUndefined();
  });

  it("does nothing when main never got as far as the cleanup file", async () => {
    const core = new FakeCore({ "api-key": api.key });
    expect(await runPost(core, env, api.fetch)).toEqual({ deleted: 0, failed: 0 });
  });
});

describe("parsers", () => {
  it("parseChannels / parseCount / readRecorded", () => {
    expect(parseChannels("")).toEqual(["email"]);
    expect(parseChannels("email,totp,email")).toEqual(["email", "totp"]);
    expect(() => parseChannels("fax")).toThrow(/unknown channel/);
    expect(parseCount("")).toBe(0);
    expect(parseCount(" 3 ")).toBe(3);
    const f = join(env.RUNNER_TEMP!, "x");
    writeFileSync(f, "abc-12345678\n\n../../etc\nabc-12345678\r\nzzz\n");
    expect(readRecorded(f)).toEqual(["abc-12345678"]);
    expect(readRecorded(join(env.RUNNER_TEMP!, "missing"))).toEqual([]);
    expect(readFileSync(f, "utf8")).toContain("abc");
  });
});
