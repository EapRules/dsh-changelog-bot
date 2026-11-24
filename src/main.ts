// Entry point. Dry-run by default: nothing is published and no state is written without --post.
//
//   bun run src/main.ts            preview the releases that would be posted
//   bun run src/main.ts --last 3   preview the three newest releases, whatever the state says
//   bun run src/main.ts --post     publish pending releases and record them in .state/
//   bun run src/main.ts --check    test the publisher's credentials; posts and writes nothing
//
// Posts go out through Buffer by default (one post with the link). DSH_PUBLISHER=x uses the X API
// directly (a two-post thread).

import { BufferError, bufferConfigured, checkBuffer, publishToBuffer, resolveChannelId } from "./buffer";
import { composePost, composeThread, weightedLength } from "./compose";
import { fetchReleases, type Release } from "./releases";
import { markPosted, pendingReleases, readState, seedState, writeState } from "./state";
import { pickHighlights } from "./summarize";
import { missingCredentials, postThread, xClient } from "./x";

const DEFAULT_MAX_POSTS_PER_RUN = 3;

type PublisherName = "buffer" | "x";

/** Buffer is the default route; DSH_PUBLISHER=x posts straight through the X API instead. */
function publisherName(): PublisherName {
	const choice = (process.env.DSH_PUBLISHER || "buffer").toLowerCase();
	if (choice !== "buffer" && choice !== "x") throw new Error(`DSH_PUBLISHER must be "buffer" or "x", got "${choice}"`);
	return choice;
}

type Options = { post: boolean; check: boolean; last: number | null };

function parseArgs(argv: string[]): Options {
	const options: Options = { post: false, check: false, last: null };
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--post") options.post = true;
		else if (arg === "--check") options.check = true;
		else if (arg === "--last") {
			const count = Number(argv[index + 1]);
			if (!Number.isInteger(count) || count < 1) throw new Error("--last needs a positive number");
			options.last = count;
			index += 1;
		} else throw new Error(`Unknown argument: ${arg}`);
	}
	if (options.post && options.last !== null) throw new Error("--last is preview only; drop --post");
	if (options.check && (options.post || options.last !== null)) throw new Error("--check runs alone");
	return options;
}

async function buildThread(release: Release, publisher: PublisherName): Promise<{ posts: string[]; source: string }> {
	const { highlights, source } = await pickHighlights(release);
	const posts = publisher === "buffer" ? [composePost(release, highlights)] : composeThread(release, highlights);
	return { posts, source };
}

/** Returns a function that publishes one release, after checking the route's credentials. */
async function connectPublisher(publisher: PublisherName): Promise<(posts: string[]) => Promise<string>> {
	if (publisher === "buffer") {
		if (!bufferConfigured()) throw new Error("Cannot post, missing: BUFFER_API_KEY");
		const channelId = await resolveChannelId();
		return async (posts) => {
			const [text] = posts;
			if (!text) throw new Error("Nothing to publish");
			return `buffer post ${await publishToBuffer(channelId, text)}`;
		};
	}
	const missing = missingCredentials();
	if (missing.length > 0) throw new Error(`Cannot post, missing: ${missing.join(", ")}`);
	const client = xClient();
	return (posts) => postThread(client, posts);
}

function printThread(release: Release, posts: string[], source: string): void {
	console.log(`\n=== ${release.tag} · ${release.publishedAt} · highlights: ${source}`);
	for (const [index, post] of posts.entries()) {
		console.log(`--- post ${index + 1}/${posts.length} (${weightedLength(post)}/280)`);
		console.log(post);
	}
}

async function main(): Promise<void> {
	const options = parseArgs(process.argv.slice(2));
	const publisher = publisherName();

	if (options.check) {
		if (publisher === "buffer") {
			if (!bufferConfigured()) throw new Error("Check failed, missing: BUFFER_API_KEY");
			console.log(await checkBuffer());
		} else {
			const missing = missingCredentials();
			if (missing.length > 0) throw new Error(`Check failed, missing: ${missing.join(", ")}`);
			console.log("X credentials are set. They are only exercised by a real post.");
		}
		return;
	}

	const releases = await fetchReleases();

	if (options.last !== null) {
		for (const release of releases.slice(-options.last)) {
			const { posts, source } = await buildThread(release, publisher);
			printThread(release, posts, source);
		}
		return;
	}

	let state = await readState();
	if (!state) {
		state = seedState(releases);
		if (options.post) {
			await writeState(state);
			console.log(`First run: starting after ${state.postedTags[0] ?? "nothing"}. Nothing posted.`);
		} else {
			console.log(`No state yet. The first --post run starts after ${state.postedTags[0] ?? "nothing"} and posts nothing.`);
		}
		return;
	}

	const maxPosts = Number(process.env.DSH_MAX_POSTS_PER_RUN) || DEFAULT_MAX_POSTS_PER_RUN;
	const pending = pendingReleases(releases, state);
	if (pending.length === 0) {
		console.log(`No new release. Newest upstream: ${releases.at(-1)?.tag ?? "none"}`);
		return;
	}
	if (pending.length > maxPosts) {
		console.log(`${pending.length} releases pending; handling the oldest ${maxPosts} this run.`);
	}

	if (!options.post) {
		for (const release of pending.slice(0, maxPosts)) {
			const { posts, source } = await buildThread(release, publisher);
			printThread(release, posts, source);
		}
		console.log("\nDry run: nothing was posted. Use --post to publish.");
		return;
	}

	const publish = await connectPublisher(publisher);

	for (const release of pending.slice(0, maxPosts)) {
		const { posts, source } = await buildThread(release, publisher);
		const result = await publish(posts);
		// Saved after every release, so a later failure never causes a repost.
		state = markPosted(state, release);
		await writeState(state);
		printThread(release, posts, `${source} · ${result}`);
	}
}

main().catch((error: unknown) => {
	if (error instanceof BufferError && error.code) console.error(`[buffer] ${error.code}`);
	console.error(error instanceof Error ? error.message : String(error));
	process.exit(1);
});
