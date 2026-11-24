# dsh-changelog-bot

Unofficial bot that posts each new [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) release to X: what shipped, the highlights, and a link to the full notes.

Not affiliated with or endorsed by DeepSeek. "DeepSeek Harness" is a trademark of DeepSeek; following its [brand guidelines](https://github.com/deepseek-ai/deepseek-harness/blob/main/BRAND_GUIDELINES.md), this project and its X account use the "DSH" abbreviation in their names.

## What it does

Every five minutes a GitHub Action:

1. Lists the releases of `deepseek-ai/deepseek-harness` (tags `dsh-v*`, every channel: alpha, rc, stable).
2. Compares them with `.state/posted.json` and takes the ones not posted yet, oldest first.
3. Reads the English half of the bilingual release notes and strips contributor credits, `@mentions`, links and markup.
4. Picks up to four highlights. With `ANTHROPIC_API_KEY` set, Claude picks them; without it, or if the call fails, the bot takes the first items of the notes.
5. Publishes the post and commits the updated state back to the repo.

Example:

```text
DeepSeek Harness v0.2.2-rc.4 (rc) has been released.

Bug Fixes: 2

Highlights:
• Improve handling of unexpected model responses.
• Fix LiveShare failing to create shares in the desktop app.

https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.4
```

## Two ways to publish

| Route | How it posts | Cost |
| --- | --- | --- |
| **Buffer** (default) | One post, link included, through [Buffer's API](https://developers.buffer.com/). Buffer publishes it to the X channel connected to your account. | Works on Buffer's Free plan as documented in November 2026. |
| **X API** (`DSH_PUBLISHER=x`) | A two-post thread through the X API with OAuth 1.0a. The link goes alone in the second post. | X bills per post, and much more for a post with a link. Check current prices in the X developer console. |

Posts are sent with Buffer's immediate mode (`shareNow`). If Buffer refuses it, the post is scheduled one minute ahead instead. Check Buffer's current plan limits before relying on the Free plan.

## Safety rules

- **Dry-run by default.** Nothing is published and no state is written without `--post`.
- **No backlog dump.** The first `--post` run only records the newest release; posting starts with the next one.
- **Every post is validated** before it is sent: at most 280 weighted characters, no `@mentions`, no link except the release URL. A post that fails is not published.
- **Release notes are untrusted input.** The model only chooses highlights, and its output goes through the same cleaning and validation as everything else.
- **At most three releases per run** (`DSH_MAX_POSTS_PER_RUN`), and state is saved after each one.
- **Duplicates are not errors on the X route.** If X rejects a post as a duplicate, the release is marked as posted. Buffer documents no duplicate check, so there the saved state is the only guard.

## Run locally

```bash
bun install
bun run src/main.ts --last 3   # preview the three newest releases
bun run src/main.ts            # preview what the next --post run would publish
bun run src/main.ts --check    # test the publisher's credentials without posting
bun test
```

## Deploy

1. **Create the X account.** Use a name built on "DSH" (for example "DSH Changelog"), say "unofficial" in the bio, and do not use DeepSeek's logo as the avatar.
2. **Label it as automated.** In the bot account's X settings (Your account → Account information → Automation), link the account that runs it; the profile then shows "Automated by @you".
3. **Connect it to Buffer.** Create a Buffer account, add the X account as a channel, and create an API key at <https://publish.buffer.com/settings/api>.
4. **Add the repository secret** `BUFFER_API_KEY`, and optionally `ANTHROPIC_API_KEY`.
5. **Run the workflow once by hand.** That first run seeds `.state/posted.json` and posts nothing. From then on it runs every five minutes.

To use the X API instead, set the repository variable `DSH_PUBLISHER` to `x`, create an app with read and write permission in the X developer console, and add the four `X_*` secrets.

## Configuration

| Variable | Purpose |
| --- | --- |
| `BUFFER_API_KEY` | Buffer personal API key (default route) |
| `BUFFER_CHANNEL_ID` | Optional. Needed only if the Buffer account has more than one X channel |
| `DSH_PUBLISHER` | Optional. `buffer` (default) or `x` |
| `X_API_KEY`, `X_API_SECRET` | X app credentials (X route only) |
| `X_ACCESS_TOKEN`, `X_ACCESS_TOKEN_SECRET` | OAuth 1.0a tokens of the bot account (X route only) |
| `ANTHROPIC_API_KEY` | Optional. Enables Claude-picked highlights |
| `DSH_MODEL` | Optional. Claude model; defaults to `claude-opus-5-5` |
| `DSH_MAX_POSTS_PER_RUN` | Optional. Releases handled per run; defaults to 3 |
| `GITHUB_TOKEN` | Optional. Raises GitHub API rate limits; Actions provides it |

Releases with fewer than four changes never call the model: the notes are short enough to post as they are.
