#!/usr/bin/env python3
"""
fetch_news.py: build data/feed.json for the Material News Monitor.

Pipeline: time gate -> fetch (SEC EDGAR, Google News RSS, Yahoo Finance RSS, Finnhub) -> screen
(drop/keep rules, relevance) -> classify -> cluster + merge with the previous feed -> score ->
summarize (Gemini with verbatim-number guardrail, or extractive fallback) -> validate -> atomic write.

Every rule, threshold and URL lives in config.json; the watchlist lives in data/watchlist.json.
The output contract is documented in docs/FEED_SCHEMA.md (schema_version 1).

Usage:
  python scripts/fetch_news.py                       # scheduled run (time-gated to the configured ET hours)
  python scripts/fetch_news.py --force               # skip the time gate; write even if unchanged
  python scripts/fetch_news.py --dry-run             # fetch + print feed and drop reasons; write nothing
  python scripts/fetch_news.py --dry-run --sample    # offline: synthetic articles through the real pipeline
  python scripts/fetch_news.py --dry-run --tickers NVDA,ANET

Environment (all optional except SEC_USER_AGENT for EDGAR):
  SEC_USER_AGENT   "Your Name your.email@example.com"   (SEC requires a descriptive User-Agent)
  FINNHUB_API_KEY  Finnhub free-tier key (company news, earnings calendar, market cap)
  GEMINI_API_KEY   Google AI Studio key (summaries)
  GEMINI_MODEL     Gemini model name, e.g. a current "flash" model (never hardcoded here)

Exit codes: 0 success or skipped by the time gate; 2 no usable results (existing feed left untouched);
3 configuration or usage error.
"""

from __future__ import annotations

import argparse
import difflib
import hashlib
import html
import json
import logging
import os
import re
import sys
import tempfile
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import quote_plus
from zoneinfo import ZoneInfo

import feedparser
import requests
from dateutil import parser as dateparser

ROOT = Path(__file__).resolve().parent.parent
CONFIG_PATH = ROOT / "config.json"
WATCHLIST_PATH = ROOT / "data" / "watchlist.json"

ET = ZoneInfo("America/New_York")
UTC = timezone.utc
SCHEMA_VERSION = 1
EXIT_OK, EXIT_NO_RESULTS, EXIT_CONFIG = 0, 2, 3

EVENT_TYPES = [
    "Earnings", "Guidance", "SEC Filing", "Investor Event", "M&A / Contract",
    "Executive Change", "Executive Statement", "Capital Return", "Insider Trade", "Other",
]
SENTIMENTS = ("Positive", "Neutral", "Negative")
TICKER_RE = re.compile(r"^[A-Z][A-Z0-9]{0,5}(?:[.-][A-Z]{1,2})?$")
FETCH_SOURCES = ("sec_edgar", "google_news", "yahoo_finance", "finnhub")
ALL_SOURCES = FETCH_SOURCES + ("gemini",)
NEWS_USER_AGENT = "Mozilla/5.0 (compatible; MaterialNewsMonitor/1.0; +https://pages.github.com/)"

SEC_8K_ITEM_NAMES = {
    "1.01": "Entry into a Material Definitive Agreement",
    "1.02": "Termination of a Material Definitive Agreement",
    "1.03": "Bankruptcy or Receivership",
    "2.01": "Completion of Acquisition or Disposition of Assets",
    "2.02": "Results of Operations and Financial Condition",
    "2.03": "Creation of a Direct Financial Obligation",
    "2.05": "Costs Associated with Exit or Disposal Activities",
    "2.06": "Material Impairments",
    "3.01": "Notice of Delisting or Failure to Satisfy a Listing Rule",
    "3.02": "Unregistered Sales of Equity Securities",
    "3.03": "Material Modification to Rights of Security Holders",
    "4.01": "Changes in Registrant's Certifying Accountant",
    "4.02": "Non-Reliance on Previously Issued Financial Statements",
    "5.01": "Changes in Control of Registrant",
    "5.02": "Departure/Appointment of Certain Officers",
    "5.03": "Amendments to Articles of Incorporation or Bylaws",
    "5.07": "Submission of Matters to a Vote of Security Holders",
    "7.01": "Regulation FD Disclosure",
    "8.01": "Other Events",
    "9.01": "Financial Statements and Exhibits",
}
SEC_FORM_NAMES = {
    "10-Q": "quarterly report", "10-K": "annual report", "10-K/A": "amended annual report",
    "20-F": "annual report (foreign issuer)", "40-F": "annual report (Canadian issuer)",
    "6-K": "current report (foreign issuer)", "DEF 14A": "definitive proxy statement",
    "8-K": "current report", "8-K/A": "amended current report", "425": "business combination communication",
}
SCORE_LABELS = {
    "primary_source": "+{v} primary source (SEC filing or company release)",
    "corroborated": "+{v} corroborated by {n}+ distinct publishers",
    "quantified_figure": "+{v} contains a quantified figure",
    "large_deal_value": "+{v} disclosed value is large relative to the company",
    "periodic_report_red_flag": "+{v} restatement/material weakness/going concern",
    "older_than_24h": "{v} older than 24 hours",
    "older_than_72h": "{v} older than 72 hours",
    "age_decay": "{v} older than {d} days",
}
FLAG_MODIFIERS = ("quantified_figure", "large_deal_value", "periodic_report_red_flag")

# ------------------------------------------------------------------------------------------------
# Logging (key=value lines; secrets redacted)
# ------------------------------------------------------------------------------------------------

LOG = logging.getLogger("fetch_news")
_SECRET_VALUES: list[str] = []


class _Formatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        ts = datetime.fromtimestamp(record.created, UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
        return f"{ts} {record.levelname:<7} {record.getMessage()}"


def redact(value: Any) -> str:
    text = str(value)
    for secret in _SECRET_VALUES:
        if secret and len(secret) >= 6:
            text = text.replace(secret, "***")
    return text


def _kv(value: Any) -> str:
    text = redact(value).replace("\n", " ")
    if len(text) > 160:
        text = text[:157] + "..."
    if not text or any(ch in text for ch in ' ="'):
        return '"' + text.replace('"', "'") + '"'
    return text


def log(level: int, event: str, **fields: Any) -> None:
    LOG.log(level, " ".join([f"event={event}"] + [f"{k}={_kv(v)}" for k, v in fields.items()]))


def short_error(exc: BaseException) -> str:
    if isinstance(exc, requests.Timeout):
        return "timeout"
    if isinstance(exc, requests.HTTPError) and exc.response is not None:
        return f"http {exc.response.status_code}"
    if isinstance(exc, requests.ConnectionError):
        return "connection error"
    return redact(f"{type(exc).__name__}: {exc}")[:120]


# ------------------------------------------------------------------------------------------------
# Small utilities
# ------------------------------------------------------------------------------------------------


class ConfigError(Exception):
    pass


def iso(dt: datetime) -> str:
    return dt.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_iso(value: str) -> datetime | None:
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def parse_any_time(value: Any) -> datetime | None:
    if not value:
        return None
    try:
        dt = dateparser.parse(str(value))
    except (ValueError, OverflowError, TypeError):
        return None
    if dt is None:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


_TAG_RE = re.compile(r"<[^>]+>")


def strip_html(value: str) -> str:
    if not value:
        return ""
    text = re.sub(r"(?is)<(script|style)[^>]*>.*?</\1>", " ", value)
    # Inline XBRL keeps machine-readable facts in a hidden header; it is not prose.
    text = re.sub(r"(?is)<ix:header>.*?</ix:header>", " ", text)
    text = re.sub(r"(?is)<div[^>]*display:\s*none[^>]*>.*?</div>", " ", text)
    text = re.sub(r"(?i)<br\s*/?>|</p>|</div>|</li>|</tr>", ". ", text)
    text = _TAG_RE.sub(" ", text)
    text = html.unescape(text).replace("\xa0", " ")
    text = re.sub(r"\s+", " ", text)
    text = re.sub(r"(\.\s*){2,}", ". ", text)
    return text.strip(" .")


# Some feeds glue a section heading onto the first sentence ("Key TakeawaysSpaceX is ...").
_GLUED_HEADING = re.compile(r"^(?:Key Takeaways|Key Points|Highlights|Summary|Overview|At a Glance)\s*:?\s*(?=[A-Z0-9\"\u201c])")


def clean_snippet(text: str) -> str:
    return _GLUED_HEADING.sub("", text or "").strip()


_ABBREV_END = re.compile(r"\b(Inc|Corp|Co|Ltd|Mr|Ms|Dr|No|vs|St|Jr|Sr|U\.S|U\.K|approx)\.$", re.I)


def split_sentences(text: str) -> list[str]:
    text = re.sub(r"\s+", " ", text or "").strip()
    if not text:
        return []
    raw = re.split(r"(?<=[.!?])\s+(?=[A-Z0-9\"\u201c(])", text)
    out: list[str] = []
    for part in raw:
        if out and _ABBREV_END.search(out[-1]):
            out[-1] = f"{out[-1]} {part}"
        else:
            out.append(part)
    return [s.strip() for s in out if s.strip()]


def good_sentence(sentence: str) -> bool:
    words = sentence.split()
    if len(sentence) < 25 or len(words) < 5:
        return False
    letters = [c for c in sentence if c.isalpha()]
    if letters and sum(1 for c in letters if c.isupper()) / len(letters) > 0.6:
        return False
    if re.search(r"(?i)\bexhibit\s+99|forward-looking statements|^item\s+\d|^table of contents|securities exchange act", sentence):
        return False
    if COVER_PAGE_RE.search(sentence):
        return False
    return True


# Filing cover-page residue: CIKs, XBRL member names, "Date of Report" boilerplate, form check boxes.
COVER_PAGE_RE = re.compile(
    r"\b\d{10}\b|\b(?:us-gaap|dei|srt):|[a-z]+-\d{8}\b|date of report|commission file number|"
    r"check the appropriate box|emerging growth company|_{6,}|\(exact name of registrant",
    re.I,
)


def looks_like_cover_page(text: str) -> bool:
    return bool(text) and bool(COVER_PAGE_RE.search(text[:300]))


def filing_body(text: str) -> str:
    """Drop an 8-K's cover page: the narrative starts at the first Item heading, and the signature block ends it."""
    match = re.search(r"\bItem\s+\d\.\d{2}\b", text)
    if match:
        text = text[match.start():]
    end = re.search(r"\bSIGNATURES?\b", text)
    return text[: end.start()] if end else text


def truncate(text: str, limit: int) -> str:
    text = text.strip()
    if len(text) <= limit:
        return text
    cut = text[: limit - 1].rsplit(" ", 1)[0]
    return cut + "\u2026"


def write_github_output(**values: Any) -> None:
    path = os.environ.get("GITHUB_OUTPUT")
    if not path:
        return
    try:
        with open(path, "a", encoding="utf-8") as fh:
            for key, value in values.items():
                fh.write(f"{key}={str(value).lower() if isinstance(value, bool) else value}\n")
    except OSError as exc:
        log(logging.WARNING, "github_output_failed", error=short_error(exc))


def write_json_atomic(path: Path, data: Any) -> None:
    """Write JSON to a temp file in the same directory, fsync, then rename over the target."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, indent=2, ensure_ascii=False)
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


# ------------------------------------------------------------------------------------------------
# Config, rules, watchlist
# ------------------------------------------------------------------------------------------------


def load_json_file(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise ConfigError(f"missing file: {path}") from exc
    except json.JSONDecodeError as exc:
        raise ConfigError(f"invalid JSON in {path}: {exc}") from exc


class Rules:
    """Compiled regexes and lookups from config.json."""

    def __init__(self, cfg: dict) -> None:
        try:
            flt = cfg["filters"]
            self.keep = [(p["name"], re.compile(p["pattern"], re.I)) for p in flt["keep_patterns"]]
            self.drop = [(p["name"], re.compile(p["pattern"], re.I)) for p in flt["drop_patterns"]]
            self.min_materiality = int(flt["min_materiality"])
            self.require_keep = bool(flt.get("require_keep_match_for_news", True))
            self.primary_bypass = bool(flt.get("primary_sources_bypass_drop_patterns", True))
            self.relevance_title_only = flt.get("relevance_scope", "title") == "title"
            self.drop_unclassified = bool(flt.get("drop_unclassified_news_unless_tier1", True))

            cls = cfg["classification"]
            self.sec_8k = cls["sec_8k_items"]
            self.sec_forms = cls["sec_form_rules"]
            self.c_suite = re.compile(cls["c_suite_pattern"], re.I)
            pu = cls["presentation_upgrade"]
            self.presentation = re.compile(pu["pattern"], re.I)
            self.presentation_event = pu["event_type"]
            self.presentation_base = pu["base_key"]
            self.investor_day = re.compile(pu["investor_day_pattern"], re.I)
            self.investor_day_base = pu["investor_day_base_key"]
            self.event_rules = [(r, re.compile(r["pattern"], re.I)) for r in cls["event_rules"]]
            self.text_upgrade_chars = int(cls.get("text_upgrade_chars", 3000))
            self.fallback = cls["fallback"]
            sent = cls["sentiment"]
            self.positive = re.compile(sent["positive_pattern"], re.I)
            self.negative = re.compile(sent["negative_pattern"], re.I)
            self.watch = re.compile(sent["watch_pattern"], re.I)

            sc = cfg["scoring"]
            self.base_scores = {k: int(v) for k, v in sc["base_scores"].items()}
            self.mods = sc["modifiers"]
            self.decay_per_day = int(self.mods.get("age_decay_per_day_after_72h", 0))
            self.decay_max = int(self.mods.get("age_decay_max", self.mods["older_than_72h"]))
            self.quantified = re.compile(sc["quantified_figure_pattern"], re.I)
            self.red_flag = re.compile(sc["periodic_report_red_flag_pattern"], re.I)
            self.deal_value = re.compile(sc["deal_value_pattern"], re.I)
            self.large_pct = float(sc["large_deal"]["pct_of_market_cap"])
            self.large_fallback = float(sc["large_deal"]["fallback_min_usd"])
            self.tiers = sc["tiers"]
            self.medium_min = next((int(t["min"]) for t in self.tiers if t["name"] == "Medium"), 0)
            self.low_retention_days = float(cfg["digest"].get("low_retention_days", cfg["digest"]["retention_days"]))
            caps = sc.get("caps", {})
            self.cap_news_only = int(caps.get("news_only", 100))
            self.cap_tier1_only = int(caps.get("tier1_news_only", 100))

            clu = cfg["clustering"]
            self.window_hours = float(clu["window_hours"])
            self.similarity = float(clu["title_similarity_threshold"])
            self.reprint_similarity = float(clu.get("wire_reprint_similarity", 0.7))
            self.event_groups = [set(g) for g in clu["similar_event_types"]]
            self.anchor_rules = {k: v for k, v in clu.get("anchor_rules", {}).items() if not k.startswith("_")}
            deal = clu.get("deal_thread", {})
            self.deal_forms = {f.upper() for f in deal.get("forms", [])}
            self.deal_days = float(deal.get("days", 30))
            self.deal_headline = re.compile(deal["headline_pattern"], re.I) if deal.get("headline_pattern") else None
            story = clu.get("story_rule", {})
            self.story_hours = float(story.get("hours", 0))
            self.story_min_shared = int(story.get("min_shared_tokens", 3))
            self.story_min_overlap = float(story.get("min_token_overlap", 1.0))
            self.wires = {p.lower() for p in clu["wire_publishers"]}
            self.aggregators = {p.lower() for p in clu["aggregator_publishers"]}
            self.tier1 = {p.lower() for p in clu["tier1_publishers"]}
            self.known_publishers = sorted(
                set(clu["wire_publishers"]) | set(clu["aggregator_publishers"]) | set(clu["tier1_publishers"]), key=len, reverse=True
            )
            self.ir_patterns = [re.compile(p, re.I) for p in clu["company_ir_url_patterns"]]
            self.source_rank = clu["source_rank"]
            self.stopwords = set(clu["normalization"]["stopwords"])

            summ = cfg["summaries"]
            self.key_sentence = re.compile(summ["key_number_sentence_pattern"], re.I)
            self.max_key_numbers = int(summ["max_key_numbers"])
            self.extractive_count = int(summ["extractive_sentence_count"])
            self.why_templates = summ["why_it_matters_templates"]

            q = cfg["query"]
            self.name_strip = re.compile(q["name_strip_pattern"], re.I)
            self.relevance_check = bool(q.get("relevance_check", True))
            self.generic_words = {w.lower() for w in q.get("generic_name_words", [])}
        except (KeyError, TypeError, ValueError, re.error) as exc:
            raise ConfigError(f"config.json is invalid: {type(exc).__name__}: {exc}") from exc

        for rule, _rx in self.event_rules:
            if rule["event_type"] not in EVENT_TYPES or rule["base_key"] not in self.base_scores:
                raise ConfigError(f"event rule {rule.get('name')} has an unknown event_type or base_key")
        for item, rule in self.sec_8k.items():
            if rule["event_type"] not in EVENT_TYPES or rule["base_key"] not in self.base_scores:
                raise ConfigError(f"8-K item {item} has an unknown event_type or base_key")

    def tier_for(self, score: int) -> str:
        for tier in self.tiers:
            if int(tier["min"]) <= score <= int(tier["max"]):
                return tier["name"]
        return "Low"  # retained items may decay below the admission threshold

    def same_group(self, a: str, b: str) -> bool:
        return a == b or any(a in g and b in g for g in self.event_groups)


def load_watchlist(path: Path) -> dict:
    data = load_json_file(path)
    if not isinstance(data, dict) or not isinstance(data.get("tickers"), list):
        raise ConfigError("watchlist.json must be an object with a tickers array")
    max_tickers = int(data.get("max_tickers", 25))
    if len(data["tickers"]) > min(max_tickers, 25):
        raise ConfigError(f"watchlist.json has {len(data['tickers'])} tickers; the maximum is 25")
    seen: set[str] = set()
    clean = []
    for entry in data["tickers"]:
        ticker = str(entry.get("ticker", "")).strip().upper()
        name = str(entry.get("name", "")).strip()
        cik = str(entry.get("cik", "") or "").strip()
        if not TICKER_RE.match(ticker):
            raise ConfigError(f"invalid ticker in watchlist.json: {ticker!r}")
        if ticker in seen:
            raise ConfigError(f"duplicate ticker in watchlist.json: {ticker}")
        if not name:
            raise ConfigError(f"missing name for {ticker} in watchlist.json")
        if cik and not cik.isdigit():
            raise ConfigError(f"invalid cik for {ticker}: {cik!r}")
        seen.add(ticker)
        clean.append({"ticker": ticker, "name": name, "cik": cik.zfill(10) if cik else None})
    return {
        "version": str(data.get("version", "unversioned")),
        "quartr_url_template": str(data.get("quartr_url_template") or ""),
        "tickers": clean,
    }


# ------------------------------------------------------------------------------------------------
# Time gate and digest window
# ------------------------------------------------------------------------------------------------


def time_gate(now: datetime, cfg: dict, bypass_reason: str | None) -> tuple[bool, str]:
    """GitHub cron is UTC-only, so two crons per slot are scheduled; only the one that lands in the
    configured ET hour proceeds. This keeps the run DST-safe without hardcoding EST or EDT."""
    if bypass_reason:
        return True, bypass_reason
    et_now = now.astimezone(ET)
    if et_now.weekday() >= 5:
        return False, "weekend in ET"
    sched = cfg["schedule"]
    if sched.get("intraday_enabled"):
        start, end = int(sched["intraday_start_hour_et"]), int(sched["intraday_end_hour_et"])
        if start <= et_now.hour < end:
            return True, f"ET hour {et_now.hour} is inside the intraday window {start}:00-{end}:00"
        return False, f"ET hour {et_now.hour} is outside the intraday window {start}:00-{end}:00"
    hours = {int(sched["primary_run_hour_et"])}
    if sched.get("daytime_refresh_enabled"):
        hours |= {int(h) for h in sched.get("daytime_refresh_hours_et", [])}
    if et_now.hour in hours:
        return True, f"ET hour {et_now.hour} is scheduled"
    return False, f"ET hour {et_now.hour} not in {sorted(hours)}"


def previous_close(now: datetime, cfg: dict) -> datetime:
    """4:00 PM ET (1:00 PM on early-close days) of the most recent NYSE close: the previous trading
    day's close for the morning and daytime runs, today's close for runs after today's close."""
    digest = cfg["digest"]
    holidays = set(digest.get("market_holidays", []))
    early = set(digest.get("market_early_closes", []))
    et_now = now.astimezone(ET)
    today = et_now.date()
    if today.weekday() < 5 and today.isoformat() not in holidays:
        close_hour = int(digest["early_close_hour_et"]) if today.isoformat() in early else int(digest["market_close_hour_et"])
        if et_now.hour >= close_hour:
            return datetime(today.year, today.month, today.day, close_hour, 0, tzinfo=ET).astimezone(UTC)
    day = today - timedelta(days=1)
    while day.weekday() >= 5 or day.isoformat() in holidays:
        day -= timedelta(days=1)
    hour = int(digest["early_close_hour_et"]) if day.isoformat() in early else int(digest["market_close_hour_et"])
    return datetime(day.year, day.month, day.day, hour, 0, tzinfo=ET).astimezone(UTC)


# ------------------------------------------------------------------------------------------------
# Data model
# ------------------------------------------------------------------------------------------------


@dataclass
class Article:
    ticker: str
    title: str
    url: str
    publisher: str
    kind: str  # sec_filing | press_release | news
    published_at: datetime
    snippet: str = ""
    text: str = ""
    form: str | None = None
    accession: str | None = None
    items_8k: list[str] = field(default_factory=list)
    origin: str = ""
    from_prev: bool = False
    event_type: str = "Other"
    base_key: str = "other"
    watch: bool = False
    sentiment: str = "Neutral"
    rule: str = ""
    reclassified: bool = False  # a kept item re-run through today's rules

    def short_text(self) -> str:
        return f"{self.title} {self.snippet}".strip()

    def to_source(self, role: str) -> dict:
        return {
            "title": self.title,
            "url": self.url,
            "publisher": self.publisher,
            "role": role,
            "kind": self.kind,
            "published_at": iso(self.published_at),
            "form": self.form,
            "accession": self.accession,
        }


@dataclass
class Health:
    source: str
    enabled: bool = True
    items_fetched: int = 0
    ok_calls: int = 0
    errors: list[str] = field(default_factory=list)

    def disable(self, reason: str) -> None:
        self.enabled = False
        log(logging.INFO, "source_disabled", source=self.source, reason=reason)

    def error(self, message: str) -> None:
        self.errors.append(redact(message))
        log(logging.WARNING, "source_error", source=self.source, error=message)

    @property
    def status(self) -> str:
        if not self.enabled:
            return "disabled"
        if not self.errors:
            return "ok"
        return "partial" if self.ok_calls > 0 else "failed"

    def to_json(self) -> dict:
        errors = self.errors[:20]
        if len(self.errors) > 20:
            errors.append(f"\u2026and {len(self.errors) - 20} more")
        return {"source": self.source, "status": self.status, "items_fetched": self.items_fetched, "errors": errors}


@dataclass
class Drop:
    reason: str
    ticker: str
    origin: str
    title: str
    detail: str = ""


@dataclass
class Cluster:
    ticker: str
    articles: list[Article]
    prev: dict | None = None
    prev_flags: set[str] = field(default_factory=set)

    def ordered(self, rank) -> list[Article]:
        return sorted(self.articles, key=lambda a: (rank(a), a.published_at))

    def earliest(self) -> datetime:
        return min(a.published_at for a in self.articles)


@dataclass
class Context:
    cfg: dict
    rules: Rules
    watchlist: dict
    tickers: list[dict]
    now: datetime
    window_start: datetime
    sample: bool = False
    health: dict[str, Health] = field(default_factory=dict)
    ciks: dict[str, str | None] = field(default_factory=dict)
    market_caps: dict[str, float] = field(default_factory=dict)
    next_events: dict[str, dict] = field(default_factory=dict)
    aliases: dict[str, list[str]] = field(default_factory=dict)
    core_names: dict[str, str] = field(default_factory=dict)
    gemini_calls: int = 0
    gemini_stopped: bool = False

    def src_cfg(self, name: str) -> dict:
        return self.cfg["sources"][name]


# ------------------------------------------------------------------------------------------------
# HTTP client with per-host throttling and retries
# ------------------------------------------------------------------------------------------------


class Http:
    def __init__(self, user_agent: str) -> None:
        self.session = requests.Session()
        self.session.headers.update({"User-Agent": user_agent, "Accept-Encoding": "gzip, deflate"})
        self._last: dict[str, float] = {}

    def _throttle(self, key: str, min_interval: float) -> None:
        wait = self._last.get(key, 0.0) + min_interval - time.monotonic()
        if wait > 0:
            time.sleep(wait)
        self._last[key] = time.monotonic()

    def get(self, url: str, *, throttle_key: str, min_interval: float = 0.0, timeout: float = 15,
            headers: dict | None = None, params: dict | None = None, stream: bool = False, retries: int = 2) -> requests.Response:
        for attempt in range(retries + 1):
            self._throttle(throttle_key, min_interval)
            try:
                resp = self.session.get(url, timeout=timeout, headers=headers, params=params, stream=stream)
            except (requests.Timeout, requests.ConnectionError):
                if attempt >= retries:
                    raise
                time.sleep(2 ** attempt)
                continue
            if resp.status_code in (429, 500, 502, 503, 504) and attempt < retries:
                retry_after = resp.headers.get("Retry-After", "")
                delay = float(retry_after) if retry_after.isdigit() else 2 ** (attempt + 1)
                resp.close()
                time.sleep(min(delay, 60))
                continue
            resp.raise_for_status()
            return resp
        raise RuntimeError("unreachable")


# ------------------------------------------------------------------------------------------------
# Company names, relevance and source kind
# ------------------------------------------------------------------------------------------------


def core_name(name: str, rules: Rules) -> str:
    prev = None
    core = name.strip()
    while prev != core:
        prev = core
        core = rules.name_strip.sub("", core).strip(" ,")
    return core or name


def company_aliases(name: str, rules: Rules) -> list[str]:
    core = core_name(name, rules)
    aliases = {core}
    words = core.split()
    if len(words) > 1:
        shorter = " ".join(words[:-1])
        if len(shorter) >= 5:
            aliases.add(shorter)
        first = words[0]
        if len(first) >= 5 and first.lower() not in rules.generic_words:
            aliases.add(first)
    return sorted(aliases, key=len, reverse=True)


def is_relevant(text: str, ticker: str, aliases: list[str]) -> bool:
    if re.search(rf"(?<![A-Za-z0-9]){re.escape(ticker)}(?![A-Za-z0-9])", text):
        return True
    return any(re.search(rf"(?<![\w-]){re.escape(a)}(?![\w-])", text, re.I) for a in aliases)


def detect_kind(publisher: str, url: str, title: str, ticker: str, aliases: list[str], rules: Rules) -> str:
    pub = publisher.lower().strip()
    is_wire = pub in rules.wires
    is_company = any(pub == a.lower() or pub.startswith(a.lower() + " ") for a in aliases)
    is_ir_url = any(rx.search(url or "") for rx in rules.ir_patterns)
    if (is_wire or is_company or is_ir_url) and is_relevant(title, ticker, aliases):
        return "press_release"
    return "news"


def source_rank(article: Article, rules: Rules) -> int:
    if article.kind == "sec_filing":
        return int(rules.source_rank["sec_filing"])
    if article.kind == "press_release":
        return int(rules.source_rank["press_release"])
    if article.publisher.lower() in rules.tier1:
        return int(rules.source_rank["tier1_news"])
    return int(rules.source_rank["other"])


def strip_publisher_suffix(title: str, publisher: str, rules: Rules) -> str:
    for pub in [publisher] + rules.known_publishers:
        if not pub:
            continue
        match = re.search(rf"\s+[-|\u2014\u2013]\s+{re.escape(pub)}\s*$", title, re.I)
        if match:
            return title[: match.start()].strip()
    return title.strip()


def normalize_title(title: str, publisher: str, rules: Rules) -> str:
    text = strip_publisher_suffix(title, publisher, rules).lower()
    text = re.sub(r"[^\w\s]|_", " ", text)
    return " ".join(w for w in text.split() if w not in rules.stopwords)


# ------------------------------------------------------------------------------------------------
# Fetchers
# ------------------------------------------------------------------------------------------------


def load_cik_map(ctx: Context, http: Http) -> dict[str, str]:
    cfg = ctx.src_cfg("sec_edgar")
    cache = ROOT / cfg["cik_cache_path"]
    max_age = float(cfg["cik_cache_max_age_days"]) * 86400
    raw = None
    if cache.exists() and time.time() - cache.stat().st_mtime < max_age:
        try:
            raw = json.loads(cache.read_text(encoding="utf-8"))
            log(logging.INFO, "cik_cache_hit", path=cache.relative_to(ROOT))
        except (OSError, json.JSONDecodeError):
            raw = None
    if raw is None:
        resp = http.get(cfg["company_tickers_url"], throttle_key="sec", min_interval=1.0 / float(cfg["max_requests_per_second"]),
                        timeout=float(cfg["timeout_seconds"]))
        raw = resp.json()
        try:
            write_json_atomic(cache, raw)
        except OSError as exc:
            log(logging.WARNING, "cik_cache_write_failed", error=short_error(exc))
    mapping = {}
    for row in (raw.values() if isinstance(raw, dict) else raw):
        try:
            mapping[str(row["ticker"]).upper()] = str(int(row["cik_str"])).zfill(10)
        except (KeyError, TypeError, ValueError):
            continue
    return mapping


def parse_acceptance(value: str, filing_date: str, eastern: bool) -> datetime:
    if value:
        try:
            naive = datetime.fromisoformat(value.replace("Z", "").split(".")[0])
            return naive.replace(tzinfo=ET if eastern else UTC).astimezone(UTC)
        except ValueError:
            pass
    day = datetime.fromisoformat(filing_date)
    return day.replace(hour=12, tzinfo=ET).astimezone(UTC)


def sec_title(form: str, items: list[str], description: str) -> str:
    if form.startswith("8-K") and items:
        parts = [f"Item {i} {SEC_8K_ITEM_NAMES.get(i, '')}".strip() for i in items if i != "9.01"]
        if parts:
            return f"{form}: " + "; ".join(parts)
    label = description if description and description.strip().upper() != form.upper() else SEC_FORM_NAMES.get(form, "filing")
    return f"{form}: {label[:1].upper()}{label[1:]}"


def fetch_filing_text(http: Http, ctx: Context, cik: str, accession: str, primary_doc: str) -> str:
    cfg = ctx.src_cfg("sec_edgar")
    interval = 1.0 / float(cfg["max_requests_per_second"])
    timeout = float(cfg["timeout_seconds"])
    base = f"https://www.sec.gov/Archives/edgar/data/{int(cik)}/{accession.replace('-', '')}"
    texts = []
    try:
        index = http.get(f"{base}/index.json", throttle_key="sec", min_interval=interval, timeout=timeout).json()
        names = [i.get("name", "") for i in index.get("directory", {}).get("item", [])]
        exhibits = [n for n in names if re.search(r"(?i)ex[-_]?99", n) and n.lower().endswith((".htm", ".html", ".txt"))][:2]
    except (requests.RequestException, ValueError):
        exhibits = []
    # The press release exhibit reads best, so it goes first; the 8-K itself follows without its cover page.
    for name in exhibits + [primary_doc]:
        try:
            resp = http.get(f"{base}/{name}", throttle_key="sec", min_interval=interval, timeout=timeout)
            text = strip_html(resp.text)
            texts.append(filing_body(text) if name == primary_doc else text)
        except requests.RequestException as exc:
            log(logging.WARNING, "filing_text_failed", accession=accession, doc=name, error=short_error(exc))
    return truncate(" ".join(texts), int(cfg["max_filing_text_chars"]))


def scan_periodic_report(http: Http, ctx: Context, url: str) -> str:
    """Stream a 10-K/10-Q up to a byte cap and return only red-flag sentences (never the whole document)."""
    cfg = ctx.src_cfg("sec_edgar")
    limit = int(cfg["periodic_scan_max_bytes"])
    chunks: list[bytes] = []
    size = 0
    resp = http.get(url, throttle_key="sec", min_interval=1.0 / float(cfg["max_requests_per_second"]),
                    timeout=float(cfg["timeout_seconds"]), stream=True)
    try:
        for chunk in resp.iter_content(chunk_size=65536):
            chunks.append(chunk)
            size += len(chunk)
            if size >= limit:
                break
    finally:
        resp.close()
    text = strip_html(b"".join(chunks).decode("utf-8", errors="ignore"))
    hits = []
    for match in ctx.rules.red_flag.finditer(text):
        start = max(0, match.start() - 160)
        hits.append(text[start: match.end() + 160].strip())
        if len(hits) >= 2:
            break
    return " ... ".join(hits)


def fetch_sec(ctx: Context) -> list[Article]:
    health = ctx.health["sec_edgar"]
    cfg = ctx.src_cfg("sec_edgar")
    if not cfg.get("enabled", True):
        health.disable("disabled in config.json")
        return []
    user_agent = os.environ.get("SEC_USER_AGENT", "").strip()
    if not user_agent:
        health.disable("SEC_USER_AGENT not set (SEC requires a name and email)")
        return []
    if "@" not in user_agent:
        log(logging.WARNING, "sec_user_agent_without_email", hint="use 'Your Name you@example.com'")
    http = Http(user_agent)
    interval = 1.0 / float(cfg["max_requests_per_second"])
    timeout = float(cfg["timeout_seconds"])
    try:
        cik_map = load_cik_map(ctx, http)
        health.ok_calls += 1
    except (requests.RequestException, ValueError) as exc:
        health.error(f"company_tickers.json: {short_error(exc)}")
        cik_map = {}
    forms = set(cfg["forms"])
    if cfg.get("include_foreign_issuer_forms"):
        forms |= set(cfg["foreign_issuer_forms"])
    cutoff = ctx.now - timedelta(days=float(cfg["lookback_days"]))
    eastern = bool(cfg.get("acceptance_time_is_eastern", True))
    articles: list[Article] = []
    for entry in ctx.tickers:
        ticker = entry["ticker"]
        cik = entry.get("cik") or cik_map.get(ticker)
        ctx.ciks[ticker] = cik
        if not cik:
            health.error(f"no CIK: {ticker}")
            continue
        try:
            resp = http.get(cfg["submissions_url_template"].format(cik=cik), throttle_key="sec", min_interval=interval, timeout=timeout)
            recent = resp.json().get("filings", {}).get("recent", {})
            health.ok_calls += 1
        except (requests.RequestException, ValueError) as exc:
            health.error(f"{short_error(exc)}: {ticker}")
            continue
        count = len(recent.get("accessionNumber", []))

        def col(name: str, i: int) -> str:
            values = recent.get(name) or []
            return str(values[i]) if i < len(values) and values[i] is not None else ""

        for i in range(count):
            form = col("form", i)
            if form not in forms:
                continue
            published = parse_acceptance(col("acceptanceDateTime", i), col("filingDate", i), eastern)
            if published < cutoff:
                continue
            accession = col("accessionNumber", i)
            primary_doc = col("primaryDocument", i)
            items = [x.strip() for x in col("items", i).split(",") if x.strip()]
            url = cfg["filing_index_url_template"].format(
                cik_int=int(cik), accession_nodash=accession.replace("-", ""), primary_document=primary_doc
            )
            article = Article(
                ticker=ticker, title=sec_title(form, items, col("primaryDocDescription", i)), url=url,
                publisher="SEC EDGAR", kind="sec_filing", published_at=min(published, ctx.now), form=form,
                accession=accession, items_8k=items, origin="sec_edgar",
            )
            article.snippet = "; ".join(f"Item {it}: {SEC_8K_ITEM_NAMES.get(it, 'Other')}" for it in items) if items else ""
            try:
                if cfg.get("fetch_filing_text") and form in cfg.get("filing_text_forms", []):
                    article.text = fetch_filing_text(http, ctx, cik, accession, primary_doc)
                elif form in cfg.get("periodic_scan_forms", []):
                    article.text = scan_periodic_report(http, ctx, url)
            except requests.RequestException as exc:
                log(logging.WARNING, "filing_text_failed", ticker=ticker, accession=accession, error=short_error(exc))
            articles.append(article)
            health.items_fetched += 1
        log(logging.INFO, "fetched", source="sec_edgar", ticker=ticker, cik=cik, filings=sum(1 for a in articles if a.ticker == ticker))
    return articles


def entry_time(entry: Any) -> datetime | None:
    for key in ("published_parsed", "updated_parsed"):
        parsed = entry.get(key)
        if parsed:
            try:
                return datetime(*parsed[:6], tzinfo=UTC)
            except (TypeError, ValueError):
                pass
    return parse_any_time(entry.get("published") or entry.get("updated"))


def build_google_query(ctx: Context, entry: dict) -> str:
    cfg = ctx.src_cfg("google_news")
    keywords = " OR ".join(f'"{k}"' if " " in k else k for k in cfg["keywords"])
    query = cfg["query_template"].format(name=ctx.core_names[entry["ticker"]], ticker=entry["ticker"], keywords=keywords)
    when = cfg.get("when")
    return f"{query} when:{when}" if when else query


def fetch_rss(ctx: Context, source: str) -> list[Article]:
    health = ctx.health[source]
    cfg = ctx.src_cfg(source)
    if not cfg.get("enabled", True):
        health.disable("disabled in config.json")
        return []
    http = Http(NEWS_USER_AGENT)
    cutoff = ctx.now - timedelta(days=float(cfg.get("lookback_days", 3)))
    articles: list[Article] = []
    for entry in ctx.tickers:
        ticker = entry["ticker"]
        if source == "google_news":
            url = cfg["url_template"].format(query=quote_plus(build_google_query(ctx, entry)))
        else:
            url = cfg["url_template"].format(ticker=quote_plus(ticker))
        try:
            resp = http.get(url, throttle_key=source, min_interval=float(cfg.get("min_seconds_between_requests", 1.0)),
                            timeout=float(cfg["timeout_seconds"]))
            parsed = feedparser.parse(resp.content)
            health.ok_calls += 1
        except requests.RequestException as exc:
            health.error(f"{short_error(exc)}: {ticker}")
            continue
        count = 0
        for item in parsed.entries[: int(cfg["max_items_per_ticker"])]:
            title = strip_html(item.get("title", ""))
            link = item.get("link", "")
            published = entry_time(item)
            if not title or not link or published is None or published < cutoff:
                continue
            if source == "google_news":
                src = item.get("source") or {}
                publisher = (src.get("title") if hasattr(src, "get") else "") or (title.rsplit(" - ", 1)[-1] if " - " in title else "Google News")
            else:
                publisher = "Yahoo Finance"
            snippet = clean_snippet(strip_html(item.get("summary", "")))
            if normalize_title(snippet, publisher, ctx.rules) == normalize_title(title, publisher, ctx.rules) or snippet.endswith(publisher) and len(snippet) < len(title) + len(publisher) + 5:
                snippet = ""
            kind = detect_kind(publisher, link, strip_publisher_suffix(title, publisher, ctx.rules), ticker, ctx.aliases[ticker], ctx.rules)
            articles.append(Article(ticker=ticker, title=title, url=link, publisher=publisher, kind=kind,
                                    published_at=min(published, ctx.now), snippet=snippet, origin=source))
            count += 1
        health.items_fetched += count
        log(logging.INFO, "fetched", source=source, ticker=ticker, items=count)
    return articles


def fetch_finnhub(ctx: Context) -> list[Article]:
    health = ctx.health["finnhub"]
    cfg = ctx.src_cfg("finnhub")
    if not cfg.get("enabled", True):
        health.disable("disabled in config.json")
        return []
    key = os.environ.get("FINNHUB_API_KEY", "").strip()
    if not key:
        health.disable("FINNHUB_API_KEY not set")
        return []
    http = Http(NEWS_USER_AGENT)
    headers = {"X-Finnhub-Token": key}
    interval = 60.0 / float(cfg["max_calls_per_minute"])
    timeout = float(cfg["timeout_seconds"])
    api = cfg["api_base"].rstrip("/")
    today = ctx.now.astimezone(ET).date()
    articles: list[Article] = []

    def call(path: str, params: dict) -> Any:
        resp = http.get(f"{api}{path}", throttle_key="finnhub", min_interval=interval, timeout=timeout, headers=headers, params=params)
        health.ok_calls += 1
        return resp.json()

    for entry in ctx.tickers:
        ticker = entry["ticker"]
        if cfg.get("company_news", True):
            try:
                news = call("/company-news", {"symbol": ticker, "from": (today - timedelta(days=int(cfg.get("news_lookback_days", 3)))).isoformat(),
                                              "to": today.isoformat()})
                count = 0
                for row in news if isinstance(news, list) else []:
                    title = strip_html(str(row.get("headline", "")))
                    url = str(row.get("url", ""))
                    ts = row.get("datetime")
                    if not title or not url or not isinstance(ts, (int, float)):
                        continue
                    publisher = str(row.get("source") or "Finnhub")
                    published = min(datetime.fromtimestamp(ts, UTC), ctx.now)
                    kind = detect_kind(publisher, url, title, ticker, ctx.aliases[ticker], ctx.rules)
                    articles.append(Article(ticker=ticker, title=title, url=url, publisher=publisher, kind=kind, published_at=published,
                                            snippet=strip_html(str(row.get("summary", ""))), origin="finnhub"))
                    count += 1
                health.items_fetched += count
                log(logging.INFO, "fetched", source="finnhub", ticker=ticker, items=count)
            except (requests.RequestException, ValueError) as exc:
                health.error(f"company-news {short_error(exc)}: {ticker}")
        if cfg.get("company_profile", True):
            try:
                profile = call("/stock/profile2", {"symbol": ticker})
                cap = profile.get("marketCapitalization") if isinstance(profile, dict) else None
                if isinstance(cap, (int, float)) and cap > 0:
                    ctx.market_caps[ticker] = float(cap) * 1_000_000  # Finnhub reports millions of USD
            except (requests.RequestException, ValueError) as exc:
                health.error(f"profile {short_error(exc)}: {ticker}")
        if cfg.get("earnings_calendar", True):
            try:
                cal = call("/calendar/earnings", {"symbol": ticker, "from": today.isoformat(),
                                                   "to": (today + timedelta(days=int(cfg["earnings_lookahead_days"]))).isoformat()})
                dates = sorted(r.get("date") for r in (cal or {}).get("earningsCalendar", []) if r.get("date") and r.get("date") >= today.isoformat())
                if dates:
                    ctx.next_events[ticker] = {"type": "Earnings", "date": dates[0], "source": "finnhub", "confirmed": False}
            except (requests.RequestException, ValueError, AttributeError) as exc:
                health.error(f"earnings-calendar {short_error(exc)}: {ticker}")
    return articles


# ------------------------------------------------------------------------------------------------
# Screening and classification
# ------------------------------------------------------------------------------------------------


def sentiment_for(text: str, rules: Rules) -> tuple[str, bool]:
    pos = bool(rules.positive.search(text))
    neg = bool(rules.negative.search(text))
    watch = bool(rules.watch.search(text))
    if pos and not neg:
        return "Positive", watch
    if neg and not pos:
        return "Negative", watch
    return "Neutral", watch or (pos and neg)


def classify(article: Article, rules: Rules) -> None:
    forced_sentiment = None
    watch = False
    if article.kind == "sec_filing":
        form = article.form or ""
        body = f"{article.title} {article.text[:4000]}"
        best: tuple[int, str, str, bool, str | None, str] | None = None
        if form.startswith("8-K"):
            for item in article.items_8k:
                rule = rules.sec_8k.get(item)
                if not rule:
                    continue
                event_type, base_key = rule["event_type"], rule["base_key"]
                if item == "5.02" and rule.get("c_suite_base_key") and rules.c_suite.search(body):
                    base_key = rule["c_suite_base_key"]
                if rule.get("presentation_upgrade") and rules.presentation.search(article.text[:4000]):
                    event_type = rules.presentation_event
                    base_key = rules.investor_day_base if rules.investor_day.search(article.text[:4000]) else rules.presentation_base
                cand = (rules.base_scores[base_key], event_type, base_key, bool(rule.get("watch")), rule.get("sentiment"), f"8-K item {item}")
                if best is None or cand[0] > best[0]:
                    best = cand
        else:
            rule = rules.sec_forms.get(form)
            if rule:
                best = (rules.base_scores[rule["base_key"]], rule["event_type"], rule["base_key"], bool(rule.get("watch")), None, f"form {form}")
        if best is None:
            best = (rules.base_scores["reg_fd_other"], "SEC Filing" if not form.startswith("8-K") else "Other", "reg_fd_other", False, None, f"form {form}")
        if best[2] == "reg_fd_other" and article.text:
            # 8.01 / 7.01 / 6-K with no specific item mapping: let the text rules upgrade it.
            for rule, rx in rules.event_rules:
                if rx.search(article.text[: rules.text_upgrade_chars]) and rules.base_scores[rule["base_key"]] > best[0]:
                    best = (rules.base_scores[rule["base_key"]], rule["event_type"], rule["base_key"], bool(rule.get("watch")), None, f"text rule {rule['name']}")
                    break
        _, article.event_type, article.base_key, watch, forced_sentiment, article.rule = best
        sentiment_text = f"{article.title} {article.text[:2000]}"
    else:
        matched = None
        for target in (article.title, article.short_text()):
            for rule, rx in rules.event_rules:
                if rx.search(target):
                    matched = rule
                    break
            if matched:
                break
        rule = matched or rules.fallback
        article.event_type, article.base_key = rule["event_type"], rule["base_key"]
        watch = bool(rule.get("watch"))
        article.rule = f"event rule {rule.get('name', 'fallback')}"
        sentiment_text = article.short_text()
    sentiment, watch_hint = sentiment_for(sentiment_text, rules)
    article.sentiment = forced_sentiment or sentiment
    article.watch = watch or watch_hint


def screen(ctx: Context, articles: list[Article]) -> tuple[list[Article], list[Drop]]:
    rules = ctx.rules
    retention_cutoff = ctx.now - timedelta(days=float(ctx.cfg["digest"]["retention_days"]))
    kept: list[Article] = []
    drops: list[Drop] = []
    seen_urls: set[str] = set()
    for art in articles:
        def drop(reason: str, detail: str = "") -> None:
            drops.append(Drop(reason, art.ticker, art.origin, art.title, detail))

        if art.ticker not in ctx.aliases:
            drop("ticker_not_in_run")
            continue
        if art.url in seen_urls:
            drop("duplicate_url")
            continue
        seen_urls.add(art.url)
        if art.published_at < retention_cutoff:
            drop("older_than_retention", iso(art.published_at))
            continue
        reason = screen_reason(art, ctx)
        if reason:
            drop(reason)
            continue
        classify(art, rules)
        if (art.kind == "news" and rules.drop_unclassified and art.rule.endswith("fallback")
                and art.publisher.lower() not in rules.tier1):
            drop("unclassified_news")
            continue
        kept.append(art)
    return kept, drops


def screen_reason(art: Article, ctx: Context) -> str | None:
    """Return the name of the rule that drops this article, or None to keep it."""
    rules = ctx.rules
    text = art.short_text()
    if art.kind != "sec_filing" and rules.relevance_check:
        scope = strip_publisher_suffix(art.title, art.publisher, rules) if rules.relevance_title_only else text
        if not is_relevant(scope, art.ticker, ctx.aliases[art.ticker]):
            return "not_about_ticker"
    primary = art.kind in ("sec_filing", "press_release")
    if not (primary and rules.primary_bypass):
        hit = next((name for name, rx in rules.drop if rx.search(strip_publisher_suffix(art.title, art.publisher, rules)) or rx.search(art.snippet)), None)
        if hit:
            return hit
    if art.kind == "news" and rules.require_keep and not any(rx.search(text) for _, rx in rules.keep):
        return "no_keep_match"
    return None



# ------------------------------------------------------------------------------------------------
# Clustering and merge with the previous feed
# ------------------------------------------------------------------------------------------------


def parse_breakdown(item: dict, rules: Rules) -> tuple[str | None, set[str]]:
    base_key = None
    flags: set[str] = set()
    for line in item.get("score_breakdown") or []:
        match = re.match(r"base (\S+) \d+", str(line))
        if match and match.group(1) in rules.base_scores:
            base_key = match.group(1)
        if "quantified figure" in line:
            flags.add("quantified_figure")
        if "large relative" in line:
            flags.add("large_deal_value")
        if "going concern" in line:
            flags.add("periodic_report_red_flag")
    return base_key, flags


DEFAULT_BASE_BY_EVENT = {
    "Earnings": "earnings", "Guidance": "guidance", "SEC Filing": "periodic_report", "Investor Event": "conference_presentation",
    "M&A / Contract": "major_contract", "Executive Change": "officer_director_change", "Executive Statement": "executive_statement",
    "Capital Return": "capital_return_program", "Insider Trade": "insider_trade", "Other": "other",
}


def clusters_from_previous(ctx: Context, prev_feed: dict | None) -> list[Cluster]:
    if not prev_feed:
        return []
    tickers = {t["ticker"] for t in ctx.tickers}
    retention_cutoff = ctx.now - timedelta(days=float(ctx.cfg["digest"]["retention_days"]))
    clusters = []
    for item in prev_feed.get("items", []):
        if item.get("ticker") not in tickers:
            continue
        base_key, flags = parse_breakdown(item, ctx.rules)
        event_type = item.get("event_type") if item.get("event_type") in EVENT_TYPES else "Other"
        base_key = base_key or DEFAULT_BASE_BY_EVENT[event_type]
        articles = []
        for src in item.get("sources", []):
            published = parse_iso(src.get("published_at", ""))
            if not published or not src.get("url"):
                continue
            articles.append(Article(
                ticker=item["ticker"], title=str(src.get("title", "")), url=str(src["url"]), publisher=str(src.get("publisher", "")),
                kind=src.get("kind") if src.get("kind") in ("sec_filing", "press_release", "news") else "news",
                published_at=published, form=src.get("form"), accession=src.get("accession"), origin="previous", from_prev=True,
                event_type=event_type, base_key=base_key, watch=bool(item.get("watch")),
                sentiment=item.get("sentiment") if item.get("sentiment") in SENTIMENTS else "Neutral",
            ))
        if not articles:
            continue
        if not any(a.kind in ("sec_filing", "press_release") for a in articles):
            survivors = [a for a in articles if screen_reason(a, ctx) is None]
            if not survivors:
                log(logging.INFO, "rescreen_dropped", id=item.get("id"), ticker=item["ticker"],
                    reason=screen_reason(articles[0], ctx), title=articles[0].title)
                continue
            if survivors[0] is not articles[0] or len(survivors) != len(articles):
                articles = survivors
        primaries = [a.published_at for a in articles if a.kind in ("sec_filing", "press_release")]
        if primaries:
            # News from well before the company's own announcement is a different story that an older rule let in.
            anchor = ctx.rules.anchor_rules.get(event_type) or {}
            too_early = min(primaries) - timedelta(hours=float(anchor.get("hours", ctx.rules.window_hours)))
            strays = [a for a in articles if a.kind == "news" and a.published_at < too_early]
            for a in strays:
                log(logging.INFO, "stray_source_removed", id=item.get("id"), ticker=item["ticker"], title=a.title)
            articles = [a for a in articles if a not in strays]
        if all(a.kind == "news" for a in articles):
            reclassify_news(articles, ctx.rules)
        cluster = Cluster(ticker=item["ticker"], articles=articles, prev=item, prev_flags=flags)
        if cluster.earliest() < retention_cutoff:
            log(logging.INFO, "retention_expired", id=item.get("id"), ticker=item["ticker"])
            continue
        clusters.append(cluster)
    return clusters


def reclassify_news(articles: list[Article], rules: Rules) -> None:
    """Kept news goes through today's rules again, so a rule fix also corrects older stories. No match keeps the old label."""
    for art in articles:
        probe = Article(ticker=art.ticker, title=art.title, url=art.url, publisher=art.publisher, kind="news", published_at=art.published_at)
        classify(probe, rules)
        if probe.base_key != rules.fallback["base_key"] and (probe.event_type, probe.base_key) != (art.event_type, art.base_key):
            art.event_type, art.base_key, art.reclassified = probe.event_type, probe.base_key, True


def enrich_previous(prev: Article, fresh: Article, rules: Rules) -> None:
    """A filing kept from an earlier run is fetched again while it is inside the SEC lookback: take its text, then re-run the rules."""
    if prev.text or not fresh.text:
        return
    prev.text, prev.items_8k = fresh.text, fresh.items_8k
    prev.snippet = prev.snippet or fresh.snippet
    if prev.kind == "sec_filing":
        classify(fresh, rules)
        if (fresh.event_type, fresh.base_key) != (prev.event_type, prev.base_key):
            prev.event_type, prev.base_key, prev.reclassified = fresh.event_type, fresh.base_key, True


def backfill_filing_text(ctx: Context, clusters: list[Cluster]) -> None:
    """Kept 8-Ks older than the SEC lookback whose card only repeats the headline: fetch their text once more."""
    cfg = ctx.src_cfg("sec_edgar")
    user_agent = os.environ.get("SEC_USER_AGENT", "").strip()
    limit = int(cfg.get("backfill_text_per_run", 0))
    if not (cfg.get("enabled", True) and cfg.get("fetch_filing_text") and user_agent and limit > 0):
        return
    http = Http(user_agent)
    done = 0
    for cluster in clusters:
        if done >= limit:
            break
        if not cluster.prev or not headline_only(cluster.prev):
            continue
        filing = next((a for a in cluster.articles if a.kind == "sec_filing" and not a.text and a.accession
                       and (a.form or "") in cfg.get("filing_text_forms", [])), None)
        cik = ctx.ciks.get(cluster.ticker)
        if not filing or not cik:
            continue
        done += 1
        fresh = Article(ticker=filing.ticker, title=filing.title, url=filing.url, publisher=filing.publisher, kind="sec_filing",
                        published_at=filing.published_at, form=filing.form, accession=filing.accession, items_8k=sec_items_from_title(filing.title))
        try:
            fresh.text = fetch_filing_text(http, ctx, cik, filing.accession, filing.url.rsplit("/", 1)[-1])
        except requests.RequestException as exc:
            log(logging.WARNING, "filing_text_failed", ticker=filing.ticker, accession=filing.accession, error=short_error(exc))
            continue
        enrich_previous(filing, fresh, ctx.rules)
        log(logging.INFO, "filing_text_backfilled", ticker=filing.ticker, accession=filing.accession, chars=len(filing.text))


def sec_items_from_title(title: str) -> list[str]:
    return re.findall(r"\bItem (\d\.\d{2})\b", title or "")


def content_match(filing: Article, other: Article, rules: Rules) -> bool:
    """An 8-K/6-K whose exhibit text contains the press release headline belongs with that release."""
    if not filing.text or other.kind == "sec_filing":
        return False
    tokens = normalize_title(other.title, other.publisher, rules).split()
    if len(tokens) < 4:
        return False
    body = " " + " ".join(normalize_title(filing.text[:6000], "", rules).split()) + " "
    present = sum(1 for tok in tokens if f" {tok} " in body)
    return present / len(tokens) >= 0.8


def token_overlap(a: str, b: str) -> float:
    sa, sb = set(a.split()), set(b.split())
    return len(sa & sb) / len(sa | sb) if sa and sb else 0.0


def is_deal_filing(article: Article, rules: Rules) -> bool:
    return article.kind == "sec_filing" and (article.form or "").upper() in rules.deal_forms


def story_tokens(article: Article, ctx: Context) -> set[str]:
    """Title words that describe the story: the company's own name and ticker say nothing about which story it is."""
    rules = ctx.rules
    name_words = {article.ticker.lower()}
    for alias in ctx.aliases.get(article.ticker, []):
        name_words |= set(normalize_title(alias, "", rules).split())
    return {w for w in normalize_title(article.title, article.publisher, rules).split() if w not in name_words and len(w) > 1}


def same_story(article: Article, cluster: Cluster, ctx: Context) -> bool:
    rules = ctx.rules
    if rules.story_hours <= 0 or article.kind != "news" or any(a.kind != "news" for a in cluster.articles):
        return False
    mine = story_tokens(article, ctx)
    for other in cluster.articles:
        if abs(article.published_at - other.published_at) > timedelta(hours=rules.story_hours):
            continue
        theirs = story_tokens(other, ctx)
        shared = mine & theirs
        if len(shared) >= rules.story_min_shared and len(shared) / len(mine | theirs) >= rules.story_min_overlap:
            return True
    return False


def find_cluster(article: Article, clusters: list[Cluster], ctx: Context) -> Cluster | None:
    rules = ctx.rules
    window = timedelta(hours=rules.window_hours)
    norm = normalize_title(article.title, article.publisher, rules)
    deal_like = is_deal_filing(article, rules) or bool(rules.deal_headline and rules.deal_headline.search(article.title))
    for cluster in clusters:
        if cluster.ticker != article.ticker:
            continue
        if article.accession and any(a.accession == article.accession for a in cluster.articles):
            return cluster
        if any(a.url == article.url for a in cluster.articles):
            return cluster
        if deal_like and any(is_deal_filing(a, rules) and abs(article.published_at - a.published_at) <= timedelta(days=rules.deal_days)
                             for a in cluster.articles):
            return cluster
        if same_story(article, cluster, ctx):
            return cluster
        primary = cluster.ordered(lambda a: source_rank(a, rules))[0]
        same_group = rules.same_group(primary.event_type, article.event_type)
        anchor = rules.anchor_rules.get(primary.event_type)
        # The anchor rule measures from the company release itself, not from the cluster's earliest report:
        # coverage of a deal can start days before the official announcement.
        if same_group and anchor and article.kind != "sec_filing":
            for other in cluster.articles:
                if (other.kind in ("sec_filing", "press_release")
                        and abs(article.published_at - other.published_at) <= timedelta(hours=float(anchor["hours"]))
                        and token_overlap(norm, normalize_title(other.title, other.publisher, rules)) >= float(anchor["min_token_overlap"])):
                    return cluster
        if abs(article.published_at - cluster.earliest()) > window:
            continue
        if any(content_match(a, article, rules) or content_match(article, a, rules) for a in cluster.articles):
            return cluster
        if not same_group:
            continue
        for other in cluster.articles:
            ratio = difflib.SequenceMatcher(None, norm, normalize_title(other.title, other.publisher, rules)).ratio()
            if ratio >= rules.similarity:
                return cluster
            pubs = {article.publisher.lower(), other.publisher.lower()}
            reprint = bool(pubs & rules.wires) and bool(pubs & rules.aggregators) or (article.kind == "press_release" and other.kind == "press_release")
            if reprint and ratio >= rules.reprint_similarity:
                return cluster
    return None


def merge_into(target: Cluster, other: Cluster) -> None:
    """Fold one cluster into another. The target keeps its ID and event type; first_seen_at becomes the earlier of the two."""
    target.articles.extend(a for a in other.articles if a.url not in {b.url for b in target.articles})
    target.prev_flags |= other.prev_flags
    if not other.prev:
        return
    if not target.prev:
        target.prev = other.prev
        return
    seen = [x for x in (target.prev.get("first_seen_at"), other.prev.get("first_seen_at")) if x]
    if seen:
        target.prev = {**target.prev, "first_seen_at": min(seen)}


def build_clusters(ctx: Context, articles: list[Article], prev_clusters: list[Cluster]) -> list[Cluster]:
    rules = ctx.rules
    clusters: list[Cluster] = []
    # Items kept from earlier runs can belong together under rules added since (one deal thread, one story).
    def has_primary(c: Cluster) -> bool:
        return any(a.kind in ("sec_filing", "press_release") for a in c.articles)
    # Primary-source clusters go first, so the coverage that belongs with them has somewhere to join.
    for prev in sorted(prev_clusters, key=lambda c: (not has_primary(c), (c.prev or {}).get("first_seen_at") or "~")):
        target = next((t for a in prev.articles for t in [find_cluster(a, clusters, ctx)] if t), None)
        if target:
            merge_into(target, prev)
            log(logging.INFO, "merged_previous", ticker=prev.ticker, id=(prev.prev or {}).get("id"), into=(target.prev or {}).get("id"))
        else:
            clusters.append(prev)
    kept = {a.url: a for c in clusters for a in c.articles}
    known = set(kept)
    for art in sorted(articles, key=lambda a: (source_rank(a, rules), a.published_at)):
        if art.url in known:
            if art.url in kept:
                enrich_previous(kept[art.url], art, rules)
            continue
        target = find_cluster(art, clusters, ctx)
        if target:
            target.articles.append(art)
            log(logging.DEBUG, "clustered", ticker=art.ticker, title=art.title, into=target.prev.get("id") if target.prev else "new")
        else:
            clusters.append(Cluster(ticker=art.ticker, articles=[art]))
        known.add(art.url)
    return clusters


# ------------------------------------------------------------------------------------------------
# Scoring
# ------------------------------------------------------------------------------------------------


def parse_deal_values(text: str, rules: Rules) -> list[float]:
    values = []
    for match in rules.deal_value.finditer(text):
        try:
            number = float(match.group(1).replace(",", ""))
        except ValueError:
            continue
        unit = match.group(2).lower()
        values.append(number * (1e9 if unit in ("billion", "bn", "b") else 1e6))
    return values


def distinct_publishers(cluster: Cluster, rules: Rules) -> set[str]:
    pubs = {a.publisher.strip().lower() for a in cluster.articles if a.publisher}
    if any(a.kind == "press_release" for a in cluster.articles):
        pubs -= rules.aggregators  # a wire release and its reprints count once
    return pubs


def score_cluster(cluster: Cluster, lead: Article, ctx: Context) -> tuple[int, list[str], set[str]]:
    rules = ctx.rules
    mods = rules.mods
    base = rules.base_scores[lead.base_key]
    total = base
    lines = [f"base {lead.base_key} {base}"]
    flags = set(cluster.prev_flags)

    def add(key: str, **fmt: Any) -> None:
        nonlocal total
        value = int(mods[key])
        total += value
        lines.append(SCORE_LABELS[key].format(v=f"{value:+d}" if value < 0 else value, **fmt))

    if any(a.kind in ("sec_filing", "press_release") for a in cluster.articles):
        add("primary_source")
    min_pubs = int(mods["corroboration_min_publishers"])
    if len(distinct_publishers(cluster, rules)) >= min_pubs:
        add("corroborated", n=min_pubs)

    quant_text = " ".join(
        a.short_text() + (" " + a.text[:3000] if a.kind == "sec_filing" and (a.form or "").startswith(("8-K", "6-K")) else "")
        for a in cluster.articles
    )
    if rules.quantified.search(quant_text):
        flags.add("quantified_figure")
    if lead.base_key == "periodic_report" and any(a.kind == "sec_filing" and a.text and rules.red_flag.search(a.text) for a in cluster.articles):
        flags.add("periodic_report_red_flag")
    if lead.event_type == "M&A / Contract":
        values = parse_deal_values(" ".join(a.short_text() + " " + a.text[:3000] for a in cluster.articles), rules)
        cap = ctx.market_caps.get(cluster.ticker)
        threshold = cap * rules.large_pct / 100 if cap else rules.large_fallback
        if values and max(values) >= threshold:
            flags.add("large_deal_value")
    for key in FLAG_MODIFIERS:
        if key in flags and (key != "periodic_report_red_flag" or lead.base_key == "periodic_report"):
            add(key)

    if not any(a.kind in ("sec_filing", "press_release") for a in cluster.articles):
        tier1 = any(a.publisher.lower() in rules.tier1 for a in cluster.articles)
        cap = rules.cap_tier1_only if tier1 else rules.cap_news_only
        if total > cap:
            lines.append(f"capped at {cap} (no primary source{'' if tier1 else ' or tier-1 outlet'})")
            total = cap

    age_hours = (ctx.now - cluster.earliest()).total_seconds() / 3600
    if age_hours > 72:
        extra_days = int((age_hours - 72) // 24)
        if extra_days and rules.decay_per_day:
            value = max(int(mods["older_than_72h"]) + rules.decay_per_day * extra_days, rules.decay_max)
            total += value
            lines.append(SCORE_LABELS["age_decay"].format(v=f"{value:+d}", d=int(age_hours // 24)))
        else:
            add("older_than_72h")
    elif age_hours > 24:
        add("older_than_24h")
    clamped = max(0, min(100, total))
    if clamped != total:
        lines.append(f"clamped to {clamped}")
    return clamped, lines, flags


# ------------------------------------------------------------------------------------------------
# Summaries (Gemini with guardrails, extractive fallback)
# ------------------------------------------------------------------------------------------------

NUMBER_TOKEN = re.compile(r"\d[\d,]*(?:\.\d+)?")


def numbers_verbatim(text: str, source_text: str) -> bool:
    return all(tok in source_text for tok in NUMBER_TOKEN.findall(text))


def source_text_for(cluster: Cluster, lead: Article, ctx: Context) -> str:
    max_chars = int(ctx.src_cfg("gemini")["max_input_chars"])
    lines = [f"HEADLINE: {strip_publisher_suffix(lead.title, lead.publisher, ctx.rules)}"]
    for art in cluster.ordered(lambda a: source_rank(a, ctx.rules)):
        lines.append(f"[{art.publisher}] {art.title}" + (f". {art.snippet}" if art.snippet else ""))
    filing = next((a for a in cluster.articles if a.kind == "sec_filing" and a.text), None)
    if filing:
        lines.append(f"FILING TEXT ({filing.form}): {filing.text}")
    return truncate("\n".join(lines), max_chars)


def extractive_summary(cluster: Cluster, lead: Article, headline: str, ctx: Context) -> dict:
    rules = ctx.rules
    ordered = cluster.ordered(lambda a: source_rank(a, rules))
    body_sources = [a.text for a in ordered if a.kind == "sec_filing" and (a.form or "").startswith(("8-K", "6-K")) and a.text]
    body_sources += [a.snippet for a in ordered if a.snippet]
    sentences: list[str] = []
    for body in body_sources:
        sentences = [s for s in split_sentences(body) if good_sentence(s)]
        if sentences:
            break
    what = " ".join(sentences[: rules.extractive_count]) if sentences else f"{headline.rstrip('.')}."
    pool: list[str] = []
    for body in body_sources:
        for sentence in split_sentences(body):
            if good_sentence(sentence) and rules.key_sentence.search(sentence) and sentence not in what and sentence not in pool:
                pool.append(truncate(sentence, 220))
    return {
        "what_happened": truncate(what, 420),
        "key_numbers": pool[: rules.max_key_numbers],
        "why_it_matters": rules.why_templates.get(lead.event_type, rules.why_templates.get("Other", "")),
        "summary_method": "extractive",
    }


class GeminiError(Exception):
    pass


GEMINI_PROMPT = """You summarize corporate news for an institutional investor.
Use ONLY the SOURCE TEXT. Do not add outside knowledge.
Rules:
1. what_happened: one or two factual sentences.
2. key_numbers: up to 4 short bullets with figures copied EXACTLY as written in the source (revenue, EPS, guidance ranges, deal values, share counts). Never compute, convert, round, annualize or infer a number. If the source has no such figures, return ["Not reported"].
3. why_it_matters: one sentence on relevance to the investment case. No price predictions, no recommendations.
Company: {name} ({ticker}). Event type: {event_type}.

SOURCE TEXT:
{source}"""


def gemini_summary(ctx: Context, cluster: Cluster, lead: Article, source_text: str) -> dict:
    cfg = ctx.src_cfg("gemini")
    key = os.environ.get("GEMINI_API_KEY", "").strip()
    model = os.environ.get("GEMINI_MODEL", "").strip()
    url = cfg["api_url_template"].format(model=quote_plus(model))
    body = {
        "contents": [{"role": "user", "parts": [{"text": GEMINI_PROMPT.format(
            name=ctx.core_names.get(cluster.ticker, cluster.ticker), ticker=cluster.ticker, event_type=lead.event_type, source=source_text)}]}],
        "generationConfig": {
            "temperature": float(cfg["temperature"]),
            "responseMimeType": "application/json",
            "responseSchema": {
                "type": "OBJECT",
                "properties": {
                    "what_happened": {"type": "STRING"},
                    "key_numbers": {"type": "ARRAY", "items": {"type": "STRING"}},
                    "why_it_matters": {"type": "STRING"},
                },
                "required": ["what_happened", "key_numbers", "why_it_matters"],
            },
        },
    }
    headers = {"x-goog-api-key": key, "Content-Type": "application/json"}
    delay = float(cfg["backoff_base_seconds"])
    last_error = "unknown"
    for attempt in range(int(cfg["max_retries"]) + 1):
        try:
            resp = requests.post(url, json=body, headers=headers, timeout=float(cfg["timeout_seconds"]))
        except (requests.Timeout, requests.ConnectionError) as exc:
            last_error = short_error(exc)
        else:
            if resp.status_code == 200:
                try:
                    data = resp.json()
                    text = data["candidates"][0]["content"]["parts"][0]["text"]
                    obj = json.loads(text)
                except (KeyError, IndexError, TypeError, ValueError) as exc:
                    raise GeminiError(f"unparseable response: {type(exc).__name__}") from exc
                if not isinstance(obj, dict):
                    raise GeminiError("response is not a JSON object")
                return obj
            last_error = f"http {resp.status_code}"
            if resp.status_code not in (429, 500, 502, 503, 504):
                raise GeminiError(last_error)
            retry_after = resp.headers.get("Retry-After", "")
            if retry_after.isdigit():
                delay = max(delay, float(retry_after))
        if attempt < int(cfg["max_retries"]):
            time.sleep(min(delay, float(cfg["backoff_max_seconds"])))
            delay *= 2
    if last_error == "http 429":
        ctx.gemini_stopped = True  # quota exhausted: stop calling for the rest of this run
    raise GeminiError(f"{last_error} after {cfg['max_retries']} retries")


def guard_gemini(obj: dict, source_text: str, fallback: dict, ctx: Context, cluster: Cluster) -> dict:
    """Apply the guardrails: every number in key_numbers must appear verbatim in the source text."""
    not_reported = ctx.cfg["summaries"]["not_reported"].lower()
    what = str(obj.get("what_happened") or "").strip()
    why = str(obj.get("why_it_matters") or "").strip()
    raw_numbers = obj.get("key_numbers") if isinstance(obj.get("key_numbers"), list) else []
    numbers = []
    for bullet in raw_numbers:
        bullet = str(bullet).strip()
        if not bullet or bullet.lower().rstrip(".") == not_reported:
            continue
        if not NUMBER_TOKEN.search(bullet):
            continue
        if numbers_verbatim(bullet, source_text):
            numbers.append(truncate(bullet, 200))
        else:
            log(logging.WARNING, "gemini_number_stripped", ticker=cluster.ticker, bullet=bullet)
    if not what or not numbers_verbatim(what, source_text):
        if what:
            log(logging.WARNING, "gemini_what_happened_replaced", ticker=cluster.ticker, reason="number not in source")
        what = fallback["what_happened"]
    if not why or not numbers_verbatim(why, source_text):
        why = fallback["why_it_matters"]
    return {
        "what_happened": truncate(what, 420),
        "key_numbers": numbers[: ctx.rules.max_key_numbers],
        "why_it_matters": truncate(why, 300),
        "summary_method": "gemini",
    }


def gemini_available(ctx: Context) -> bool:
    health = ctx.health["gemini"]
    cfg = ctx.src_cfg("gemini")
    return (health.enabled and not ctx.gemini_stopped and ctx.gemini_calls < int(cfg["max_calls_per_run"]))


def init_gemini(ctx: Context) -> None:
    health = ctx.health["gemini"]
    if ctx.sample:
        health.disable("sample mode makes no network calls")
    elif not ctx.src_cfg("gemini").get("enabled", True):
        health.disable("disabled in config.json")
    elif not os.environ.get("GEMINI_API_KEY", "").strip():
        health.disable("GEMINI_API_KEY not set")
    elif not os.environ.get("GEMINI_MODEL", "").strip():
        health.disable("GEMINI_MODEL not set")


def headline_only(item: dict) -> bool:
    """A summary that only repeats the headline: rebuilt as soon as the filing text is available again."""
    norm = lambda s: re.sub(r"\W+", " ", str(s or "")).strip().lower()
    return norm(item.get("what_happened")) == norm(item.get("headline"))


def summarize(ctx: Context, cluster: Cluster, lead: Article, headline: str) -> dict:
    prev = cluster.prev
    if (prev and prev.get("what_happened") and not looks_like_cover_page(prev["what_happened"])
            and not (headline_only(prev) and any(a.text for a in cluster.articles))
            and not any(not a.from_prev and a is lead for a in cluster.articles)):
        kept = {k: prev.get(k) for k in ("what_happened", "key_numbers", "why_it_matters", "summary_method")}
        if lead.reclassified and kept["summary_method"] != "gemini":
            kept["why_it_matters"] = ctx.rules.why_templates.get(lead.event_type, kept["why_it_matters"])
        return kept
    fallback = extractive_summary(cluster, lead, headline, ctx)
    if not gemini_available(ctx):
        return fallback
    health = ctx.health["gemini"]
    source_text = source_text_for(cluster, lead, ctx)
    ctx.gemini_calls += 1
    try:
        obj = gemini_summary(ctx, cluster, lead, source_text)
        health.ok_calls += 1
        health.items_fetched += 1
        return guard_gemini(obj, source_text, fallback, ctx, cluster)
    except (GeminiError, requests.RequestException) as exc:
        health.error(f"{redact(str(exc))[:100]}: {cluster.ticker}")
        return fallback


# ------------------------------------------------------------------------------------------------
# Building items and the feed
# ------------------------------------------------------------------------------------------------


def make_id(ticker: str, event_type: str, normalized_title: str, bucket: str, taken: set[str]) -> str:
    salt = ""
    n = 1
    while True:
        digest = hashlib.sha1(f"{ticker}|{event_type}|{normalized_title}|{bucket}{salt}".encode("utf-8")).hexdigest()[:12]
        if digest not in taken:
            return digest
        n += 1
        salt = f"|{n}"


def card_headline(cluster: Cluster, lead: Article, ctx: Context) -> str:
    rules = ctx.rules
    if lead.kind == "sec_filing":
        releases = [a for a in cluster.articles if a.kind == "press_release" and abs(a.published_at - lead.published_at) <= timedelta(hours=24)]
        if releases:
            return strip_publisher_suffix(releases[0].title, releases[0].publisher, rules)
        name = ctx.core_names.get(cluster.ticker, cluster.ticker)
        detail = lead.title.split(": ", 1)[-1]
        return f"{name} files {lead.form}: {detail}"
    return strip_publisher_suffix(lead.title, lead.publisher, rules)


def finalize(ctx: Context, clusters: list[Cluster], drops: list[Drop]) -> list[dict]:
    rules = ctx.rules
    items: list[dict] = []
    taken = {c.prev["id"] for c in clusters if c.prev and c.prev.get("id")}
    window_start, window_end = ctx.window_start, ctx.now
    for cluster in clusters:
        ordered = cluster.ordered(lambda a: source_rank(a, rules))
        lead = ordered[0]
        if cluster.prev and lead.from_prev and not lead.reclassified:
            lead.event_type = cluster.prev.get("event_type", lead.event_type)
        score, breakdown, _flags = score_cluster(cluster, lead, ctx)
        age_days = (ctx.now - cluster.earliest()).total_seconds() / 86400
        if cluster.prev and ((score < rules.medium_min and age_days > rules.low_retention_days)
                             or (score < rules.min_materiality and age_days > 3)):
            log(logging.INFO, "retention_low_pruned", id=cluster.prev.get("id"), ticker=cluster.ticker, score=score, age_days=round(age_days, 1))
            continue
        if not cluster.prev and score < rules.min_materiality:
            for art in cluster.articles:
                drops.append(Drop("below_min_materiality", art.ticker, art.origin, art.title, f"score {score}"))
            continue
        headline = card_headline(cluster, lead, ctx)
        if cluster.prev:
            item_id = cluster.prev["id"]
            first_seen = parse_iso(cluster.prev.get("first_seen_at", "")) or ctx.now
        else:
            bucket = cluster.earliest().astimezone(ET).date().isoformat()
            item_id = make_id(cluster.ticker, lead.event_type, normalize_title(lead.title, lead.publisher, rules), bucket, taken)
            taken.add(item_id)
            first_seen = ctx.now
        summary = summarize(ctx, cluster, lead, headline)
        if lead.from_prev and cluster.prev:
            sentiment, watch = cluster.prev.get("sentiment", "Neutral"), bool(cluster.prev.get("watch"))
        else:
            sentiment, watch = lead.sentiment, lead.watch or any(a.watch for a in cluster.articles if not a.from_prev)
            if sentiment == "Neutral":
                votes = {a.sentiment for a in cluster.articles if not a.from_prev and a.sentiment != "Neutral"}
                if len(votes) == 1:
                    sentiment = votes.pop()
        sources = [art.to_source("primary" if i == 0 else "secondary") for i, art in enumerate(ordered)]
        items.append({
            "id": item_id,
            "ticker": cluster.ticker,
            "event_type": lead.event_type,
            "sentiment": sentiment if sentiment in SENTIMENTS else "Neutral",
            "watch": bool(watch),
            "materiality": score,
            "tier": rules.tier_for(score),
            "headline": headline,
            "what_happened": summary["what_happened"],
            "key_numbers": list(summary["key_numbers"] or []),
            "why_it_matters": summary["why_it_matters"],
            "summary_method": summary["summary_method"] if summary["summary_method"] in ("gemini", "extractive") else "extractive",
            "published_at": iso(cluster.earliest()),
            "first_seen_at": iso(first_seen),
            "is_new": window_start < first_seen <= window_end,
            "cluster_size": len(sources),
            "score_breakdown": breakdown,
            "sources": sources,
        })
    items.sort(key=lambda i: (-i["materiality"], -(parse_iso(i["published_at"]) or ctx.now).timestamp()))
    return items


def quartr_url(ticker: str, template: str, fallback: str) -> str:
    tpl = template if "{ticker}" in (template or "") else fallback
    return tpl.replace("{ticker}", quote_plus(ticker))


def build_feed(ctx: Context, items: list[dict]) -> dict:
    fallback = ctx.cfg["quartr"]["fallback_url_template"]
    tickers = {}
    for entry in ctx.tickers:
        t = entry["ticker"]
        cik = ctx.ciks.get(t) or entry.get("cik")
        tickers[t] = {
            "name": entry["name"],
            "cik": cik,
            "in_last_batch": True,
            "next_event": ctx.next_events.get(t),
            "quartr_url": quartr_url(t, ctx.watchlist["quartr_url_template"], fallback),
            "quartr_verified": False,
        }
    feed: dict[str, Any] = {"schema_version": SCHEMA_VERSION}
    if ctx.sample:
        feed["is_sample"] = True
    feed.update({
        "generated_at": iso(ctx.now),
        "watchlist_version": ctx.watchlist["version"],
        "window": {"start": iso(ctx.window_start), "end": iso(ctx.now)},
        "source_health": [ctx.health[s].to_json() for s in ALL_SOURCES],
        "items": items,
        "tickers": tickers,
    })
    return feed


def check_invariants(feed: dict, rules: Rules) -> None:
    ids = set()
    for item in feed["items"]:
        assert item["event_type"] in EVENT_TYPES, item["id"]
        assert item["sentiment"] in SENTIMENTS, item["id"]
        assert item["tier"] == rules.tier_for(item["materiality"]), item["id"]
        assert 0 <= item["materiality"] <= 100, item["id"]
        primaries = [s for s in item["sources"] if s["role"] == "primary"]
        assert len(primaries) == 1 and item["sources"][0]["role"] == "primary", item["id"]
        assert item["cluster_size"] == len(item["sources"]), item["id"]
        assert re.fullmatch(r"[0-9a-f]{12}", item["id"]) and item["id"] not in ids, item["id"]
        ids.add(item["id"])
        assert item["ticker"] in feed["tickers"], item["id"]
        for ts in [item["published_at"], item["first_seen_at"]] + [s["published_at"] for s in item["sources"]]:
            assert parse_iso(ts) is not None and ts.endswith("Z"), item["id"]


def comparable(feed: dict | None, ignore: list[str]) -> str:
    """Serialize a feed for diffing, without the volatile fields (dotted paths allowed, e.g. window.end)."""
    if not feed:
        return ""
    data = json.loads(json.dumps(feed))
    for path in ignore:
        node = data
        parts = path.split(".")
        for part in parts[:-1]:
            node = node.get(part) if isinstance(node, dict) else None
        if isinstance(node, dict):
            node.pop(parts[-1], None)
    return json.dumps(data, sort_keys=True, ensure_ascii=False)


def load_previous_feed(path: Path) -> dict | None:
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        log(logging.WARNING, "previous_feed_unreadable", error=short_error(exc))
        return None
    if not isinstance(data, dict) or data.get("schema_version") != SCHEMA_VERSION:
        log(logging.WARNING, "previous_feed_ignored", reason="unknown schema_version")
        return None
    return data


# ------------------------------------------------------------------------------------------------
# Sample mode (offline): synthetic articles pushed through the real pipeline
# ------------------------------------------------------------------------------------------------


def sample_articles(ctx: Context) -> list[Article]:
    close = ctx.window_start
    now = ctx.now
    ex = "https://example.com/sample"

    def at(hours_after_close: float) -> datetime:
        return min(close + timedelta(hours=hours_after_close), now - timedelta(minutes=5))

    def ago(hours: float) -> datetime:
        return now - timedelta(hours=hours)

    def edgar(t: str, form: str) -> str:
        return f"https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK={t}&type={quote_plus(form)}&dateb=&owner=include&count=40"

    def news(t, title, pub, when, snippet="", kind=None, url=None):
        aliases = ctx.aliases.get(t, [t])
        k = kind or detect_kind(pub, url or "", strip_publisher_suffix(title, pub, ctx.rules), t, aliases, ctx.rules)
        origin = "yahoo_finance" if pub == "Yahoo Finance" else "google_news"
        slug = re.sub(r"[^a-z0-9]+", "-", f"{pub} {title}".lower())[:80].strip("-")
        return Article(ticker=t, title=title, url=url or f"{ex}/{t.lower()}-{slug}", publisher=pub, kind=k, published_at=when, snippet=snippet, origin=origin)

    def filing(t, form, items, when, text, acc):
        art = Article(ticker=t, title=sec_title(form, items, ""), url=edgar(t, form), publisher="SEC EDGAR", kind="sec_filing",
                      published_at=when, form=form, accession=acc, items_8k=items, origin="sec_edgar", text=text)
        art.snippet = "; ".join(f"Item {i}: {SEC_8K_ITEM_NAMES.get(i, 'Other')}" for i in items)
        return art

    arts = [
        news("VRT", "Vertiv to Acquire Liquid-Cooling Technology Provider to Expand Data Center Thermal Portfolio", "Business Wire", at(0.5),
             "Vertiv announced a definitive agreement to acquire a privately held liquid-cooling technology provider. The transaction is expected to close in the first quarter of 2027, subject to customary closing conditions. Terms were not disclosed."),
        news("VRT", "Vertiv agrees to buy liquid-cooling firm as AI data center demand climbs - Reuters", "Reuters", at(0.85),
             "Vertiv Holdings said on Wednesday it agreed to buy a liquid-cooling specialist, as it expands capacity for AI data centers."),
        filing("ANET", "8-K", ["5.02", "9.01"], at(0.17),
               "Arista Networks Announces CFO Transition. Arista Networks, Inc. announced that its Chief Financial Officer will step down effective January 31, 2027. The Board appointed a successor as Chief Financial Officer effective February 1, 2027. The outgoing CFO will remain as an advisor through a transition period.",
               "0001596532-26-000123"),
        news("ANET", "Arista Networks Announces CFO Transition", "Business Wire", at(0.08),
             "Arista Networks announced that its Chief Financial Officer will step down effective January 31, 2027, and that the board appointed a successor."),
        news("IREN", "IREN Signs Multi-Year AI Cloud Services Contract Valued at Approximately $1.2 Billion", "GlobeNewswire", at(0.5),
             "IREN Limited announced a multi-year AI cloud services contract with a hyperscale customer valued at approximately $1.2 billion over five years. Deployment is scheduled to begin in the second quarter of 2027."),
        news("IREN", "IREN Signs Multi-Year AI Cloud Services Contract Valued at Approximately $1.2 Billion", "Yahoo Finance", at(0.68),
             "IREN Limited announced a multi-year AI cloud services contract with a hyperscale customer valued at approximately $1.2 billion over five years."),
        news("CRWD", "CrowdStrike Expands Strategic Partnership with Global Systems Integrator to Deliver Falcon Platform", "Business Wire", at(0.25),
             "CrowdStrike announced an expanded strategic partnership with a global systems integrator to resell and deliver Falcon platform modules to enterprise customers."),
        news("CRWD", "CrowdStrike Expands Strategic Partnership With Global Systems Integrator to Deliver Falcon Platform", "Yahoo Finance", at(0.33),
             "CrowdStrike announced an expanded strategic partnership with a global systems integrator."),
        news("PLTR", "Palantir awarded $480 million U.S. Army software contract - Reuters", "Reuters", at(1.67),
             "Palantir Technologies was awarded a U.S. Army contract worth up to $480 million for data integration and AI software, according to a Defense Department announcement."),
        news("PLTR", "Palantir awarded $480 million Army software contract - Bloomberg", "Bloomberg", at(1.9),
             "Palantir won an Army data contract worth up to $480 million."),
        news("PLTR", "Palantir awarded $480 million U.S. Army software contract - Defense News", "Defense News", at(2.5),
             "The Army awarded Palantir a contract worth up to $480 million for data integration."),
        news("ZS", "Zscaler Announces $1 Billion Share Repurchase Program", "Business Wire", at(0.08),
             "Zscaler announced that its board of directors authorized a share repurchase program of up to $1 billion of its common stock."),
        news("IONQ", "IonQ Announces Pricing of $500 Million Public Offering of Common Stock", "Business Wire", at(6.08),
             "IonQ announced the pricing of an underwritten public offering of common stock for gross proceeds of $500 million. IonQ intends to use the net proceeds for general corporate purposes, including potential acquisitions."),
        news("IONQ", "IonQ prices $500 million public offering of common stock - Reuters", "Reuters", at(6.5),
             "IonQ priced a $500 million public offering of common stock, the company said."),
        news("MSFT", "Microsoft to Webcast Fireside Chat at January Investor Conference", "Microsoft", at(0.5),
             "Microsoft will participate in a fireside chat at an investor conference in January. A live webcast will be available on the Microsoft Investor Relations website.",
             url="https://news.microsoft.com/source/press-releases/sample-fireside-chat"),
        news("NVDA", "Nvidia CEO says demand for AI infrastructure remains strong heading into 2027 - Reuters", "Reuters", at(5.17),
             "Nvidia's chief executive said in remarks at an industry event that customer demand for AI infrastructure remains strong heading into 2027."),
        news("NVDA", "Nvidia CEO says AI infrastructure demand remains strong heading into 2027 - Bloomberg", "Bloomberg", at(5.4),
             "Nvidia's CEO said AI infrastructure demand remains strong."),
        news("NVDA", "Nvidia CEO says demand for AI infrastructure remains strong into 2027 - CNBC", "CNBC", at(5.67),
             "Nvidia's CEO said demand for AI infrastructure remains strong."),
        filing("QBTS", "DEF 14A", [], at(0.75), "", "0001907982-26-000210"),
        news("RGTI", "Rigetti Computing Announces Availability of Its Latest Quantum System on a Public Cloud Platform", "GlobeNewswire", at(0.33),
             "Rigetti Computing announced that its latest quantum processing system is now available to customers through a public cloud platform. Researchers can access the system on demand."),
        filing("AVGO", "8-K", ["2.02", "9.01"], ago(158),
               "Broadcom Inc. Announces Fourth Quarter and Fiscal Year 2026 Financial Results. Fourth quarter revenue of $18.2 billion (illustrative sample figure). The company expects first quarter fiscal year 2027 revenue of approximately $19.5 billion (illustrative sample figure). The Board declared a quarterly cash dividend.",
               "0001730168-26-000150"),
        news("AVGO", "Broadcom Inc. Announces Fourth Quarter and Fiscal Year 2026 Financial Results", "Broadcom", ago(158.1),
             "Broadcom reported fourth quarter revenue of $18.2 billion (illustrative sample figure).",
             url="https://investors.broadcom.com/news-releases/sample-q4"),
        news("AVGO", "Broadcom forecasts first-quarter revenue above estimates on AI chip demand - Reuters", "Reuters", ago(157.7),
             "Broadcom forecast first-quarter revenue above estimates on Thursday, driven by demand for its AI chips."),
        news("AVGO", "Broadcom fourth-quarter results beat estimates as AI chip sales climb - Bloomberg", "Bloomberg", ago(157.6),
             "Broadcom gave an upbeat forecast as AI chip sales climbed."),
        news("AVGO", "Broadcom fourth-quarter results: revenue tops estimates - CNBC", "CNBC", ago(157.5),
             "Broadcom reported fourth-quarter results that topped estimates."),
        filing("PANW", "10-Q", [], ago(27 * 24 - 6), "", "0001327567-26-000088"),
        news("NET", "Cloudflare CEO says AI crawler traffic is reshaping how websites are monetized - CNBC", "CNBC", ago(45),
             "Cloudflare's CEO said in a television interview that AI crawler traffic is changing how publishers monetize content."),
        # ---- noise that the rules in config.json must drop ----
        news("NVDA", "Top 10 AI Stocks to Buy in December, Including Nvidia - The Motley Fool", "The Motley Fool", at(3)),
        news("CRWV", "Why CoreWeave Stock Soared 12% Today - The Motley Fool", "The Motley Fool", at(2)),
        news("PLTR", "If You Invested $1,000 in Palantir 5 Years Ago, Here's How Much You'd Have Now - Benzinga", "Benzinga", at(4)),
        news("ANET", "Analyst raises Arista Networks price target to $160 - Investing.com", "Investing.com", at(5)),
        news("SHOP", "Shopify Q4 earnings preview: what to expect - MarketBeat", "MarketBeat", at(7)),
        news("PATH", "UiPath shares jump 8% on heavy volume - MarketWatch", "MarketWatch", at(8)),
        news("NBIS", "Nebius named among most innovative cloud companies - TechRadar", "TechRadar", at(9)),
        news("RGTI", "Quantum computing stocks rally as sector sentiment improves - Barron's", "Barron's", at(10)),
        news("IBM", "IBM announces quarterly dividend timing reminder - Old Wire", "Old Wire", ago(40 * 24)),
    ]
    tickers = {t["ticker"] for t in ctx.tickers}
    return [a for a in arts if a.ticker in tickers]


def sample_side_data(ctx: Context, articles: list[Article]) -> None:
    for source in FETCH_SOURCES:
        health = ctx.health[source]
        health.ok_calls = 1
        health.items_fetched = sum(1 for a in articles if a.origin == source) if source != "finnhub" else len(ctx.tickers)
    ctx.market_caps.update({"IREN": 12e9, "PLTR": 400e9, "VRT": 50e9, "CRWD": 90e9})
    today = ctx.now.astimezone(ET).date()
    for entry in ctx.tickers:
        t = entry["ticker"]
        ctx.ciks[t] = entry.get("cik")
        offset = 30 + int(hashlib.sha1(t.encode()).hexdigest(), 16) % 50
        day = today + timedelta(days=offset)
        while day.weekday() >= 5:
            day += timedelta(days=1)
        ctx.next_events[t] = {"type": "Earnings", "date": day.isoformat(), "source": "finnhub", "confirmed": False}


# ------------------------------------------------------------------------------------------------
# Main
# ------------------------------------------------------------------------------------------------


def parse_args(argv: list[str] | None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Build data/feed.json for the Material News Monitor.")
    p.add_argument("--dry-run", action="store_true", help="print the feed and drop reasons; write nothing")
    p.add_argument("--force", action="store_true", help="skip the ET time gate and write even if unchanged")
    p.add_argument("--sample", action="store_true", help="offline mode: synthetic articles, no network, no keys")
    p.add_argument("--tickers", help="comma-separated subset for testing, e.g. NVDA,ANET (requires --dry-run)")
    p.add_argument("--output", default=None, help="feed path (default: from config.json)")
    p.add_argument("--verbose", action="store_true", help="debug logging")
    return p.parse_args(argv)


def print_drop_report(drops: list[Drop]) -> None:
    if not drops:
        print("Dropped items: none", file=sys.stderr)
        return
    print(f"\nDropped items ({len(drops)}):", file=sys.stderr)
    width = max(len(d.reason) for d in drops)
    for d in sorted(drops, key=lambda x: (x.reason, x.ticker)):
        extra = f" [{d.detail}]" if d.detail else ""
        print(f"  {d.reason:<{width}}  {d.ticker:<5} {d.origin:<13} {truncate(d.title, 90)}{extra}", file=sys.stderr)
    print("", file=sys.stderr)


def run(args: argparse.Namespace) -> int:
    cfg = load_json_file(CONFIG_PATH)
    rules = Rules(cfg)
    watchlist = load_watchlist(WATCHLIST_PATH)
    feed_path = Path(args.output) if args.output else ROOT / cfg["output"]["feed_path"]
    _SECRET_VALUES.extend(v for v in (os.environ.get(k, "") for k in ("FINNHUB_API_KEY", "GEMINI_API_KEY", "SEC_USER_AGENT")) if v)

    if args.tickers and not args.dry_run:
        raise ConfigError("--tickers is for testing and must be combined with --dry-run (a partial feed would hide other tickers)")

    now = datetime.now(UTC).replace(microsecond=0)
    bypass = None
    if args.force:
        bypass = "--force"
    elif os.environ.get("GITHUB_EVENT_NAME") == "workflow_dispatch":
        bypass = "workflow_dispatch"
    elif args.dry_run or args.sample:
        bypass = "--dry-run/--sample"
    proceed, reason = time_gate(now, cfg, bypass)
    log(logging.INFO, "time_gate", proceed=proceed, reason=reason, now_et=now.astimezone(ET).strftime("%Y-%m-%d %H:%M %Z"))
    if not proceed:
        write_github_output(skipped=True, changed=False)
        return EXIT_OK

    tickers = watchlist["tickers"]
    if args.tickers:
        wanted = [t.strip().upper() for t in args.tickers.split(",") if t.strip()]
        unknown = [t for t in wanted if t not in {x["ticker"] for x in tickers}]
        if unknown:
            raise ConfigError(f"--tickers not in watchlist.json: {', '.join(unknown)}")
        tickers = [x for x in tickers if x["ticker"] in wanted]

    ctx = Context(cfg=cfg, rules=rules, watchlist=watchlist, tickers=tickers, now=now,
                  window_start=previous_close(now, cfg), sample=args.sample,
                  health={s: Health(s) for s in ALL_SOURCES})
    for entry in tickers:
        ctx.core_names[entry["ticker"]] = core_name(entry["name"], rules)
        ctx.aliases[entry["ticker"]] = company_aliases(entry["name"], rules)
    log(logging.INFO, "run_start", tickers=len(tickers), watchlist_version=watchlist["version"], window_start=iso(ctx.window_start),
        mode="sample" if args.sample else "live", dry_run=args.dry_run)

    init_gemini(ctx)
    if args.sample:
        raw = sample_articles(ctx)
        sample_side_data(ctx, raw)
        prev_feed = None
    else:
        prev_feed = load_previous_feed(feed_path)
        if prev_feed and prev_feed.get("is_sample"):
            log(logging.INFO, "previous_feed_ignored", reason="previous feed is sample data")
            prev_feed = None
        raw = []
        raw += fetch_sec(ctx)
        raw += fetch_rss(ctx, "google_news")
        raw += fetch_rss(ctx, "yahoo_finance")
        raw += fetch_finnhub(ctx)

    enabled = [ctx.health[s] for s in FETCH_SOURCES if ctx.health[s].enabled]
    all_failed = not enabled or all(h.status == "failed" for h in enabled)
    log(logging.INFO, "fetch_summary", raw_items=len(raw), **{s: ctx.health[s].status for s in ALL_SOURCES})
    if not raw or all_failed:
        log(logging.ERROR, "no_usable_results", raw_items=len(raw), all_sources_failed=all_failed,
            action="existing feed.json left untouched")
        write_github_output(skipped=False, changed=False)
        return EXIT_NO_RESULTS

    kept, drops = screen(ctx, raw)
    prev_clusters = clusters_from_previous(ctx, prev_feed)
    clusters = build_clusters(ctx, kept, prev_clusters)
    if not args.sample:
        backfill_filing_text(ctx, clusters)
    items = finalize(ctx, clusters, drops)
    for d in drops:
        log(logging.INFO, "dropped", reason=d.reason, ticker=d.ticker, source=d.origin, title=d.title, detail=d.detail)
    feed = build_feed(ctx, items)
    check_invariants(feed, rules)
    log(logging.INFO, "feed_built", items=len(items), new=sum(1 for i in items if i["is_new"]), dropped=len(drops),
        clusters_merged=sum(1 for i in items if i["cluster_size"] > 1), gemini_calls=ctx.gemini_calls)

    if args.dry_run:
        print_drop_report(drops)
        print(json.dumps(feed, indent=2, ensure_ascii=False))
        write_github_output(skipped=False, changed=False)
        return EXIT_OK

    ignore = list(cfg["output"].get("diff_ignore_fields", ["generated_at"]))
    existing = load_previous_feed(feed_path)
    if not args.force and comparable(existing, ignore) == comparable(feed, ignore):
        prev_generated = parse_iso(existing.get("generated_at", "")) if existing else None
        heartbeat = float(cfg["output"].get("heartbeat_hours", 20))
        if prev_generated and now - prev_generated < timedelta(hours=heartbeat):
            log(logging.INFO, "unchanged", action="skip write", path=feed_path)
            write_github_output(skipped=False, changed=False)
            return EXIT_OK
        log(logging.INFO, "unchanged_heartbeat", action="write to refresh generated_at", hours=heartbeat)
    write_json_atomic(feed_path, feed)
    log(logging.INFO, "written", path=feed_path, items=len(items))
    write_github_output(skipped=False, changed=True)
    return EXIT_OK


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    handler = logging.StreamHandler(sys.stderr)
    handler.setFormatter(_Formatter())
    LOG.addHandler(handler)
    LOG.setLevel(logging.DEBUG if args.verbose else logging.INFO)
    try:
        return run(args)
    except ConfigError as exc:
        log(logging.ERROR, "config_error", error=str(exc))
        return EXIT_CONFIG
    except AssertionError as exc:
        log(logging.ERROR, "invariant_failed", item=str(exc), action="existing feed.json left untouched")
        return EXIT_NO_RESULTS


if __name__ == "__main__":
    sys.exit(main())
