import assert from "node:assert/strict";
import { test } from "node:test";
import { pickModel } from "./models.ts";

const ids = [
	...["anthropic/claude-haiku-4-5", "anthropic/claude-haiku-4-5-20251001", "anthropic/claude-haiku-5-5"],
	...["anthropic/claude-opus-4-5", "anthropic/claude-opus-4-5-20251101", "anthropic/claude-opus-4-6"],
	...["anthropic/claude-opus-5", "anthropic/claude-opus-5-5"],
	...["openai-codex/gpt-6-sol", "openai-codex/gpt-6.1-sol", "openai-codex/gpt-6.1-terra"],
	...["openai-codex/gpt-6.2-astra", "openai-codex/gpt-6.2-sol"],
];

test("a loose name picks the newest match; a version picks the alias over its dated ids", () => {
	const picks = {
		opus: "anthropic/claude-opus-5-5",
		haiku: "anthropic/claude-haiku-5-5",
		terra: "openai-codex/gpt-6.1-terra",
		sol: "openai-codex/gpt-6.2-sol",
		"gpt 6.1 sol": "openai-codex/gpt-6.1-sol",
		"opus 4.5": "anthropic/claude-opus-4-5",
		"haiku 4-5": "anthropic/claude-haiku-4-5",
	};
	for (const [query, id] of Object.entries(picks)) assert.equal(pickModel(ids, query), id, query);
});

test("an exact id wins, with or without provider", () => {
	assert.equal(pickModel(ids, "claude-opus-4-5-20251101"), "anthropic/claude-opus-4-5-20251101");
	assert.equal(pickModel(ids, "openai-codex/gpt-6-sol"), "openai-codex/gpt-6-sol");
	assert.equal(pickModel(ids, "Claude-Opus-5"), "anthropic/claude-opus-5");
});

test("no match and ambiguous variants are refused", () => {
	assert.throws(() => pickModel(ids, "pus"), /No available model matches "pus"/);
	assert.throws(() => pickModel(ids, "gpt"), /"gpt" is ambiguous: openai-codex\/gpt-6.2-astra, openai-codex\/gpt-6.2-sol/);
});
