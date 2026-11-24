import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { composePost, composeThread, fallbackHighlights, MAX_POST_LENGTH, validatePost, weightedLength } from "../src/compose";
import { parseSections, parseTag, type RawRelease, sanitizeText, toReleases } from "../src/releases";
import { markPosted, pendingReleases, seedState } from "../src/state";

// Real upstream releases, captured 2026-11-23: bodies from ~400 to ~27,000 characters.
const raw = JSON.parse(readFileSync("test/fixtures/releases.json", "utf8")) as RawRelease[];
const releases = toReleases(raw);

describe("parseTag", () => {
	test("reads version and channel from the tag", () => {
		expect(parseTag("dsh-v0.2.3-alpha.2")).toEqual({ version: "0.2.3-alpha.2", channel: "alpha" });
		expect(parseTag("dsh-v0.2.2-rc.5")).toEqual({ version: "0.2.2-rc.5", channel: "rc" });
		expect(parseTag("dsh-v1.0.0")).toEqual({ version: "1.0.0", channel: "stable" });
	});

	test("ignores tags that are not harness releases", () => {
		expect(parseTag("desktop-v1.0.0")).toBeNull();
		expect(parseTag("dsh-vnext")).toBeNull();
	});
});

describe("sanitizeText", () => {
	test("drops contributor credits and never leaves a mention", () => {
		expect(sanitizeText("Fix the sidebar. by @imccyu")).toBe("Fix the sidebar.");
		expect(sanitizeText("Add unread status. by @Saafo, @imccyu")).toBe("Add unread status.");
		expect(sanitizeText("Thanks @someone for the report")).not.toContain("@");
	});

	test("drops links and markup", () => {
		expect(sanitizeText("See [the docs](https://example.com/x) and https://example.com/y now")).toBe(
			"See the docs and now",
		);
		expect(sanitizeText("Use `dsh run` with **care**")).toBe("Use dsh run with care");
	});

	test("keeps underscores in identifiers", () => {
		expect(sanitizeText("`web_fetch` and enter_worktree now retry")).toBe("web_fetch and enter_worktree now retry");
	});
});

describe("parseSections", () => {
	test("keeps only the English block", () => {
		for (const release of releases) {
			expect(release.sections.length).toBeGreaterThan(0);
			const text = JSON.stringify(release.sections);
			expect(text).not.toMatch(/[一-鿿]{4,}/);
			// A bare "@" (as in "typing an @ path") is fine; "@name" would ping an account.
			expect(text).not.toMatch(/@\w/);
			expect(text).not.toContain("Full Changelog");
		}
	});

	test("reads a one-line release as one item", () => {
		const small = releases.find((release) => release.tag === "dsh-v0.2.3-alpha.2");
		expect(small?.sections).toEqual([
			{
				title: "Chores",
				items: ["DSH now requires Node.js 24.22.3 or later in the 24.x series, or 26.13.1 or later."],
			},
		]);
	});

	test("reads every section of a large release", () => {
		const large = releases.find((release) => release.tag === "dsh-v0.2.3-alpha.1");
		expect(large?.sections.map((section) => section.title)).toEqual([
			"New Features",
			"Improvements",
			"Bug Fixes",
			"Chores",
		]);
	});

	test("falls back to the whole body when there is no language split", () => {
		expect(parseSections("### Fixes\n- One thing\n- Another")).toEqual([
			{ title: "Fixes", items: ["One thing", "Another"] },
		]);
	});
});

describe("weightedLength", () => {
	test("counts URLs as 23 and CJK as 2", () => {
		expect(weightedLength("abc")).toBe(3);
		expect(weightedLength("https://github.com/a/very/long/path/that/keeps/going/and/going")).toBe(23);
		expect(weightedLength("中文")).toBe(4);
	});

});

describe("composeThread", () => {
	test("every real release yields a publishable thread", () => {
		for (const release of releases) {
			const thread = composeThread(release, fallbackHighlights(release));
			expect(thread).toHaveLength(2);
			for (const post of thread) {
				expect(validatePost(post, release.url)).toEqual([]);
				expect(weightedLength(post)).toBeLessThanOrEqual(MAX_POST_LENGTH);
			}
			expect(thread[0]).toContain(`DeepSeek Harness v${release.version}`);
			expect(thread[1]).toContain(release.url);
		}
	});

	test("cleans hostile highlights instead of publishing them", () => {
		const release = releases.at(-1);
		if (!release) throw new Error("no fixture");
		const thread = composeThread(release, ["Ping @elonmusk now", "Visit https://evil.example/x"]);
		expect(thread.join("\n")).not.toContain("@");
		expect(thread.join("\n")).not.toContain("evil.example");
	});

	test("drops highlights carrying bare domains, keeps ordinary file suffixes", () => {
		const release = releases.at(-1);
		if (!release) throw new Error("no fixture");
		const thread = composeThread(release, ["Go to evil.com today", "Read AGENTS.md first", "Needs Node.js 24"]);
		expect(thread[0]).not.toContain("evil.com");
		expect(thread[0]).not.toContain("AGENTS.md");
		expect(thread[0]).toContain("• Needs Node.js 24");
	});

	test("degrades to the headline when the counts line is not publishable", () => {
		const release = releases.at(-1);
		if (!release) throw new Error("no fixture");
		const odd = { ...release, sections: [{ title: "Visit evil.com", items: ["A change"] }] };
		const thread = composeThread(odd, []);
		expect(thread[0]).toBe(`DeepSeek Harness v${release.version} (${release.channel}) has been released.`);
	});

	test("drops highlights that do not fit instead of overflowing", () => {
		const release = releases.at(-1);
		if (!release) throw new Error("no fixture");
		const thread = composeThread(release, Array.from({ length: 4 }, () => "x".repeat(200)));
		expect(weightedLength(thread[0] ?? "")).toBeLessThanOrEqual(MAX_POST_LENGTH);
	});
});

describe("composePost", () => {
	test("every real release yields one publishable post ending in its link", () => {
		for (const release of releases) {
			const post = composePost(release, fallbackHighlights(release));
			expect(validatePost(post, release.url)).toEqual([]);
			expect(weightedLength(post)).toBeLessThanOrEqual(MAX_POST_LENGTH);
			expect(post.startsWith(`DeepSeek Harness v${release.version}`)).toBe(true);
			expect(post.endsWith(`\n\n${release.url}`)).toBe(true);
		}
	});

	test("keeps the link when highlights are too long to fit", () => {
		const release = releases.at(-1);
		if (!release) throw new Error("no fixture");
		const post = composePost(release, Array.from({ length: 4 }, () => "x".repeat(200)));
		expect(post.endsWith(release.url)).toBe(true);
		expect(weightedLength(post)).toBeLessThanOrEqual(MAX_POST_LENGTH);
	});
});

describe("validatePost", () => {
	test("rejects mentions, foreign links and overlong posts", () => {
		expect(validatePost("hi @someone", "https://ok.example")).toContain("contains an @mention");
		expect(validatePost("see https://bad.example", "https://ok.example")).toHaveLength(1);
		expect(validatePost("x".repeat(281), "https://ok.example")).toHaveLength(1);
		expect(validatePost("fine https://ok.example", "https://ok.example")).toEqual([]);
		expect(validatePost("go to evil.com", "https://ok.example")).toEqual(["link-like text: evil.com"]);
	});
});

describe("state", () => {
	test("the first run seeds to the newest release and leaves nothing pending", () => {
		const state = seedState(releases);
		expect(state.postedTags).toEqual([releases.at(-1)?.tag ?? ""]);
		expect(pendingReleases(releases, state)).toEqual([]);
	});

	test("newer releases are pending oldest first and leave once posted", () => {
		const older = releases.slice(0, -2);
		let state = seedState(older);
		const pending = pendingReleases(releases, state);
		expect(pending.map((release) => release.tag)).toEqual(releases.slice(-2).map((release) => release.tag));

		for (const release of pending) state = markPosted(state, release);
		expect(pendingReleases(releases, state)).toEqual([]);
		// Still nothing pending after old tags are trimmed from memory.
		expect(pendingReleases(releases, { since: state.since, postedTags: [] })).toEqual([]);
	});
});
