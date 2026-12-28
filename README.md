# bitsocial-indexer

A neutral, self-hostable **crawler + search/index API + web UI** for the
[Bitsocial](https://bitsocial.net) network.

It connects to a [`bitsocial-cli`](https://github.com/bitsocialnet/bitsocial-cli)
daemon over PKC RPC, indexes the communities **you** configure into a local
SQLite database, and exposes them through a REST + full-text-search API and an
optional server-rendered web UI.

> **It ships empty.** Out of the box the indexer knows about **zero**
> communities and shows nothing — the operator decides what to index. Point it
> at a list of communities and it becomes a search engine / archive for exactly
> those.

This is the engine. A concrete deployment — choosing which communities to
index, re-skinning the UI, adding ads or analytics — is layered on top as a
separate project (see [Running your own instance](#running-your-own-instance)).

---

## Architecture

```
   Bitsocial network  (IPFS / IPNS / pubsub)
            │
   bitsocial-cli daemon  (PKC RPC, ws://localhost:9138)
            │  @pkcprotocol/pkc-js
 ┌──────────┴───────────────────────────────────┐
 │  server/   — crawler + API (one Node service) │
 │    crawler ──▶ SQLite + FTS5 ──▶ Fastify API  │
 └──────────┬───────────────────────────────────┘
            │  REST + search (the integration seam)
   ┌────────┴────────┐
   │                 │
 webui/        any external client
 (Next.js,     (e.g. a Bitsocial app's
  bitsocial.net  in-app /search board just
  skin)          calls the API)
```

The **API is the product surface.** The bundled `webui` is one consumer; a
Bitsocial client adding in-app search is another — it just calls the same
endpoints, no shared frontend code.

| Part | Stack |
|------|-------|
| `server/` | Node 22, TypeScript (ESM), [Fastify](https://fastify.dev) 5, [better-sqlite3](https://github.com/WiseLibs/better-sqlite3) + FTS5, [`@pkcprotocol/pkc-js`](https://github.com/pkcprotocol/pkc-js) |
| `webui/`  | Next.js 15 (App Router, SSR for SEO), React 19, Bitsocial brand tokens |

## Quickstart

```bash
# 1. API server  (http://localhost:4000)
cd server
npm install
npm run seed     # optional: load demo communities + posts so the UI isn't empty
npm run dev

# 2. Web UI  (http://localhost:3000)  — in another terminal
cd webui
npm install
npm run dev
```

Without `npm run seed`, the server starts with **no communities** and the UI
shows its empty / onboarding state — which is the real default. Configure
communities (below) to index live content.

## Configuration

All config is environment variables (see [`server/.env.example`](server/.env.example)).

### `server/`

| Var | Default | Meaning |
|-----|---------|---------|
| `COMMUNITIES` | _(empty)_ | Comma-separated community addresses to index, e.g. `art.bso,tech.bso` |
| `COMMUNITIES_SOURCE` | _(empty)_ | URL/path to a JSON list of community addresses (e.g. a client's directory). Overrides/augments `COMMUNITIES`. |
| `COMMUNITIES_RELOAD_MS` | `300000` | How often `COMMUNITIES_SOURCE` is re-read. Added communities are scheduled at once; dropped ones stop being crawled (see below). Also how often a failed `DIRECTORY_DEFAULTS_SOURCE` read is retried. |
| `PKC_RPC_URL` | `ws://localhost:9138` | The `bitsocial-cli` daemon RPC endpoint |
| `DB_PATH` | `./data/indexer.db` | SQLite file (`:memory:` for ephemeral) |
| `CRAWL_INTERVAL_MS` | `60000` | How often each community is refreshed (one crawl pass per interval) |
| `CRAWL_CONCURRENCY` | `4` | Maximum communities crawled at once |
| `CRAWL_TIMEOUT_MS` | `300000` | Hard timeout for one community crawl; a timeout resets the RPC client |
| `ALLOWED_ORIGINS` | `*` | CORS allow-list, comma-separated (`*` = any origin — fine for a public read-only API). An entry may contain `*` as a wildcard, e.g. `https://*.seedit.localhost` matches every branch-scoped dev origin. `CORS_ORIGIN` is accepted as a legacy fallback. |
| `BLOCKLIST_SOURCE` | _(empty)_ | Path to a JSON file of CIDs to take down (operator blocklist, see below). |
| `DIRECTORY_DEFAULTS_SOURCE` | _(empty)_ | URL/path to a client's `*-directories-defaults.json`, which states `features.safeForWork` per directory code (see below). |
| `NSFW_OVERRIDES_SOURCE` | _(empty)_ | Path to a JSON file of operator NSFW verdicts per community (see below). |

If neither `COMMUNITIES` nor `COMMUNITIES_SOURCE` is set, the crawler stays
idle and the indexer serves nothing. That is intentional.

The list is the crawl schedule, re-read every `COMMUNITIES_RELOAD_MS`, so a
source such as a [bitsocial-discovery](https://github.com/bitsocialnet/bitsocial-discovery)
filter takes effect without a restart. A community that leaves the list stops
being crawled; what was already archived for it stays served until the
blocklist takes it down. A source that cannot be read (network error, HTTP
error, anything that is not a list) changes nothing, so an outage never
unschedules everything; only a real empty list does.

#### Takedowns (`BLOCKLIST_SOURCE`)

An archive keeps serving content after it disappears from the source network,
so upstream moderation can no longer reach it — takedown requests (DMCA,
illegal content) need an operator-side mechanism. Point `BLOCKLIST_SOURCE` at
a JSON file where each entry is a bare CID string or
`{ "cid": "…", "scope": "comment" | "thread", "reason": "…" }` (`scope`
defaults to `comment`; `thread` takes down a post **and all its replies** by
the post's CID). Add a CID to the file and it is redacted within a minute —
the file is re-read whenever it changes, no restart needed; remove the entry
and the stored content is served again (the redaction never destroys the
archived data). Takedowns that came with an imported snapshot are the
exception: they stay (see [Importing a snapshot](#importing-a-snapshot)).

A file that will not load (invalid JSON, unreadable, or behind
a directory the server cannot read) keeps the last list that loaded; only a
file that does not exist empties the list. At startup there is no list to
keep, so such a file stops the server from starting, while an absent file
starts it with an empty list. Blocklisted comments leave listings and search
but stay in threads as redacted tombstones, marked `takedown: 1` (plus the
optional `takedown_reason`) on the API so UIs can distinguish them from
upstream moderation, and they stay redacted across re-crawls. The bundled web
UI shows them as `[removed — takedown request]` and documents the policy on
its `/legal` page (see `CONTACT_EMAIL` below).

#### NSFW communities

A community declares its own status through the protocol:
`community.features.safeForWork` is an **optional** boolean, so it has three
states — `true`, `false`, and never set. `safeForWork === false` is the
owner-declared way of saying "this community is NSFW".

Each indexed community gets both the raw declaration (`safe_for_work`: `1`, `0`
or `null`) and a resolved `nsfw` flag on `GET /api/communities` (and
`/api/communities/:address`). The resolution takes four signals, **highest
precedence first**:

1. **Operator override** — `NSFW_OVERRIDES_SOURCE`, a JSON file where each entry
   is a bare address or `{ "address": "…", "nsfw": false, "reason": "…" }`.
   `nsfw` defaults to `true`, and an explicit `false` clears the flag, so a bad
   verdict is correctable. Like the blocklist, the file is re-read whenever it
   changes — no restart needed — and a file that exists but will not load stops
   the server from starting.
2. **`community.features.safeForWork`** — the owner's own declaration, read off
   the community on every crawl. `false` → NSFW, `true` → not, unset → the next
   signal decides.
3. **The directory the address is listed under** — `DIRECTORY_DEFAULTS_SOURCE`
   (below), for the many communities whose owner never set the feature.
4. **Inference from content** — any served comment in the community carrying
   the protocol's `nsfw` flag means the community accepts NSFW content. A
   flagged comment that was removed, deleted, taken down or sent back to the mod
   queue no longer counts.

An unset `safeForWork` is never read as either verdict: it falls through, and
only the last signal (inference) is allowed to answer with a plain boolean.

##### Directory verdicts (`DIRECTORY_DEFAULTS_SOURCE`)

Bitsocial clients state a *directory's* SFW status once, by directory code, in
their `<prefix>-directories-defaults.json` — this is how 5chan knows `/f/` and
`/b/` are NSFW while `/3/` and `/a/` are not. The sibling
`<prefix>-<code>-directory.json` files hold that directory's candidate
addresses. Point `DIRECTORY_DEFAULTS_SOURCE` at the defaults file and the
crawler reads both, giving every address listed under a directory that
directory's `features.safeForWork`:

```
DIRECTORY_DEFAULTS_SOURCE=https://raw.githubusercontent.com/bitsocialnet/lists/master/5chan-directories/5chan-directories-defaults.json
```

Sibling file names follow the convention that repo documents, so one setting
reaches every directory. A directory that states no `safeForWork`, or an address
in no directory at all, contributes nothing and falls through to inference. Both
files are read once, when the crawler starts, even an idle one. A read that
fails (the defaults file, or any directory's list) is retried every
`COMMUNITIES_RELOAD_MS` until every list has been read. Until then, after a
restart too, NSFW verdicts apply as they are read, a retry keeps the ones an
earlier attempt read, and none is lowered: a community keeps the NSFW flag
stored from the last run unless its operator override or its own
`safeForWork` says otherwise. A directory's list that the source reports
missing (HTTP 404, or no such file) is not a failed read: that directory names
no address.

`GET /api/search?nsfw=` filters on the result: `false` (**the default**) drops
anything NSFW — the comment is flagged, or its community is — and `true`
includes it. Listings (`/api/posts`) and the sitemap are not filtered.

### `webui/`

| Var | Default | Meaning |
|-----|---------|---------|
| `INDEXER_API` | `http://localhost:4000` | Where the UI reads the API from (server-side fetch) |
| `SITE_NAME` | `Bitsocial` | Instance name in the header / page titles |
| `SITE_BADGE` | `Indexer` | Small pill next to the name (empty to hide) |
| `SITE_URL` | `http://localhost:3000` | Public origin of the web UI — canonical URLs, OpenGraph tags, `robots.txt`, sitemaps |
| `THEME` | `default` | UI skin: `default` (Bitsocial dark) or `5chan` (classic imageboard look) |
| `BRAND_TEXT` | _(empty)_ | Optional footer attribution line, e.g. `A Bitsocial Forge product`. Unset = nothing rendered |
| `BRAND_URL` | _(empty)_ | Makes `BRAND_TEXT` a link |
| `CONTACT_EMAIL` | _(empty)_ | Contact address for content-removal / takedown requests, shown on the `/legal` archive-policy page. Unset = the page says requests are handled by the instance operator |
| `SHOW_NSFW` | `false` | Whether this instance's search returns NSFW results. The UI sends the value on every query, so an archive of boards that are NSFW by design opts in with `SHOW_NSFW=true` rather than silently inheriting the API's safe default |

The web UI serves its own `robots.txt` and a `sitemap.xml` **sitemap index**
(one child sitemap per community, capped at the 5,000 most recent posts each,
enumerated through the paginated `/api/posts` listing and cached for an hour).

## API

CORS-enabled so browser clients can call it directly.

| Endpoint | Description |
|----------|-------------|
| `GET /api/health` | Status + index counts |
| `GET /api/communities` | Indexed communities + post counts + `last_activity_at` + resolved `nsfw` flag + declared `safe_for_work`. Most posts first; `?sort=new` = most recently added to this index, `?sort=active` = latest visible post or reply |
| `GET /api/posts` | Browse posts — `?community=&sort=new\|top\|replies\|old&time=hour..all&page=&limit=&replies=true` |
| `GET /api/posts/:cid` | A thread: original post + threaded replies |
| `GET /api/search` | Full-text search — `?q=&community=&sort=&time=&page=&limit=&replies=&nsfw=&status=active\|archived\|all`, plus the advanced filters below (NSFW excluded by default; status defaults to `all`). A `q` that is a comment CID is looked up by CID instead (see below) |
| `GET /sitemap.xml`, `/robots.txt` | SEO |

### Active and archived search results

`status=active`, `status=archived`, and `status=all` filter by the thread's
archive state. Omitting `status` keeps the existing `all` behavior. Filtering
happens before pagination and applies to `total`, text searches, advanced
filters, and CID lookups. `status` alone is not a search query; unknown values
return HTTP 400.

Every served comment's `archived` field uses its root post's status. A thread
is archived when the upstream root explicitly says so, or when it is absent
from a later successful, exhaustive all-time post crawl. Bounded crawls,
time-filtered pages, failed fetches, and omitted replies do not prove that a
thread was archived. An explicit upstream `archived: false` reverses the flag;
an omitted flag preserves the last known value. With no stored root, a reply
uses only its own explicit flag. Unknown status falls into `active`.

Existing databases gain a nullable `last_complete_posts_crawl_at` community
column without inferring completeness from older crawls. Until a complete
crawl succeeds, only explicit flags establish archival. The migration is
additive and retains stored content.

### Advanced search filters

`/api/search` also accepts the five old.reddit-style filters a client parses out
of its search box, so they no longer have to be passed through as literal query
text. Each is optional, and they AND together — with each other and with `q`,
`community`, `time` and `nsfw` — so a query only ever narrows:

| Param | Prefix | Matches |
|-------|--------|---------|
| `author` | `author:lena.bso` | Exactly (case-insensitively) the author's address **or** display name. Never a prefix or substring: an author is an identity, so `lena` must not stand in for `lena-imposter.bso` |
| `site` | `site:example.com` | The link's parsed **host**, subdomains included (`www.example.com` counts). Never a substring of the URL, so `https://evil.com/?r=example.com` is not a match |
| `url` | `url:ink-study` | A substring of the whole link — the path / slug / query search that `site` deliberately is not |
| `selftext` | `selftext:tokenizer` | Words in the post body, through the same full-text index `q` uses |
| `self` | `self:yes` / `self:no` | `yes` = text posts only, `no` = link posts only. Three-state: **absent means no opinion** and keeps both |

`q` may be empty when at least one filter is set: `?author=lena.bso` is a
complete query, answered newest-first since there is no relevance to rank.
`?community=…` alone is not — narrowing parameters need something to narrow, and
`/api/posts` is the listing endpoint. Only `/api/search` takes these; `/api/posts`
and the sitemap are unchanged.

### Searching by CID

A comment CID pasted into a search box is one opaque token the full-text index
can never match, so when `q` is exactly one CID — CIDv0 (`Qm…`) or CIDv1
(`bafy…`), recognised by parsing it rather than by pattern — `/api/search` looks
it up by `comments.cid` instead and returns the comment as an ordinary result
(`total: 1`); a client that already renders search results needs no change.
Only the exact `cid` matches: a CID that appears solely as a thread or parent
reference names a comment that was never indexed. Every other parameter still
narrows — `community=` must be the comment's own, `nsfw=false` still hides an
NSFW comment (a pasted CID is not a way around an instance's safe default) —
and, like `/api/posts/:cid`, a removed, deleted or taken-down comment comes back
as its redacted tombstone, though only for the bare lookup: with `author`,
`site`, `url`, `self` or `selftext` set, tombstones stay hidden as in text
search, since a yes/no answer over redacted content would leak it. A CID mixed
with other words is an ordinary text search.

## Snapshots

`npm run snapshot -- <output-dir>` (or `node dist/snapshot.js <output-dir>` in
the Docker image) writes a downloadable copy of everything the instance serves:

| File | Contents |
|------|----------|
| `communities.jsonl.gz` | One community per line, as `GET /api/communities` returns it |
| `comments.jsonl.gz` | One comment per line, as `GET /api/posts/:cid` returns it, grouped by thread with the original post first |
| `manifest.json` | Format name and version, creation time, and record count, size and SHA-256 of each file |

A snapshot holds only what the API serves. Mod-queue comments are left out.
Removed, deleted and taken-down comments stay as tombstones with their content
nulled, so threads keep their shape. With `BLOCKLIST_SOURCE` set, the file is
read again and applied on top of the takedowns already stored, so an entry the
server has not polled yet is still redacted. If that file cannot be read, no
snapshot is written. The export only reads the database. With
`BLOCKLIST_SOURCE` unset, only stored takedowns apply.

The export runs in one read transaction while the crawler keeps writing. It
never overwrites: the output directory must not exist yet, and a failed run
leaves nothing behind. In Docker, run it next to the server, for example
`docker compose exec server node dist/snapshot.js /data/snapshots/2026-11-23`.

Content taken down after a snapshot is published remains in that copy. Publish
snapshots somewhere you can replace them, and generate a new one after each
takedown.

## Importing a snapshot

`npm run import-snapshot -- <dir-or-url>` (or
`node dist/import-snapshot.js <dir-or-url>` in the Docker image) loads a
published snapshot into a fresh database. A new mirror then starts with the
source's full history, including threads already gone from the network,
instead of only what is live when it first crawls. The source is a snapshot
directory or its `manifest.json`, on disk or over HTTP(S), for example
`https://api.5archive.org/snapshots/latest/`.

Nothing is written until the manifest names format
`bitsocial-indexer-snapshot` version 1 and each file matches the size and
SHA-256 it lists. A URL is downloaded to a temporary directory first, each
file capped at its listed size. Communities and comments then go in in one
transaction that also checks the record counts, so a failed import leaves the
database as it was.

The import only accepts an empty database, with no communities and no
comments, and refuses anything else. It never merges into or overwrites what
an instance crawled itself. Run it before the server's first start; with
Docker Compose:

```bash
docker compose run --rm server node dist/import-snapshot.js https://api.5archive.org/snapshots/latest/
```

Imported comments keep their first and last seen times, `upstream_archived`,
`nsfw` and moderation flags, and each community keeps its last complete crawl
time. Threads the source had archived stay archived. A thread still live at
export time is archived after this instance's first complete crawl if it is
gone from the network by then.

Tombstones stay redacted: removed, deleted and taken-down comments are stored
with their content nulled, even if a file carries content for them. A takedown
in the snapshot is permanent here. `BLOCKLIST_SOURCE` can add takedowns but
never lifts one that came with the snapshot, and a later crawl that finds the
comment upstream does not serve it again. Your own `BLOCKLIST_SOURCE` is
applied to the imported rows during the import (an unreadable file aborts it)
and keeps working as usual afterwards. A thread-scope takedown on the source
covers the replies in the snapshot; replies this instance crawls later fall
under its own blocklist only.

A community's resolved NSFW flag is recomputed at startup from this
instance's own signals: its `NSFW_OVERRIDES_SOURCE` and
`DIRECTORY_DEFAULTS_SOURCE`, plus the declared `safeForWork` and comment
`nsfw` flags the snapshot carries.

## Running your own instance

`bitsocial-indexer` is a **tool, not a hosted service** — there is no central
instance. To run one:

1. Deploy this engine (Docker, a VPS, etc.).
2. Set `COMMUNITIES` / `COMMUNITIES_SOURCE` to the communities you want.
3. To mirror an existing archive with its full history, import its latest
   snapshot before the first start (see
   [Importing a snapshot](#importing-a-snapshot)).
4. Optionally re-skin `webui` (override the theme tokens in
   [`webui/app/globals.css`](webui/app/globals.css)) and add your own branding,
   ads, or analytics in your own deployment repo.

Because this engine is **GPL-3.0-or-later** (copyleft on *distribution*, not on
running a network service), you can run a modified, private, monetised instance
without publishing your changes — the same way Etherscan is a closed service
built on open Ethereum.

## License

[GPL-3.0-or-later](LICENSE). Brand assets belong to Bitsocial Forge.
