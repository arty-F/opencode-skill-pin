# OpenCode Skill Pin

Keep activated skills in a **separate system block**, intact across compaction
and session restarts. For **OpenCode 2.5.1** (also tested with 2.3.2).

## Context layout

After compaction:

```text
Without plugin                     With Skill Pin
──────────────────────────────     ──────────────────────────────
SYSTEM                             SYSTEM
  OpenCode + AGENTS.md                OpenCode + AGENTS.md
  Skill catalog (descriptions)        Skill catalog (descriptions)
                                     <pinned_skills>
                                       Full skill instructions
                                     </pinned_skills>
HISTORY                            HISTORY
  Summary + retained history         Summary + retained history
    Skill text may be shortened        Activation confirmation
    or omitted                         Full text stays in SYSTEM
  Current task                       Current task
```

Only successfully activated skills are pinned: automatic `skill` calls and
explicit `@skill` attachments. One copy per ID.

**Prompt cache.** The pinned block precedes the whole history, so any change to it
would rewrite the provider's prompt cache for the entire session. The block is
therefore frozen per epoch, from session start or a checkpoint to the next checkpoint:

- A skill activated mid-epoch stays in history as its normal full result and is
  pinned from the next compaction on. An `@skill` in a session's first message is
  pinned at once.
- Edits to `SKILL.md` or its folder, catalog overrides, and permission changes
  take effect at the next compaction, when the cache resets anyway.
- Compaction and keep-alive requests get the same block as working requests, so
  they reuse the cache too.

## Install

Add this entry to `plugins` in your `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["github:arty-F/opencode-skill-pin"],
}
```

OpenCode installs the package and its dependencies. No local clone or build is needed.
Activate skills normally.

For global installation: `opencode plugin add github:arty-F/opencode-skill-pin`.

**Scope:** verified with 2.3.2 and 2.5.1 summary compaction. Install before activation;
previously lost activations cannot be recovered. Pins consume context space.
Skills longer than OpenCode's tool output limit (2000 lines / 50 KB) are truncated
in history until the next compaction pins them in full.

## Development

```sh
bun install --frozen-lockfile
bun run check
```

`bun run check` runs formatting, type checks, build, and integration tests against
real OpenCode requests with a local mock provider; no paid model calls.
Set `SKILL_PIN_OPENCODE_BIN` to also test packed and Git installations against the
installed executable, including compaction and process restart. The Git test installs
from a temporary repository using OpenCode's native installer and downloads dependencies.
A scheduled CI job repeats all tests against the latest OpenCode release and CLI, so an
incompatible release fails CI before it is installed locally.

Rebuild with `bun run build:dist` and commit `dist/` with source changes. Git installs
use these files directly; CI checks that the committed build is up to date.

[MIT](LICENSE) · [Third-party notice](NOTICE)
