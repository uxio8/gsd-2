import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Context, Model } from "../types.js";
import { __testInternals } from "./openai-responses.js";

const model: Model<"openai-responses"> = {
	id: "gpt-5",
	name: "gpt-5",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
	input: ["text"],
	cost: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
	},
	contextWindow: 128000,
	maxTokens: 8192,
};

const context: Context = {
	messages: [
		{
			role: "user",
			content: "hello",
			timestamp: 0,
		},
	],
};

describe("openai responses params", () => {
	it("does not send prompt_cache_retention even when long retention is requested", () => {
		const params = __testInternals.buildParams(model, context, {
			cacheRetention: "long",
			sessionId: "session-1",
		});

		assert.equal(params.prompt_cache_key, "session-1");
		assert.equal("prompt_cache_retention" in params, false);
	});
});
