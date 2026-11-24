// Fetches DeepSeek Harness releases from GitHub and turns their notes into clean, post-safe data.

export const UPSTREAM_REPO = "deepseek-ai/deepseek-harness";
const TAG_PREFIX = "dsh-v";

export type Section = { title: string; items: string[] };

export type Release = {
	tag: string;
	version: string;
	/** "stable", or the prerelease label taken from the tag ("alpha", "rc", ...). */
	channel: string;
	publishedAt: string;
	url: string;
	sections: Section[];
};

export type RawRelease = {
	tag_name: string;
	draft: boolean;
	published_at: string | null;
	html_url: string;
	body: string | null;
};

export function parseTag(tag: string): { version: string; channel: string } | null {
	if (!tag.startsWith(TAG_PREFIX)) return null;
	const version = tag.slice(TAG_PREFIX.length);
	const match = /^\d+\.\d+\.\d+(?:-([a-z]+)[.\d]*)?$/i.exec(version);
	if (!match) return null;
	return { version, channel: match[1]?.toLowerCase() ?? "stable" };
}

/**
 * Makes one changelog line safe to post: no contributor credits, no @mentions (they would ping
 * unrelated X accounts), no links, no markup.
 */
export function sanitizeText(text: string): string {
	return text
		.replace(/\s+by\s+@[\w-]+(?:\s*,\s*@[\w-]+)*\.?\s*$/i, "")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/<[^>]+>/g, "")
		.replace(/https?:\/\/\S+/g, "")
		.replace(/@(?=\w)/g, "")
		// Underscores stay: the notes are full of identifiers such as web_fetch.
		.replace(/[*`]/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * Release notes are bilingual: a Chinese block, then an English block that starts at
 * `<h3 id="en-...">`. Only the English block is used.
 */
export function parseSections(body: string): Section[] {
	const lines = body.split(/\r?\n/);
	const englishStart = lines.findIndex((line) => /<h\d[^>]*\bid="en-/.test(line));
	const sections: Section[] = [];
	let current: Section | undefined;

	for (const line of lines.slice(Math.max(englishStart, 0))) {
		if (/^\s*Full Changelog:/i.test(line)) break;
		if (/^\s*\[中文\]/.test(line)) continue;

		const heading = /^\s*<h\d[^>]*>(.*?)<\/h\d>\s*$/.exec(line) ?? /^\s*#{1,6}\s+(.*)$/.exec(line);
		if (heading) {
			current = { title: sanitizeText(heading[1] ?? ""), items: [] };
			sections.push(current);
			continue;
		}

		const item = /^\s*[-*]\s+(.*)$/.exec(line);
		if (item) {
			const text = sanitizeText(item[1] ?? "");
			if (!text) continue;
			if (!current) {
				current = { title: "Changes", items: [] };
				sections.push(current);
			}
			current.items.push(text);
			continue;
		}

		// Wrapped continuation of the previous bullet.
		const lastIndex = current ? current.items.length - 1 : -1;
		if (current && lastIndex >= 0 && /^\s+\S/.test(line)) {
			current.items[lastIndex] = sanitizeText(`${current.items[lastIndex]} ${line}`);
		}
	}

	return sections.filter((section) => section.items.length > 0);
}

export function toRelease(raw: RawRelease): Release | null {
	if (raw.draft || !raw.published_at) return null;
	const parsed = parseTag(raw.tag_name);
	if (!parsed) return null;
	return {
		tag: raw.tag_name,
		version: parsed.version,
		channel: parsed.channel,
		publishedAt: raw.published_at,
		url: raw.html_url,
		sections: parseSections(raw.body ?? ""),
	};
}

/** Oldest first, so several pending releases are posted in order. */
export function toReleases(raw: RawRelease[]): Release[] {
	return raw
		.map(toRelease)
		.filter((release): release is Release => release !== null)
		.sort((a, b) => a.publishedAt.localeCompare(b.publishedAt));
}

/**
 * Every upstream release is flagged `prerelease`, so this lists releases instead of using
 * `/releases/latest`, which skips prereleases.
 */
export async function fetchReleases(): Promise<Release[]> {
	const headers: Record<string, string> = {
		Accept: "application/vnd.github+json",
		"User-Agent": "dsh-changelog-bot",
	};
	const token = process.env.GITHUB_TOKEN;
	if (token) headers.Authorization = `Bearer ${token}`;

	const response = await fetch(`https://api.github.com/repos/${UPSTREAM_REPO}/releases?per_page=30`, {
		headers,
	});
	if (!response.ok) {
		throw new Error(`GitHub releases request failed: ${response.status} ${response.statusText}`);
	}
	return toReleases((await response.json()) as RawRelease[]);
}
