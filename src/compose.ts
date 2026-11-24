// Builds the X thread for a release and validates every post before it can be published.

import type { Release, Section } from "./releases";
import { sanitizeText } from "./releases";

export const MAX_POST_LENGTH = 280;
export const MAX_HIGHLIGHTS = 4;
export const MAX_HIGHLIGHT_LENGTH = 90;
const URL_WEIGHT = 23;

const URL_PATTERN = /https?:\/\/\S+/g;
const DOMAIN_SHAPED_PATTERN = /\b[\w-]+\.[a-z]{2,}\b/gi;
// Suffixes that are certainly not top-level domains, so "Node.js" stays usable.
const NOT_A_TLD = new Set([
	"cfg", "cjs", "cpp", "css", "csv", "dll", "exe", "html", "ini", "jpg", "js", "json", "jsx",
	"lock", "log", "mjs", "pdf", "png", "svg", "toml", "tsx", "txt", "vue", "wasm", "xml", "yaml", "yml",
]);

/**
 * X turns bare domain-shaped text ("evil.com", "AGENTS.md") into a link. Anything of that shape is
 * treated as a link unless its suffix is known not to be a TLD; a false positive costs one bullet.
 */
export function linkLikeTokens(text: string): string[] {
	return (text.replace(URL_PATTERN, " ").match(DOMAIN_SHAPED_PATTERN) ?? []).filter(
		(token) => !NOT_A_TLD.has(token.slice(token.lastIndexOf(".") + 1).toLowerCase()),
	);
}

/** Approximates X's weighted character count: URLs count as 23, CJK and emoji count as 2. */
export function weightedLength(text: string): number {
	let length = 0;
	const withoutUrls = text.replace(URL_PATTERN, () => {
		length += URL_WEIGHT;
		return "";
	});
	for (const char of withoutUrls.normalize("NFC")) {
		const code = char.codePointAt(0) ?? 0;
		const single =
			code <= 0x10ff ||
			(code >= 0x2000 && code <= 0x200d) ||
			(code >= 0x2010 && code <= 0x201f) ||
			(code >= 0x2032 && code <= 0x2037);
		length += single ? 1 : 2;
	}
	return length;
}

/** Returns the reasons a post must not be published; an empty list means it is safe. */
export function validatePost(text: string, allowedUrl: string): string[] {
	const problems: string[] = [];
	if (!text.trim()) problems.push("empty post");
	const length = weightedLength(text);
	if (length > MAX_POST_LENGTH) problems.push(`too long (${length} > ${MAX_POST_LENGTH})`);
	if (/@\w/.test(text)) problems.push("contains an @mention");
	for (const url of text.match(URL_PATTERN) ?? []) {
		if (url !== allowedUrl) problems.push(`unexpected URL: ${url}`);
	}
	for (const token of linkLikeTokens(text)) problems.push(`link-like text: ${token}`);
	return problems;
}

function truncate(text: string, max: number): string {
	if (text.length <= max) return text;
	const cut = text.slice(0, max - 1);
	const lastSpace = cut.lastIndexOf(" ");
	return `${(lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).replace(/[\s,;:.]+$/, "")}…`;
}

/**
 * Normalizes highlight candidates from any source (the model or the release notes). A candidate
 * carrying a link or a mention is dropped whole rather than repaired.
 */
export function cleanHighlights(candidates: string[]): string[] {
	return candidates
		.filter((candidate) => !/https?:\/\/|@\w/.test(candidate) && linkLikeTokens(candidate).length === 0)
		.map((candidate) => truncate(sanitizeText(candidate).replace(/^[•\-–]\s*/, ""), MAX_HIGHLIGHT_LENGTH))
		.filter((candidate) => candidate.length > 0)
		.slice(0, MAX_HIGHLIGHTS);
}

const SECTION_PRIORITY = ["new features", "features", "improvements", "bug fixes", "fixes"];

function sectionRank(section: Section): number {
	const index = SECTION_PRIORITY.indexOf(section.title.toLowerCase());
	return index === -1 ? SECTION_PRIORITY.length : index;
}

/** Deterministic highlights for when no model is configured: the first items, features first. */
export function fallbackHighlights(release: Release): string[] {
	const ordered = [...release.sections].sort((a, b) => sectionRank(a) - sectionRank(b));
	return cleanHighlights(ordered.flatMap((section) => section.items));
}

function headline(release: Release): string {
	const channel = release.channel === "stable" ? "" : ` (${release.channel})`;
	return `DeepSeek Harness v${release.version}${channel} has been released.`;
}

function countsLine(release: Release): string {
	return release.sections.map((section) => `${section.title}: ${section.items.length}`).join(" · ");
}

/**
 * Builds the main post: headline, change counts and as many highlights as fit before `suffix`.
 * Highlights that do not fit are dropped whole. If the richer versions fail validation it degrades
 * to the bare headline, so one odd release can never block the ones after it.
 */
function fitPost(release: Release, highlights: string[], suffix: string): string {
	const intro = [headline(release), countsLine(release)].filter(Boolean).join("\n\n");
	const isValid = (post: string) => validatePost(post, release.url).length === 0;
	let body = intro;

	const bullets = cleanHighlights(highlights);
	if (bullets.length > 0) {
		let withBullets = `${intro}\n\nHighlights:`;
		let added = 0;
		for (const bullet of bullets) {
			const candidate = `${withBullets}\n• ${bullet}`;
			if (weightedLength(candidate + suffix) > MAX_POST_LENGTH) break;
			withBullets = candidate;
			added += 1;
		}
		if (added > 0) body = withBullets;
	}
	if (!isValid(body + suffix)) body = isValid(intro + suffix) ? intro : headline(release);

	const post = body + suffix;
	const problems = validatePost(post, release.url);
	if (problems.length > 0) throw new Error(`Refusing to publish ${release.tag}: ${problems.join("; ")}`);
	return post;
}

/** One post with the release link at the end. Used where a link costs nothing extra (Buffer). */
export function composePost(release: Release, highlights: string[]): string {
	return fitPost(release, highlights, `\n\n${release.url}`);
}

/**
 * A thread of two posts, with the link alone in the second. Used with the X API, which charges
 * far more for a post that carries a link.
 */
export function composeThread(release: Release, highlights: string[]): string[] {
	const link = `Full release notes:\n${release.url}`;
	const problems = validatePost(link, release.url);
	if (problems.length > 0) throw new Error(`Refusing to publish ${release.tag}: ${problems.join("; ")}`);
	return [fitPost(release, highlights, ""), link];
}
