/**
 * In-memory stand-in for api.usehumanless.com, mirroring the app repo's src/api/router.ts semantics:
 * Bearer auth (401 unauthorized), owner-scoped ids (404 not_found), wait = consume next message
 * received at/after `since` or 408 timeout, DELETE idempotent, errors as { error: { code, message, details? } }.
 */
import type { Identity, Message } from "humanless";

export interface Call {
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
  auth: string | null;
}

export class FakeApi {
  readonly key = "hl_live_FAKE_TEST_KEY"; // not a real key
  calls: Call[] = [];
  identities = new Map<string, Identity>();
  inbox = new Map<string, (Message & { consumed?: boolean })[]>();
  totpQueue: { code: string; seconds_remaining: number }[] = [];
  /** Enrolled authenticators by id, with the enroll body and a queue of codes to return. */
  authenticators = new Map<string, { identityId: string; body: Record<string, unknown>; codes: { code: string; seconds_remaining: number }[] }>();
  /** Force the next request to fail with this status/body. */
  failNext?: { status: number; code: string; message: string; details?: Record<string, unknown>; retryAfter?: number };
  private n = 0;

  deliver(identityId: string, m: Partial<Message>): void {
    const list = this.inbox.get(identityId) ?? [];
    list.push({
      type: m.code ? "otp" : m.url ? "magic_link" : "raw",
      code: null,
      url: null,
      channel: "email",
      sender: "noreply@localhost",
      subject: "Your code",
      received_at: new Date().toISOString(),
      raw_snippet: "",
      ...m,
    });
    this.inbox.set(identityId, list);
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    this.calls.push({ method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, auth: headers.get("authorization") });
    const err = (status: number, code: string, message: string, details?: Record<string, unknown>, retryAfter?: number) =>
      new Response(JSON.stringify({ error: { code, message, ...(details ? { details } : {}) } }), {
        status,
        headers: { "content-type": "application/json", ...(retryAfter ? { "retry-after": String(retryAfter) } : {}) },
      });
    const ok = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });

    if (headers.get("authorization") !== `Bearer ${this.key}`) return err(401, "unauthorized", "Invalid or revoked API key");
    if (this.failNext) {
      const f = this.failNext;
      this.failNext = undefined;
      return err(f.status, f.code, f.message, f.details, f.retryAfter);
    }
    const a = /^\/v1\/identities\/([^/]+)\/authenticators(?:\/([^/]+)\/code)?$/.exec(url.pathname);
    if (a) {
      const [, iid, aid] = a;
      if (!this.identities.get(iid!)) return err(404, "not_found", "Identity not found");
      if (method === "POST" && !aid) {
        const authenticator_id = `aaaaaaaa-0000-4000-8000-${String(++this.n).padStart(12, "0")}`;
        this.authenticators.set(authenticator_id, { identityId: iid!, body, codes: [] });
        return ok({ authenticator_id, identity_id: iid, issuer: body?.issuer ?? "Acme", current_code: "111111", seconds_remaining: 25 }, 201);
      }
      const auth = aid ? this.authenticators.get(aid) : undefined;
      if (!auth || auth.identityId !== iid) return err(404, "not_found", "Authenticator not found");
      const c = auth.codes.shift() ?? { code: "222222", seconds_remaining: 20 };
      return ok({ authenticator_id: aid, issuer: "Acme", ...c });
    }
    const m = /^\/v1\/identities(?:\/([^/]+))?(?:\/(wait|totp))?$/.exec(url.pathname);
    if (!m) return err(404, "route_not_found", "No such API route");
    const [, id, sub] = m;
    if (method === "POST" && !id) {
      const channels = body?.channels ?? ["email"];
      const identity_id = `00000000-0000-4000-8000-${String(++this.n).padStart(12, "0")}`;
      const idn: Identity = {
        identity_id,
        channels,
        email: channels.includes("email") ? `t${this.n}@inbox.usehumanless.com` : null,
        phone: null,
        totp_secret: channels.includes("totp") ? "JBSWY3DPEHPK3PXP" : null,
        status: "active",
        expires_at: new Date(Date.now() + (body?.ttl_seconds ?? 3600) * 1000).toISOString(),
        created_at: new Date().toISOString(),
        ended_at: null,
      };
      this.identities.set(identity_id, idn);
      return ok(idn, 201);
    }
    if (method === "GET" && !id) {
      const status = url.searchParams.get("status") ?? "active";
      const all = [...this.identities.values()].reverse().filter((i) => status === "all" || i.status === "active");
      return ok({ identities: all.slice(0, Number(url.searchParams.get("limit") ?? 50)), next_cursor: null });
    }
    const idn = id ? this.identities.get(id) : undefined;
    if (!idn) return err(404, "not_found", "Identity not found");
    if (method === "DELETE") {
      idn.status = "deleted";
      return ok({ identity_id: id, status: "deleted" });
    }
    if (idn.status !== "active") return err(410, "identity_ended", "Identity has been deleted or has expired");
    if (sub === "totp") {
      if (!idn.totp_secret) return err(400, "channel_not_enabled", "Identity has no totp channel");
      return ok(this.totpQueue.shift() ?? { code: "123456", seconds_remaining: 20 });
    }
    if (sub === "wait") {
      const since = url.searchParams.get("since");
      const list = this.inbox.get(id!) ?? [];
      const next = list.find((x) =>
        since !== null ? Date.parse(x.received_at) >= Number(since) : !x.consumed,
      );
      if (!next) return err(408, "timeout", "No matching message arrived before the timeout");
      next.consumed = true;
      const { consumed: _c, ...msg } = next;
      return ok(msg);
    }
    return ok(idn);
  };
}
