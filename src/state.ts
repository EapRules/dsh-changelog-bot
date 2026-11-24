// Remembers which releases were already posted. The workflow commits this file back to the repo.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Release } from "./releases";

export const STATE_FILE = ".state/posted.json";
const MAX_REMEMBERED_TAGS = 200;

export type State = {
	/** Releases published at or before this moment are never posted. */
	since: string;
	postedTags: string[];
};

export async function readState(file = STATE_FILE): Promise<State | null> {
	let text: string;
	try {
		text = await readFile(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	const parsed = JSON.parse(text) as Partial<State>;
	if (typeof parsed.since !== "string" || !Array.isArray(parsed.postedTags)) {
		// Failing loudly beats re-seeding silently, which would skip or repeat releases.
		throw new Error(`${file} is malformed; fix or delete it`);
	}
	return { since: parsed.since, postedTags: parsed.postedTags.map(String) };
}

export async function writeState(state: State, file = STATE_FILE): Promise<void> {
	await mkdir(dirname(file), { recursive: true });
	const trimmed: State = { since: state.since, postedTags: state.postedTags.slice(-MAX_REMEMBERED_TAGS) };
	await writeFile(file, `${JSON.stringify(trimmed, null, "\t")}\n`);
}

/** First run: start from the newest existing release so the backlog is never dumped on X. */
export function seedState(releases: Release[]): State {
	const newest = releases.at(-1);
	return { since: newest?.publishedAt ?? new Date(0).toISOString(), postedTags: newest ? [newest.tag] : [] };
}

export function pendingReleases(releases: Release[], state: State): Release[] {
	const posted = new Set(state.postedTags);
	return releases.filter((release) => release.publishedAt > state.since && !posted.has(release.tag));
}

/**
 * Releases are posted oldest first, so `since` can advance with each one. That keeps the bot
 * correct after old tags are trimmed from `postedTags`.
 */
export function markPosted(state: State, release: Release): State {
	return {
		since: release.publishedAt > state.since ? release.publishedAt : state.since,
		postedTags: [...state.postedTags, release.tag],
	};
}
