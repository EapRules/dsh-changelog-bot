// Publishes through Buffer's GraphQL API. Buffer posts to the X channel connected to the account,
// so no X API credentials (and no per-post X API charges) are involved.

const ENDPOINT = "https://api.buffer.com";
// Fallback for when Buffer refuses the immediate mode: schedule the post a short moment ahead.
const FALLBACK_DELAY_MS = 60 * 1000;

export class BufferError extends Error {
	constructor(
		message: string,
		readonly code?: string,
	) {
		super(message);
		this.name = "BufferError";
	}
}

type GraphQLResponse<T> = {
	data?: T | null;
	errors?: Array<{ message: string; extensions?: { code?: string } }>;
};

export function bufferConfigured(): boolean {
	return Boolean(process.env.BUFFER_API_KEY);
}

async function graphql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
	const apiKey = process.env.BUFFER_API_KEY;
	if (!apiKey) throw new BufferError("Missing BUFFER_API_KEY", "UNAUTHORIZED");

	const response = await fetch(ENDPOINT, {
		method: "POST",
		headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
		body: JSON.stringify({ query, variables }),
	});

	if (response.status === 429) {
		const retryAfter = response.headers.get("retry-after");
		throw new BufferError(`Buffer rate limit hit; retry after ${retryAfter ?? "?"}s`, "RATE_LIMIT_EXCEEDED");
	}

	// Buffer answers GraphQL-level failures with HTTP 200 and an `errors` array.
	let body: GraphQLResponse<T>;
	try {
		body = (await response.json()) as GraphQLResponse<T>;
	} catch {
		throw new BufferError(`Buffer returned a non-JSON response (HTTP ${response.status})`);
	}
	const first = body.errors?.[0];
	if (first) throw new BufferError(`Buffer API error: ${first.message}`, first.extensions?.code);
	if (!response.ok || !body.data) throw new BufferError(`Buffer request failed (HTTP ${response.status})`);
	return body.data;
}

type Channel = { id: string; name: string; service: string };

async function listChannels(): Promise<Channel[]> {
	const account = await graphql<{ account: { organizations: Array<{ id: string }> } }>(
		"query GetOrganizations { account { organizations { id name } } }",
	);
	const channels: Channel[] = [];
	for (const organization of account.account.organizations) {
		// The id is inlined, as in Buffer's own examples: the input type's name is not documented.
		const result = await graphql<{ channels: Channel[] }>(
			`query GetChannels { channels(input: { organizationId: ${JSON.stringify(organization.id)} }) { id name service } }`,
		);
		channels.push(...result.channels);
	}
	return channels;
}

/** The X channel to post to: BUFFER_CHANNEL_ID if set, otherwise the account's only X channel. */
function pickChannel(channels: Channel[]): Channel {
	const configured = process.env.BUFFER_CHANNEL_ID;
	if (configured) {
		const match = channels.find((channel) => channel.id === configured);
		if (!match) throw new BufferError(`BUFFER_CHANNEL_ID ${configured} is not a channel of this Buffer account`);
		return match;
	}
	const xChannels = channels.filter((channel) => channel.service === "twitter");
	const [only] = xChannels;
	if (xChannels.length === 1 && only) return only;
	const found = xChannels.map((channel) => `${channel.name} (${channel.id})`).join(", ") || "none";
	throw new BufferError(`Expected one X channel in Buffer, found: ${found}. Set BUFFER_CHANNEL_ID.`);
}

export async function resolveChannelId(): Promise<string> {
	// A configured id is trusted as is, so a normal run costs no extra requests.
	return process.env.BUFFER_CHANNEL_ID || pickChannel(await listChannels()).id;
}

/** Read-only connection test: proves the API key works and names the channel posts would go to. */
export async function checkBuffer(): Promise<string> {
	const channel = pickChannel(await listChannels());
	const modes = await shareModes();
	const immediate = modes.length === 0 ? "unknown" : modes.includes("shareNow") ? "yes" : "no";
	return [
		`Buffer OK: posts go to "${channel.name}" (${channel.service}, channel ${channel.id})`,
		`Share modes: ${modes.join(", ") || "not readable"} · immediate publish available: ${immediate}`,
	].join("\n");
}

type CreatePostResult = {
	createPost: { post?: { id: string; status?: string; dueAt?: string }; message?: string };
};

async function createPost(input: Record<string, unknown>): Promise<string> {
	const result = await graphql<CreatePostResult>(
		`mutation CreatePost($input: CreatePostInput!) {
			createPost(input: $input) {
				... on PostActionSuccess { post { id status dueAt } }
				... on MutationError { message }
			}
		}`,
		{ input },
	);
	const id = result.createPost.post?.id;
	// Validation and plan-limit failures arrive as a typed error inside `data`.
	if (!id) throw new BufferError(`Buffer rejected the post: ${result.createPost.message ?? "no reason given"}`, "REJECTED");
	return id;
}

// Codes after which retrying in another mode cannot help.
const FINAL_CODES = new Set(["UNAUTHORIZED", "FORBIDDEN", "RATE_LIMIT_EXCEEDED"]);

/**
 * Publishes one post right away (`shareNow`) and returns Buffer's post id. If Buffer refuses that
 * mode, the post is scheduled one minute ahead instead. A refusal means no post was created, so
 * the second attempt cannot duplicate it; a network failure is not retried for that reason.
 */
export async function publishToBuffer(channelId: string, text: string, now = new Date()): Promise<string> {
	const base = { text, channelId, schedulingType: "automatic" };
	try {
		return await createPost({ ...base, mode: "shareNow" });
	} catch (error) {
		if (!(error instanceof BufferError) || (error.code && FINAL_CODES.has(error.code))) throw error;
		console.error(`[buffer] immediate publish refused (${error.message}); scheduling instead`);
	}
	return createPost({
		...base,
		mode: "customScheduled",
		dueAt: new Date(now.getTime() + FALLBACK_DELAY_MS).toISOString(),
	});
}

/** The publishing modes Buffer's schema offers, read by introspection. Empty if unavailable. */
async function shareModes(): Promise<string[]> {
	try {
		const result = await graphql<{ __type: { enumValues: Array<{ name: string }> } | null }>(
			'query ShareModes { __type(name: "ShareMode") { enumValues { name } } }',
		);
		return result.__type?.enumValues.map((value) => value.name) ?? [];
	} catch {
		return [];
	}
}
