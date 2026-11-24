import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { BufferError, checkBuffer, publishToBuffer, resolveChannelId } from "../src/buffer";

const realFetch = globalThis.fetch;
type Call = { url: string; headers: Record<string, string>; body: { query: string; variables: Record<string, unknown> } };
let calls: Call[] = [];

function mockFetch(responses: Array<{ status?: number; body: unknown; headers?: Record<string, string> }>): void {
	const queue = [...responses];
	globalThis.fetch = (async (url: string, init: RequestInit) => {
		calls.push({
			url,
			headers: init.headers as Record<string, string>,
			body: JSON.parse(String(init.body)),
		});
		const next = queue.shift();
		if (!next) throw new Error("unexpected request");
		return new Response(JSON.stringify(next.body), { status: next.status ?? 200, headers: next.headers });
	}) as unknown as typeof fetch;
}

beforeEach(() => {
	calls = [];
	process.env.BUFFER_API_KEY = "test-key";
	delete process.env.BUFFER_CHANNEL_ID;
});

afterEach(() => {
	globalThis.fetch = realFetch;
	delete process.env.BUFFER_API_KEY;
});

describe("publishToBuffer", () => {
	test("publishes immediately and returns the post id", async () => {
		mockFetch([{ body: { data: { createPost: { post: { id: "post_1", status: "sending" } } } } }]);
		const id = await publishToBuffer("chan_1", "hello");

		expect(id).toBe("post_1");
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe("https://api.buffer.com");
		expect(calls[0]?.headers.Authorization).toBe("Bearer test-key");
		expect(calls[0]?.body.variables).toEqual({
			input: { text: "hello", channelId: "chan_1", schedulingType: "automatic", mode: "shareNow" },
		});
	});

	test("schedules one minute ahead when the immediate mode is refused", async () => {
		mockFetch([
			{ body: { data: null, errors: [{ message: 'Value "shareNow" does not exist in "ShareMode" enum.', extensions: { code: "GRAPHQL_VALIDATION_FAILED" } }] } },
			{ body: { data: { createPost: { post: { id: "post_2", status: "scheduled" } } } } },
		]);
		const id = await publishToBuffer("chan_1", "hello", new Date("2026-11-23T12:00:00.000Z"));

		expect(id).toBe("post_2");
		expect(calls[1]?.body.variables).toEqual({
			input: {
				text: "hello",
				channelId: "chan_1",
				schedulingType: "automatic",
				mode: "customScheduled",
				dueAt: "2026-11-23T12:01:00.000Z",
			},
		});
	});

	test("fails when both modes are rejected", async () => {
		mockFetch([
			{ body: { data: { createPost: { message: "Text is too long" } } } },
			{ body: { data: { createPost: { message: "Text is too long" } } } },
		]);
		expect(publishToBuffer("chan_1", "hello")).rejects.toThrow("Buffer rejected the post: Text is too long");
	});

	test("does not retry after an authorization failure", async () => {
		mockFetch([{ body: { data: null, errors: [{ message: "Not authorized", extensions: { code: "UNAUTHORIZED" } }] } }]);
		expect(publishToBuffer("chan_1", "hello")).rejects.toThrow("Not authorized");
		expect(calls).toHaveLength(1);
	});

	test("reports top-level errors with their code", async () => {
		mockFetch([{ body: { data: null, errors: [{ message: "Not authorized", extensions: { code: "UNAUTHORIZED" } }] } }]);
		try {
			await publishToBuffer("chan_1", "hello");
			throw new Error("should have failed");
		} catch (error) {
			expect(error).toBeInstanceOf(BufferError);
			expect((error as BufferError).code).toBe("UNAUTHORIZED");
		}
	});

	test("reports rate limiting", async () => {
		mockFetch([{ status: 429, body: { errors: [{ message: "Too many requests" }] }, headers: { "retry-after": "753" } }]);
		expect(publishToBuffer("chan_1", "hello")).rejects.toThrow("retry after 753s");
	});

	test("fails without an API key before any request", async () => {
		delete process.env.BUFFER_API_KEY;
		mockFetch([]);
		expect(publishToBuffer("chan_1", "hello")).rejects.toThrow("Missing BUFFER_API_KEY");
		expect(calls).toHaveLength(0);
	});
});

describe("resolveChannelId", () => {
	test("uses BUFFER_CHANNEL_ID without calling the API", async () => {
		process.env.BUFFER_CHANNEL_ID = "chan_env";
		mockFetch([]);
		expect(await resolveChannelId()).toBe("chan_env");
		expect(calls).toHaveLength(0);
	});

	test("finds the only X channel", async () => {
		mockFetch([
			{ body: { data: { account: { organizations: [{ id: "org_1", name: "Me" }] } } } },
			{
				body: {
					data: {
						channels: [
							{ id: "chan_li", name: "LinkedIn", service: "linkedin" },
							{ id: "chan_x", name: "DSH Changelog", service: "twitter" },
						],
					},
				},
			},
		]);
		expect(await resolveChannelId()).toBe("chan_x");
		expect(calls[1]?.body.query).toContain('organizationId: "org_1"');
	});

	test("refuses to guess between several X channels", async () => {
		mockFetch([
			{ body: { data: { account: { organizations: [{ id: "org_1", name: "Me" }] } } } },
			{
				body: {
					data: {
						channels: [
							{ id: "a", name: "One", service: "twitter" },
							{ id: "b", name: "Two", service: "twitter" },
						],
					},
				},
			},
		]);
		expect(resolveChannelId()).rejects.toThrow("Set BUFFER_CHANNEL_ID");
	});
});

describe("checkBuffer", () => {
	const organizations = { body: { data: { account: { organizations: [{ id: "org_1", name: "Me" }] } } } };
	const channels = {
		body: { data: { channels: [{ id: "chan_x", name: "DSH Changelog", service: "twitter" }] } },
	};

	test("names the channel and reports whether immediate publishing exists", async () => {
		mockFetch([
			organizations,
			channels,
			{ body: { data: { __type: { enumValues: [{ name: "addToQueue" }, { name: "shareNow" }] } } } },
		]);
		expect(await checkBuffer()).toBe(
			'Buffer OK: posts go to "DSH Changelog" (twitter, channel chan_x)\n' +
				"Share modes: addToQueue, shareNow · immediate publish available: yes",
		);
	});

	test("still passes when the schema cannot be read", async () => {
		mockFetch([organizations, channels, { body: { data: null, errors: [{ message: "Introspection disabled" }] } }]);
		expect(await checkBuffer()).toContain("immediate publish available: unknown");
	});

	test("verifies a configured channel id against the account", async () => {
		process.env.BUFFER_CHANNEL_ID = "chan_missing";
		mockFetch([organizations, channels]);
		expect(checkBuffer()).rejects.toThrow("is not a channel of this Buffer account");
	});

	test("fails when the key is rejected", async () => {
		mockFetch([{ body: { data: null, errors: [{ message: "Not authorized", extensions: { code: "UNAUTHORIZED" } }] } }]);
		expect(checkBuffer()).rejects.toThrow("Not authorized");
	});
});
