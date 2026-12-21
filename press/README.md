# The press

One plain Node script that makes the daily edition, run on the Mac by launchd.
No agent drives it and it needs no API keys: every model call goes through
Hermes on Nick's subscriptions. An edition is published the way it always has
been, as files in this repository, with one commit and push per run.

```
pick -> brief -> plate -> map -> assemble -> write -> smoke -> park -> push -> tell
```

| Step | What it does | Model calls |
|---|---|---|
| pick | Newest saved bookmark that is unused and has a fetchable image | 0 |
| brief | Reads the source image and writes the scene brief (also says if the image is unusable) | 1 |
| plate | Generates the landscape plate | 1 |
| map | Finds the source-bearing mark in the plate | 1 |
| supporting | Only with `PRESS_SUPPORTING_WINDOWS=1`: places 0-5 more saved sources on other marks | 0-1 |
| ingredients | Only with `PRESS_PLATE_INGREDIENTS=1`, before brief: picks 0-3 other recent saves to plant in the plate (replaces supporting) | 0-1 |
| assemble | Writes the edition package the viewer already reads | 0 |
| write | Writes the files under `public/editions/` | 0 |
| smoke | Loads the package with the viewer's own loader | 0 |
| park | Schedules it for 4:00 AM Detroit time | 0 |
| push | One commit and `git push` | 0 |
| tell | One Telegram message | 0 |

A normal run makes three model calls, all through Hermes on this Mac:

- **plate**: the Hermes image provider (the profile's `image_gen`, today
  `gpt-image-2-medium` on the ChatGPT subscription), called through
  `scripts/lib/hermes_image_generate.py`, the helper the old press already uses.
- **brief** and **map**: one bounded `hermes chat` question each (`--oneshot`,
  `--ignore-rules`, the vision tool only, at most three turns), answered by the
  profile's models (today Claude Opus on the Claude subscription). Hermes reads
  the image with its vision tool, so the model that sees the image answers.

Each call is tried twice. If it still fails the build stops with one Telegram
message and the next scheduled run tries again: an edition is built a day
ahead, so it has several retries before it would be late. There is no second
provider.

Why `hermes chat` and not a direct call for brief and map: Hermes' one-call
client (`agent.auxiliary_client.call_llm`) cannot be loaded from a helper
script on this Mac, because it restarts into Hermes' managed Python, which the
helper's interpreter cannot import. The image provider does not have that
problem. The bounded CLI question is the supported surface that reaches the
same subscription.

The trade-offs of running on the Mac:

- A Mac that is off or asleep at run time skips that run. launchd runs a missed
  job when the Mac wakes and the one-day head start covers a missed day, but a
  Mac that is off for more than a day means a late or missing edition.
- The press depends on Hermes being installed and signed in to both
  subscriptions, and on the image helper, which imports Hermes internals. A
  Hermes update can break either; the failure shows up as one Telegram message.

## Rules

- Only the smoke step blocks an edition: if the viewer could not load the
  package, nothing is parked and its files are removed.
- Weak art is published with a note in `review.json`, `press.json` and the
  Telegram message.
- If mapping fails, the middle of the plate becomes one target.
- A source the brief call rules out is never tried again. A source whose image
  could not be fetched is tried once more, then dropped.
- Code changes go through pull requests. The press never edits code.

## Supporting windows (off unless `PRESS_SUPPORTING_WINDOWS=1`)

With the flag unset the press behaves exactly as described above. With it set,
after `map` the press adds a bounded supporting step (`press/lib/supporting.mjs`)
that never blocks an edition:

1. **Pool.** `sync-candidates` also reads the supporting lanes into
   `press/data/supporting.json` (not committed): YouTube likes
   (`00 - Capture/youtube`, `Inbox/youtube`), NTS liked-track maps
   (`nts-liked-tracks-source-map*.md`; a track's YouTube URL and its saved
   Bandcamp/SoundCloud fallback are one family) and curated museum notes
   (`00 - Capture/frontpage-intake`). Saved X bookmarks with images come from the
   bookmark list, minus the anchor and the next seven anchor candidates (kept for
   future anchors).
2. **Repeat rules.** The anchor stays one-use across the archive. A supporting
   source may repeat after 30 days, never if it was in the previous edition,
   never twice in one edition. A cooldown hit on any URL of a family (an X status
   id; an NTS track) blocks the whole family. History is the ledger (anchor and
   supporting uses) plus the published `source-bindings.json` of every edition
   in the cooldown window and the previous edition.
3. **Media.** Each nominee must fetch real media: an image (X, museum `og:image`),
   an embeddable YouTube video (oEmbed), a Bandcamp player or a SoundCloud track.
4. **Placement.** One bounded `hermes chat` vision call (step `supporting`) sees
   the plate with a numbered strip of up to eight verified candidates under it and
   returns 0-5 picks (at most 2 of them X posts, since a supporting X post can
   never anchor later). Each pick names the concrete `object` the window sits on,
   the visible `mark` on it, and a `relation`: one sentence on how the source
   relates to that object (a colour/palette/texture echo alone does not count).
   Plain checks drop picks whose object or mark is a background, surface,
   region, material, texture, light or position-only name, whose mark is not on
   the object, whose relation does not name the object or is only an echo, that
   are out of range, smaller than 44 CSS px on a 360-wide phone, larger than 45%
   of a side or 15% of the plate, cover more than 2% of the anchor, overlap each
   other or repeat a source. The viewer stacks smaller boxes on top (z_index only
   breaks ties), so the 2% overlap rule is what keeps the anchor's taps. Anchor
   overlap is the area a mark's box shares with the anchor's traced outline (the
   map's polygon) over the smaller of the two areas, so a mark may sit in an
   empty corner of a big irregular anchor's box; when the outline is missing,
   degenerate (fewer than 3 points, off the plate, self-crossing, an area that
   does not belong to the box) or just the box, the box itself is used. Zero
   picks is a valid answer.
5. **Package.** Each pick becomes a module artifact + binding in the shapes the
   viewer already reads; `press.json` lists them, the ledger records them under
   `supporting` with their date, and the Telegram message gets a `Supporting:` line.

Any failure in this step is a note in `press.json` / `review.json` and the
edition ships with the anchor only.

## Plate ingredients (off unless `PRESS_PLATE_INGREDIENTS=1`)

Supporting windows chosen after the plate rarely match it, because the plate is
drawn from one bookmark. With this flag, 0-3 other recent saves go into the
plate from the start (`press/lib/ingredients.mjs`), and each window opens on
the object that came from it. When both flags are set, ingredients replace the
supporting step.

1. **Choose, before the brief: one shared trait each.** The supporting pool,
   repeat rules, anchor exclusion, media checks and X cap of 2 are reused.
   Verified candidates are shortlisted by save date closest to the anchor's, one
   platform at a time (at most 12). One bounded `hermes chat` vision call (step
   `ingredients`) sees the anchor image with a labelled grid of the candidate
   images (no titles or post text). "Share one thing, not everything": it first
   names the anchor's subject and 3-6 literal visual TRAITS of the anchor image
   (`t1` = the signature detail only this image has), then returns 0-3
   ingredients, each naming exactly one trait id it shares, where its own image
   shows that trait, its own subject and the compact object it becomes. Plain
   checks drop a trait that is a mood, a colour or light fade on its own, a
   backdrop (floor, wall, sky) or the anchor's subject; an ingredient with a
   missing, unknown or rejected trait id, no evidence of the trait, a trait shown
   only in the save's background or as a minor detail (`trait_prominence` must
   be dominant or clear), the anchor's subject (lookalike), its own whole subject
   as the object, a second ingredient on an already used trait, a theme, title
   or caption relation, a title pun, a generic object or a literal copy (a framed
   picture, poster, screen or cover of the source). Zero is a valid answer.
2. **Plant.** The brief and the image prompt plant each ingredient as one
   distinct, nameable object that visibly carries ITS trait, re-made in the
   plate's own medium and light, separate from the anchor's feature; the anchor
   still leads. Each is asked for at a size the mark checks accept
   (`PLANTED_SIZE` in prompts.mjs): about 6-12% of the image area, at least 15%
   of the width and 20% of the height, no side over 40%, placed in an open area
   of the composition clear of the anchor's body.
3. **Find.** The map call locates the anchor and each planted object. A planted
   object that is not found, or fails the supporting mark checks (range, phone
   tap at 360 px, size, anchor overlap against the anchor's outline, overlap
   with other marks), is dropped. `ingredients_run.anchor_overlap` records
   whether the outline (`polygon`) or the box (`bbox`) was used.
4. **Ship.** Found ingredients become supporting windows on their marks, are
   recorded in the ledger as supporting uses (so they never anchor later) and in
   `press.json` `ingredients_run` (anchor subject, traits, rejected traits, and per
   planted object its trait id, trait, found or dropped; each window in
   `supporting[]` names the `trait_id` it shares),
   and the Telegram message gets the `Supporting:` line.

Any failure (choice call, brief or plate with ingredients, package) falls back
to today's anchor-only edition with a note; it never blocks an edition. The
brief may reword each planted object; a rewording that fails the object checks
(compact, not a copy of the source, not generic) keeps the chosen object. A
planted box reported off the plate is dropped, never moved onto it.

A plate that fails with planted objects (a safety refusal can be caused by one
of them) is rebuilt without them: the brief is asked again exactly as with the
flag off (its scene_prompt named every planted object), then the plate is made
from that brief with the usual two tries. So a plate failure with ingredients
costs up to 2 extra brief calls and 2 extra image calls in that run (4 image
attempts instead of 2 when the image provider is down).

## Going live without a scheduler

A built edition is committed under `public/editions/` and listed in
`public/press/parked.json` with a `go_live_at` time. The site's manifest
(`/editions/index.json`) is served through a small Pages Function that adds
every parked edition whose time has passed, so an edition goes live at 4:00 AM
whether or not anything runs at 4:00 AM. The next run folds those entries into
`public/editions/index.json`.

A parked edition's files are public from the moment they are pushed; only the
manifest hides it until its time.

Each run builds at most one edition: the earliest date from today to
today + `PRESS_LOOKAHEAD_DAYS` (default 1) that has none. Building tomorrow's
edition a day early is what gives a failed run a day to be rerun.

## Publishing, and shadow runs

The branch of the checkout the press runs in decides what a push means:

- on `main` the push is the publish (Cloudflare Pages deploys `main`);
- on any other branch (for example `press-shadow`) it is a shadow run. The
  edition is parked on that branch only, the manifest is left alone so the
  branch keeps merging cleanly with `main`, Telegram messages are tagged
  `[shadow]`, and the branch's Pages preview shows the result.

`main` requires the `runtime-qa` check, which only GitHub Actions can report,
so a direct push of an edition commit is accepted only because Nick's account
may bypass that rule. That is how the old press has pushed every edition. The
only route with no bypass is a pull request per edition, merged after the
check passes.

## Where things live

```
public/editions/index.json       the manifest
public/editions/<edition-id>/    one edition package
public/press/parked.json         built editions waiting for their go-live time
press/data/ledger.json           sources already used or ruled out (committed)
press/data/candidates.json       saved bookmarks read from the vault (not committed)
press/data/state.json            last failure notice, to avoid repeats (not committed)
press/data/supporting.json       supporting-lane notes read from the vault (flag on only; not committed)
```

The bookmark list stays out of git because this repository is public.

## Commands

```bash
npm run press -- run       # flip, then build if a date is missing
npm run press -- build --date 2026-11-12
npm run press -- flip
npm run press -- status
npx tsx press/admin.mjs seed-ledger --from public/editions --dry-run
PRESS_VAULT=<vault dir> npm run press:sync -- --dry-run
```

## Configuration (environment only)

| Variable | Purpose |
|---|---|
| `PRESS_REPO` | Checkout to write into and push from (default: the current directory) |
| `PRESS_STORE` | `local:<dir>` to write every file into one directory instead, with no git (tests, demos) |
| `PRESS_HERMES_PROFILE` | Hermes profile whose models are used (default `frontpage`) |
| `PRESS_HERMES_BIN`, `PRESS_HERMES_PYTHON`, `HERMES_AGENT_DIR` | Where Hermes lives, if not `~/.local/bin/hermes` and `~/Projects/hermes/hermes-agent` |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Where the one message goes |
| `PRESS_SITE_URL` | If set, `flip` checks the public site after an edition goes live |
| `PRESS_SEED_INDEX` | Manifest file to start from when a `local:` directory has none |
| `PRESS_LOOKAHEAD_DAYS` | How many days ahead to keep built (default 1) |
| `PRESS_REPLAY_DIR` | Answer every model call from recorded files (`brief.json`, `map.json`, `plate.png`) |
| `PRESS_RECORD_DIR` | Save live model answers in that layout |
| `PRESS_SUPPORTING_WINDOWS` | `1` adds supporting windows (see above). Unset or anything else: off |
| `PRESS_PLATE_INGREDIENTS` | `1` plants 0-3 other recent saves in the plate (see above; replaces supporting windows). Unset or anything else: off |
| `PRESS_VAULT` | Obsidian vault directory the bookmark list is read from. Keep it outside `~/Documents`, Desktop and Downloads (for example `~/Projects/nicks-mind-map`) so `node` needs no macOS privacy grant. If the directory is missing the job stops and says so on Telegram |

The only secret is the Telegram bot token, kept in a private env file outside
the repository. Pushing uses the git credentials already on the Mac. Which
models Hermes uses is set in the Hermes profile, not here.

## Install on the Mac

Nothing in this repository installs itself. One launchd job does everything:
`press/launchd/job.sh` updates the checkout from `main`, reads the bookmark
list from the vault, then runs the press. The template
`press/launchd/com.nockgarden.frontpage-press.plist` runs it six times a day
(06:20 to 21:20). The first run that finds tomorrow's edition missing builds
it; the rest are no-ops or retries.

```bash
git worktree add ../frontpage-press-live -b press-shadow origin/main   # a checkout only the press uses
cd ../frontpage-press-live && npm ci
npx tsx press/admin.mjs seed-ledger --from public/editions             # mark what the archive already used
```

Then write the private env file, fill `REPO_DIR` and `ENV_FILE` into the
plist, copy it to `~/Library/LaunchAgents/` and load it. To go live, stop the
old press and switch that checkout to `main`.

## Try it without Hermes or git

```bash
mkdir -p /tmp/press-demo/out/press /tmp/press-demo/replay
cp press/fixtures/2026-11-10-alliharvard/candidates.json /tmp/press-demo/out/press/
cp press/fixtures/2026-11-10-alliharvard/{brief,map}.json /tmp/press-demo/replay/
cp <any landscape png> /tmp/press-demo/replay/plate.png
PRESS_STORE=local:/tmp/press-demo/out PRESS_REPLAY_DIR=/tmp/press-demo/replay \
  PRESS_SEED_INDEX=public/editions/index.json npm run press -- run
```

## What is deliberately not here

No review gate, no proof registry, no recovery state, no source-fidelity gate, no
dependency audit or test suite in the daily path, no code repair. Tests run on
pull requests.
