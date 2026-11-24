// Publishes a thread to X with OAuth 1.0a user credentials.

import { ApiError, Client, OAuth1 } from "@xdevplatform/xdk";

const CREDENTIAL_VARS = ["X_API_KEY", "X_API_SECRET", "X_ACCESS_TOKEN", "X_ACCESS_TOKEN_SECRET"] as const;

export function missingCredentials(): string[] {
	return CREDENTIAL_VARS.filter((name) => !process.env[name]);
}

function requiredEnv(name: (typeof CREDENTIAL_VARS)[number]): string {
	const value = process.env[name];
	if (!value) throw new Error(`Missing ${name}`);
	return value;
}

export function xClient(): Client {
	return new Client({
		oauth1: new OAuth1({
			apiKey: requiredEnv("X_API_KEY"),
			apiSecret: requiredEnv("X_API_SECRET"),
			accessToken: requiredEnv("X_ACCESS_TOKEN"),
			accessTokenSecret: requiredEnv("X_ACCESS_TOKEN_SECRET"),
			callback: "oob",
		}),
	});
}

// Assumed shape of X's duplicate-content rejection (403 mentioning "duplicate"); not verified
// against the live API. A mismatch only means the run fails instead of skipping the release.
function isDuplicate(error: unknown): boolean {
	return (
		error instanceof ApiError &&
		error.status === 403 &&
		/duplicate/i.test(`${error.message} ${JSON.stringify(error.data ?? "")}`)
	);
}

export type ThreadResult = "posted" | "duplicate";

/**
 * Posts the first entry, then the rest as replies. X rejecting the first post as a duplicate
 * means an earlier run already published it, so the release counts as done. A failed reply does
 * not fail the release either: the announcement is out, and retrying would post it twice.
 */
export async function postThread(client: Client, posts: string[]): Promise<ThreadResult> {
	let replyTo: string | undefined;

	for (const [index, text] of posts.entries()) {
		try {
			const response = await client.posts.create({
				text,
				...(replyTo ? { reply: { inReplyToTweetId: replyTo } } : {}),
			});
			const id = response.data?.id;
			if (!id) throw new Error(`X returned no post id: ${JSON.stringify(response.errors ?? [])}`);
			replyTo = id;
		} catch (error) {
			if (index === 0) {
				if (isDuplicate(error)) return "duplicate";
				throw error;
			}
			console.error(`[x] reply ${index + 1}/${posts.length} failed: ${error instanceof Error ? error.message : String(error)}`);
			break;
		}
	}
	return "posted";
}
