# `data/feed.json` — Schema v1

This is the contract between `scripts/fetch_news.py` (writer) and `App.jsx` (reader).
The sample feed (`data/feed.json` in the repo at first commit, and the copy embedded in `App.jsx`), the script output, and the frontend parser all use **exactly** this shape.

- **Encoding:** UTF-8 JSON, 2-space indent.
- **Timestamps:** always ISO-8601 **UTC** with a `Z` suffix (`2026-12-17T11:02:41Z`). The frontend renders them in **ET** with `Intl.DateTimeFormat(..., { timeZone: "America/New_York" })` and labels them "ET". The word "EST" is never hardcoded.
- **Dates without time** (`next_event.date`): `YYYY-MM-DD`, interpreted as an ET calendar date.
- **Unknown values:** `null`, never omitted, unless a field is marked *optional* below.
- **Compatibility rule:** the reader must ignore unknown fields. The writer may add fields only by bumping this document. Breaking changes bump `schema_version`.

---

## Top level

| Field | Type | Description |
|---|---|---|
| `schema_version` | integer | Always `1` for this document. The frontend shows an error banner if it is a value it doesn't know. |
| `is_sample` | boolean, *optional* (default `false`) | `true` only for generated sample data (`--sample`, the first commit, or the frontend's embedded fallback). The UI shows a "Sample data" banner when it is true. |
| `generated_at` | string (UTC) | When the script finished building this feed. It is **ignored when diffing** to decide whether to commit. It drives "Last Updated" and the stale banner (more than 26 h old, from `config.digest.stale_after_hours`). |
| `watchlist_version` | string | The `version` from the `data/watchlist.json` this run used. The frontend compares it with the local watchlist to detect sync gaps. |
| `window` | object | The digest window: `{ "start": UTC, "end": UTC }`. See [Time windows](#time-windows). |
| `source_health` | array | One entry per source. See [`source_health[]`](#source_health). |
| `items` | array | Material events, one per cluster, sorted by `materiality` desc and then `published_at` desc. See [`items[]`](#items). |
| `tickers` | object | Keyed by ticker symbol. Includes every ticker in the watchlist the run used, even ones with no items. See [`tickers{}`](#tickers). |

---

## `source_health[]`

| Field | Type | Description |
|---|---|---|
| `source` | enum | `sec_edgar` \| `google_news` \| `yahoo_finance` \| `finnhub` \| `gemini` |
| `status` | enum | `ok` (no errors) \| `partial` (some tickers or requests failed) \| `failed` (enabled, but nothing succeeded) \| `disabled` (turned off in `config.json`, or its API key is missing) |
| `items_fetched` | integer | Raw items returned before filtering. For `gemini`, the number of summaries it produced. |
| `errors` | string[] | Short, secret-free messages such as `"timeout: CRWV"` or `"http 429: NVDA (retried 4x)"`. At most 20 entries. Extra errors collapse into `"…and N more"`. |

---

## `items[]`

| Field | Type | Description |
|---|---|---|
| `id` | string (12 hex chars) | A stable ID. See [Stable IDs](#stable-ids). |
| `ticker` | string | An uppercase symbol from the watchlist. |
| `event_type` | enum | `Earnings` \| `Guidance` \| `SEC Filing` \| `Investor Event` \| `M&A / Contract` \| `Executive Change` \| `Executive Statement` \| `Capital Return` \| `Insider Trade` \| `Other` |
| `sentiment` | enum | `Positive` \| `Neutral` \| `Negative` |
| `watch` | boolean | Marks an item as ambiguous or still developing. This flag is separate from sentiment. |
| `materiality` | integer 0–100 | The score after modifiers and clamping. |
| `tier` | enum | `Critical` (85–100) \| `High` (65–84) \| `Medium` (45–64) \| `Low` (25–44). It is always consistent with `materiality`. New items need at least `min_materiality` (25) to be admitted. Items already in the feed whose score decays are pruned early (see Retention below); until then they stay `Low`. |
| `headline` | string | The primary source's title with the publisher suffix stripped. |
| `what_happened` | string | One or two sentences. |
| `key_numbers` | string[] | Zero to four bullets. **Every numeric token must appear verbatim in the source text.** The script removes any bullet that fails this check. An empty array means "Not reported", and the UI renders that text. |
| `why_it_matters` | string | One sentence. |
| `summary_method` | enum | `gemini` \| `extractive` |
| `published_at` | string (UTC) | The **earliest** `published_at` across the cluster's sources. |
| `first_seen_at` | string (UTC) | When a run first emitted this item. It is preserved across runs by merging. |
| `is_new` | boolean | `true` if `first_seen_at` falls within `window` (start exclusive, end inclusive). It is recomputed every run. |
| `cluster_size` | integer ≥ 1 | Equal to `sources.length`. |
| `score_breakdown` | string[], *optional* | Human-readable audit trail, e.g. `["base earnings 90", "+10 primary source (SEC filing or company release)", "-20 older than 72 hours"]`. The UI shows it in a tooltip on the score. |
| `sources` | array | **The primary source comes first**, followed by secondaries in rank order, then by time. See below. |

### `items[].sources[]`

| Field | Type | Description |
|---|---|---|
| `title` | string | The article or filing title as published. |
| `url` | string (https) | Opens in a new tab with `rel="noopener noreferrer"`. |
| `publisher` | string | e.g. `SEC EDGAR`, `Business Wire`, `Reuters` |
| `role` | enum | `primary` (exactly one per item) \| `secondary` |
| `kind` | enum | `sec_filing` \| `press_release` \| `news` |
| `published_at` | string (UTC) | |
| `form` | string \| null, *optional* | The SEC form for `sec_filing` sources (`8-K`, `10-Q`, ...). |
| `accession` | string \| null, *optional* | The SEC accession number (`0001045810-26-000123`). Used for clustering. |

**Source rank** (lowest number wins primary): 1 `sec_filing`; 2 `press_release` (a wire service or a URL matching `company_ir_url_patterns`); 3 a tier-1 outlet (Reuters, AP, Bloomberg, WSJ, FT); 4 everything else.

---

## `tickers{}`

The key is the ticker symbol.

| Field | Type | Description |
|---|---|---|
| `name` | string | The company name from the watchlist. |
| `cik` | string \| null | A 10-digit zero-padded CIK. It comes from the watchlist override or from SEC `company_tickers.json`. `null` means the CIK could not be resolved, so EDGAR was skipped for that ticker. |
| `in_last_batch` | boolean | `true` if this run processed the ticker. The script writes `true` for every key it emits. **The frontend** treats tickers in the local watchlist that are missing from `tickers{}` as not in the batch and shows: *"Not in last batch. Commit watchlist.json."* |
| `next_event` | object \| null | `{ "type": "Earnings", "date": "YYYY-MM-DD", "source": "finnhub", "confirmed": false }`. `confirmed` is `false` unless the source marks the date as confirmed. |
| `quartr_url` | string | Built from `watchlist.quartr_url_template` (with `{ticker}` substituted). Falls back to `https://quartr.com/search?q={ticker}`. |
| `quartr_verified` | boolean | Always `false`. The UI labels the link "unverified". |

The manual links (Earnings deck, Transcript, Charts) are **not** part of the feed. The frontend stores them in `localStorage`, keyed by ticker.

---

## Time windows

- **Digest window `start`:** 4:00 PM ET on the previous NYSE trading day, or 1:00 PM ET on early-close days. Weekends and `config.digest.market_holidays` are skipped. On a Monday, the window starts Friday 4:00 PM ET. The conversion to UTC uses `zoneinfo`, so it is correct on either side of a DST change.
- **Digest window `end`:** the moment the run starts.
- **Runs after the close:** a manual run after 4:00 PM ET on a trading day uses *that day's* close as `start`.
- **Retention:** the feed only keeps items with `published_at` within the last 30 days (`config.digest.retention_days`). Retained items are removed sooner when their score has decayed: below the Medium tier once older than `config.digest.low_retention_days` (10), and below `min_materiality` once older than 3 days.
- **Score caps:** a cluster with no primary source (SEC filing or company release) is capped at 80 if a tier-1 outlet reports it, otherwise at 60 (`config.scoring.caps`). This keeps commentary from outranking confirmed events.
- **Age modifiers** are measured from `published_at` to `generated_at`, and are recomputed on every run, so a retained item's score decays: −10 after 24 hours, −20 after 72 hours, then `age_decay_per_day_after_72h` (−3) more for each further full day, never beyond `age_decay_max` (−45). The breakdown line then reads e.g. `"-29 older than 6 days"`.
- **Re-running the rules on kept items:** kept news is reclassified from its headline on every run (a no-match keeps the old label), and a kept SEC filing is reclassified once its text is fetched again. News published before the cluster's first SEC filing or company release by more than the event type's anchor window is removed from that cluster.

## Stable IDs

```
date_bucket = ET calendar date of the cluster's earliest published_at, "YYYY-MM-DD"
id = sha1(f"{ticker}|{event_type}|{normalized_primary_title}|{date_bucket}").hexdigest()[:12]
```

**Title normalization** (rules are in `config.clustering.normalization`):
1. Strip a trailing ` - Publisher` / ` | Publisher` / ` — Publisher` segment when it names the source's publisher or a known wire, aggregator, or tier-1 outlet.
2. Lowercase the title.
3. Replace every character that is not a letter, digit, or whitespace with a space.
4. Drop stopwords.
5. Join the remaining words with single spaces.

Example: `"Palantir awarded $480 million U.S. Army software contract - Reuters"` normalizes to `"palantir awarded 480 million u s army software contract"`.

**Merge rule:** each run loads the previous `feed.json`. New articles are matched against existing items first, using the clustering rules. A match appends sources, then recomputes the score, tier, and primary source. The existing `id` and `first_seen_at` stay the same. Only unmatched clusters get new IDs. Read state lives in the browser and is keyed by `id`, so it persists across runs.

## Clustering

Two articles belong to the same cluster when they have the same ticker, event types in the same `similar_event_types` group, and `published_at` values within 48 h of each other, **and** at least one of the following holds:
- their normalized titles have `difflib.SequenceMatcher(...).ratio() ≥ 0.80`
- they share an SEC accession number
- they share a press-release URL
- one is a wire release and the other is an aggregator reprint of it, with title similarity of at least `wire_reprint_similarity` (0.70)
- **content match:** an 8-K or 6-K whose exhibit text contains at least 80% of a press release's normalized headline words (the filing *is* that release)
- **anchor rule** (`config.clustering.anchor_rules`): the cluster holds a primary source (SEC filing or company release) and the article has an event type in the same group. The article must be published within the anchor's `hours`, and its normalized title must share at least `min_token_overlap` (Jaccard) with that primary source's title. Different outlets write different headlines for the same earnings release, so title similarity alone would split one event into several cards. The anchor window is measured from the primary source itself, not from the cluster's earliest article, so coverage still joins when an early report started the cluster days before the announcement.

Two rules apply without the 48 h window and event-type group check:
- **deal thread** (`config.clustering.deal_thread`): merger documents repeat for weeks (Form 425 communications, S-4, merger proxies, tender offer documents). For one ticker, a filing of a listed form, or a headline that matches `headline_pattern` (for example "Form 425" or "proposed acquisition"), joins the ticker's cluster that already holds one of these forms and is within `days` (30). The deal shows as one card that gains sources over time.
- **same story** (`config.clustering.story_rule`): news-only coverage of one story (an outage, a product update, a controversy) joins a news-only cluster for the same ticker within `hours` (36). The titles must share at least `min_shared_tokens` (3) words and `min_token_overlap` (0.25, Jaccard) once the company's name and ticker are removed.

When a run loads the previous feed, it also checks the stored items against each other under these rules. It merges items that now belong together, primary-source items first. The merged item keeps the target's `id` and event type, and takes the earlier `first_seen_at`.

## Invariants (the script asserts these before writing)

1. `tier` matches the `materiality` range. Scores below 25 are possible only for retained items, which stay `Low`.
2. Each item has exactly one `role: "primary"` source, and it is at `sources[0]`.
3. `cluster_size == sources.length`.
4. All `id` values are unique.
5. Every `items[].ticker` exists in `tickers{}`.
6. Every timestamp parses as UTC.
7. If no raw items were fetched, **or** every enabled fetch source has status `failed`, the script **does not write the file**. It exits non-zero, so the Action fails visibly, and the previous good feed stays in place. If any invariant above fails, the file is also not written.

## When the file is rewritten

The script diffs the new feed against the existing file, ignoring `generated_at` and `window.end` (both are simply "now"). If nothing else changed, it skips the write, so no commit is made. The exception is a heartbeat: when the existing `generated_at` is older than `config.output.heartbeat_hours` (20 h), the file is written anyway. This keeps "Last Updated" truthful on quiet days. `--force` always writes.

The frontend's stale banner appears when `generated_at` is more than 26 h old **and** a scheduled weekday run (7:00 AM ET or later) should have produced a newer file. A Friday-morning feed viewed on Saturday is therefore not flagged.
