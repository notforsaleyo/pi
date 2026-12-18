import assert from "node:assert/strict";
import { test } from "node:test";
import { anthropicUsage, codexUsage, createSubscriptionUsage, formatSubscriptionUsage } from "./subscription-usage.ts";

const now = 1_800_000_000_000;
const week = 7 * 24 * 60 * 60_000;
const model = { provider: "openai-codex", id: "gpt-astra", name: "GPT Astra" };
const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
const headers = (weekly = "0.42", five = "0.19") => ({
	"anthropic-ratelimit-unified-7d-utilization": weekly,
	"anthropic-ratelimit-unified-7d-reset": String((now + week * 0.4) / 1000),
	"anthropic-ratelimit-unified-5h-utilization": five,
	"anthropic-ratelimit-unified-5h-reset": String((now + 60_000) / 1000),
});
const anthropic = (h: Record<string, string>, at = now) => formatSubscriptionUsage("anthropic", anthropicUsage(h, now), at);
const weekly = (groupId = "codex", used = 42) => ({ groupId, unit: "percent", used, windowMinutes: 10080, resetsAt: now + week * 0.4 });
const ready = (buckets: unknown[]) => ({ status: "ready", providerId: model.provider, expiresAt: now + 300000,
	report: { providerId: model.provider, capturedAt: now, buckets } });

test("weekly margin and 5h usage: exact format and colors", () => {
	for (const [used, expected] of [["0.42", "W+18%p"], ["0.67", "W-7%p"], ["0.60", "W+0%p"], ["0.601", "W+0%p"]]) {
		assert.equal(plain(anthropic(headers(used, "1"))), `${expected} 5h 100%`);
		assert.equal(plain(formatSubscriptionUsage("openai-codex", anthropicUsage(headers(used), now), now)), expected);
	}
	assert.equal(plain(anthropic(headers("0.42", "1.1"))), "W+18%p 5h 110%");
	assert.equal(formatSubscriptionUsage("openai", {}, now), "");
	assert.equal(anthropic(headers("0.42", "0.74")), "\x1b[2mW\x1b[22m\x1b[38;2;56;150;60m+18%p\x1b[39m \x1b[2m5h\x1b[22m \x1b[38;2;56;150;60m74%\x1b[39m");
	assert.match(anthropic(headers("0.67", "0.75")), /\x1b\[38;2;190;140;0m-7%p\x1b\[39m.*\x1b\[38;2;230;110;0m75%\x1b\[39m/);
	assert.match(anthropic(headers("0.60", "0.9")), /\x1b\[2m\+0%p\x1b\[22m.*\x1b\[38;2;220;0;0m90%\x1b\[39m/);
	// Header names are case insensitive.
	assert.equal(plain(anthropic(Object.fromEntries(Object.entries(headers()).map(([k, v]) => [k.toUpperCase(), v])))), "W+18%p 5h 19%");
});

test("missing, invalid, expired, future and stale data never become zero usage", () => {
	for (const invalid of ["", " ", "NaN", "Infinity", "-1"]) assert.equal(plain(anthropic(headers(invalid, invalid))), "W-- 5h --");
	assert.equal(plain(anthropic({})), "W-- 5h --");
	assert.equal(plain(anthropic(headers(), now + 30 * 60_000 + 1)), "W-- 5h --");
	assert.equal(plain(anthropic(headers(), now - 1)), "W-- 5h --");
	assert.equal(plain(anthropic(headers(), now + 60_000)), "W+18%p 5h --");
	assert.equal(plain(anthropic({ ...headers(), "anthropic-ratelimit-unified-7d-reset": String(now / 1000) })), "W-- 5h 19%");
});

test("Codex usage buckets: weekly window, group choice and unknown semantics", () => {
	const label = (r: unknown) => plain(formatSubscriptionUsage(model.provider, codexUsage(r, model, now), now));
	assert.equal(label(ready([{ ...weekly(), windowMinutes: 300 }, weekly()])), "W+18%p");
	assert.equal(label(ready([weekly(), { ...weekly("extra", 67), groupLabel: "GPT Astra" }])), "W-7%p");
	for (const bad of [null, ready([]), ready([weekly("a"), weekly("b")]), { ...ready([weekly()]), expiresAt: now },
		ready([{ ...weekly(), used: NaN }]), ready([{ ...weekly(), windowMinutes: 300 }])]) assert.equal(label(bad), "W--");
});

test("scoped refresh survives cache invalidation but not a lifecycle clear", async () => {
	let calls = 0, resolve!: (v: unknown) => void;
	const sessionManager = { getSessionId: () => "id" };
	const pi = { events: { emit(channel: string, req: any) {
		calls++;
		assert.equal(channel, "usage:query:v1");
		assert.deepEqual([req.session, req.sessionId, req.providerId, req.refresh], [sessionManager, "id", "openai-codex", true]);
		assert(req.respond(new Promise((r) => { resolve = r; })));
		assert(!req.respond(undefined), "only the first responder is accepted");
	} } };
	const meter = createSubscriptionUsage();
	const refresh = (at = now) => meter.refresh(pi as any, { model, sessionManager } as any, at);
	const answer = async (report: unknown) => { resolve(report); await new Promise((r) => setImmediate(r)); };
	refresh(); refresh();
	assert.equal(calls, 1, "no new query before the retry time");
	await answer(ready([weekly()]));
	assert.equal(plain(meter.label(model, now)), "W+18%p");
	const due = now + 295_000; // 5 s before the report expires
	refresh(due);
	assert.equal(calls, 2);
	meter.invalidateCodex();
	assert.equal(plain(meter.label(model, due)), "W--");
	refresh(due + 1);
	assert.equal(calls, 2, "invalidation must not start a competing refresh");
	await answer(ready([weekly("codex", 67)]));
	assert.equal(plain(meter.label(model, due)), "W-7%p");
	meter.clear(); refresh(due); meter.clear();
	await answer(ready([weekly()]));
	assert.equal(plain(meter.label(model, now)), "W--", "a cleared meter ignores late answers");
});
