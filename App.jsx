/*
 * App.jsx — Material News Monitor
 *
 * Single-file React app (hooks only, Tailwind core utilities, lucide-react icons).
 * Works in two places without changes:
 *   1. Claude Artifacts preview: ./data/feed.json is unreachable, so the embedded SAMPLE_FEED is shown.
 *   2. GitHub Pages: index.html loads this file, and it fetches ./data/feed.json written by the daily job.
 *
 * Data contract: docs/FEED_SCHEMA.md (schema_version 1). Timestamps arrive in UTC and are rendered in ET
 * (America/New_York) with Intl.DateTimeFormat. Every fetch and every localStorage call is wrapped in try/catch.
 */
import React, { useState, useEffect, useMemo, useRef, useCallback } from "react";
import {
  RefreshCw, Search, Sun, Moon, List, LayoutGrid, X, Plus, Trash2, Download, AlertTriangle, CheckCircle2,
  Circle, Eye, ExternalLink, TrendingUp, TrendingDown, Minus, Activity, Clock, ChevronRight, Pencil, Check,
  Info, Calendar, FileText, Link2, RotateCcw, Copy, XCircle, Loader2, Presentation,
  BarChart3, Inbox, ChevronDown, SlidersHorizontal, Keyboard, HelpCircle, ArrowUp, Pause, ArrowUpRight, Sparkles,
} from "lucide-react";

/* ------------------------------------------------------------------------------------------------
 * Constants
 * ---------------------------------------------------------------------------------------------- */

const APP_TITLE = "Material News Monitor";
const SCHEMA_VERSION = 1;
const MAX_TICKERS = 25;
const STALE_AFTER_HOURS = 26;
const ET_ZONE = "America/New_York";
const FEED_URL = "./data/feed.json";
const WATCHLIST_URL = "./data/watchlist.json";
const FETCH_TIMEOUT_MS = 8000;
/* While the tab is visible, look for a newer feed this often. The data job runs every 15 minutes. */
const AUTO_REFRESH_MS = 5 * 60 * 1000;
const QUARTR_FALLBACK_TEMPLATE = "https://quartr.com/search?q={ticker}";
const TICKER_RE = /^[A-Z][A-Z0-9]{0,5}(?:[.-][A-Z]{1,2})?$/;

const EVENT_TYPES = [
  "Earnings", "Guidance", "SEC Filing", "Investor Event", "M&A / Contract",
  "Executive Change", "Executive Statement", "Capital Return", "Insider Trade", "Other",
];
const SENTIMENTS = ["Positive", "Neutral", "Negative"];
const TIERS = ["Critical", "High", "Medium", "Low"];
const TIER_RANGES = { Critical: "85–100", High: "65–84", Medium: "45–64", Low: "25–44" };

const STORAGE_KEYS = {
  prefs: "mnm.prefs.v1",
  watchlist: "mnm.watchlist.v1",
  read: "mnm.read.v1",
  lastVisit: "mnm.lastVisit.v1",
  links: "mnm.links.v1",
};

const DEFAULT_PREFS = {
  theme: "light",
  view: "digest",
  scope: "window",
  groupByTicker: false,
  eventType: "All",
  sentiment: "All",
  tier: "All",
  unreadOnly: false,
  dashSort: "activity",
  autoRefresh: true,
};

const SOURCE_LABELS = {
  sec_edgar: "SEC EDGAR",
  google_news: "Google News RSS",
  yahoo_finance: "Yahoo Finance RSS",
  finnhub: "Finnhub",
  gemini: "Gemini summaries",
};

const KIND_LABELS = { sec_filing: "SEC filing", press_release: "Press release", news: "News" };

const MANUAL_LINK_FIELDS = [
  { key: "deck", label: "Earnings deck", icon: Presentation },
  { key: "transcript", label: "Transcript", icon: FileText },
  { key: "charts", label: "Charts", icon: BarChart3 },
];

/* Default watchlist: mirrors data/watchlist.json in the repo. Used when nothing is stored locally
 * and ./data/watchlist.json cannot be fetched (e.g. Artifact preview). */
const DEFAULT_WATCHLIST = {
  version: "2026-12-17.1",
  quartr_url_template: "https://quartr.com/search?q={ticker}",
  max_tickers: 25,
  tickers: [
    { ticker: "ANET", name: "Arista Networks, Inc." },
    { ticker: "CRWD", name: "CrowdStrike Holdings, Inc." },
    { ticker: "ZS", name: "Zscaler, Inc." },
    { ticker: "PANW", name: "Palo Alto Networks, Inc." },
    { ticker: "NET", name: "Cloudflare, Inc." },
    { ticker: "NVDA", name: "NVIDIA Corporation", cik: "0001045810" },
    { ticker: "AVGO", name: "Broadcom Inc." },
    { ticker: "VRT", name: "Vertiv Holdings Co" },
    { ticker: "CRWV", name: "CoreWeave, Inc." },
    { ticker: "IREN", name: "IREN Limited" },
    { ticker: "NBIS", name: "Nebius Group N.V." },
    { ticker: "MSFT", name: "Microsoft Corporation", cik: "0000789019" },
    { ticker: "PLTR", name: "Palantir Technologies Inc." },
    { ticker: "SHOP", name: "Shopify Inc." },
    { ticker: "PATH", name: "UiPath, Inc." },
    { ticker: "IONQ", name: "IonQ, Inc." },
    { ticker: "QBTS", name: "D-Wave Quantum Inc." },
    { ticker: "RGTI", name: "Rigetti Computing, Inc." },
    { ticker: "IBM", name: "International Business Machines Corporation", cik: "0000051143" },
  ],
};

/* Embedded sample feed: identical to data/feed.json at first commit (is_sample: true).
 * Headlines, figures and example.com links are illustrative, not real news. */
const SAMPLE_FEED = {
  "schema_version": 1,
  "is_sample": true,
  "generated_at": "2026-12-17T11:02:41Z",
  "watchlist_version": "2026-12-17.1",
  "window": {
    "start": "2026-12-16T21:00:00Z",
    "end": "2026-12-17T11:00:00Z"
  },
  "source_health": [
    {
      "source": "sec_edgar",
      "status": "ok",
      "items_fetched": 14,
      "errors": []
    },
    {
      "source": "google_news",
      "status": "partial",
      "items_fetched": 52,
      "errors": [
        "timeout: CRWV"
      ]
    },
    {
      "source": "yahoo_finance",
      "status": "ok",
      "items_fetched": 31,
      "errors": []
    },
    {
      "source": "finnhub",
      "status": "ok",
      "items_fetched": 18,
      "errors": []
    },
    {
      "source": "gemini",
      "status": "ok",
      "items_fetched": 9,
      "errors": []
    }
  ],
  "items": [
    {
      "id": "10be30677efb",
      "ticker": "VRT",
      "event_type": "M&A / Contract",
      "sentiment": "Positive",
      "watch": false,
      "materiality": 95,
      "tier": "Critical",
      "headline": "Vertiv to Acquire Liquid-Cooling Technology Provider to Expand Data Center Thermal Portfolio",
      "what_happened": "Vertiv announced a definitive agreement to acquire a privately held liquid-cooling technology provider. The deal is expected to close in the first quarter of 2027, subject to customary conditions; terms were not disclosed.",
      "key_numbers": [],
      "why_it_matters": "Expands Vertiv's liquid-cooling capacity for high-density AI racks; watch for integration costs and any update to 2027 guidance.",
      "summary_method": "gemini",
      "published_at": "2026-12-16T21:30:00Z",
      "first_seen_at": "2026-12-16T22:01:07Z",
      "is_new": true,
      "cluster_size": 2,
      "score_breakdown": [
        "base ma_definitive 85",
        "+10 primary source (SEC filing or company release)"
      ],
      "sources": [
        {
          "title": "Vertiv to Acquire Liquid-Cooling Technology Provider to Expand Data Center Thermal Portfolio",
          "url": "https://example.com/sample/vrt-acquisition-businesswire",
          "publisher": "Business Wire",
          "role": "primary",
          "kind": "press_release",
          "published_at": "2026-12-16T21:30:00Z",
          "form": null,
          "accession": null
        },
        {
          "title": "Vertiv agrees to buy liquid-cooling firm as AI data center demand climbs - Reuters",
          "url": "https://example.com/sample/vrt-acquisition-reuters",
          "publisher": "Reuters",
          "role": "secondary",
          "kind": "news",
          "published_at": "2026-12-16T21:52:00Z",
          "form": null,
          "accession": null
        }
      ]
    },
    {
      "id": "cdd8cb3c8b0d",
      "ticker": "IREN",
      "event_type": "M&A / Contract",
      "sentiment": "Positive",
      "watch": false,
      "materiality": 90,
      "tier": "Critical",
      "headline": "IREN Signs Multi-Year AI Cloud Services Contract Valued at Approximately $1.2 Billion",
      "what_happened": "IREN announced a multi-year AI cloud services contract with a hyperscale customer, valued at approximately $1.2 billion over five years. Deployment is scheduled to begin in the second quarter of 2027.",
      "key_numbers": [
        "Contract value approximately $1.2 billion",
        "Term: five years"
      ],
      "why_it_matters": "Contracted revenue of this size is material relative to IREN's market capitalization and de-risks its GPU capacity build-out.",
      "summary_method": "gemini",
      "published_at": "2026-12-16T21:30:00Z",
      "first_seen_at": "2026-12-16T22:01:07Z",
      "is_new": true,
      "cluster_size": 2,
      "score_breakdown": [
        "base major_contract 70",
        "+10 primary source (SEC filing or company release)",
        "+5 contains a quantified figure",
        "+5 disclosed value is large relative to the company"
      ],
      "sources": [
        {
          "title": "IREN Signs Multi-Year AI Cloud Services Contract Valued at Approximately $1.2 Billion",
          "url": "https://example.com/sample/iren-contract-globenewswire",
          "publisher": "GlobeNewswire",
          "role": "primary",
          "kind": "press_release",
          "published_at": "2026-12-16T21:30:00Z",
          "form": null,
          "accession": null
        },
        {
          "title": "IREN Signs Multi-Year AI Cloud Services Contract Valued at Approximately $1.2 Billion",
          "url": "https://example.com/sample/iren-contract-yahoo",
          "publisher": "Yahoo Finance",
          "role": "secondary",
          "kind": "news",
          "published_at": "2026-12-16T21:41:00Z",
          "form": null,
          "accession": null
        }
      ]
    },
    {
      "id": "9157e3fbfa6d",
      "ticker": "ANET",
      "event_type": "Executive Change",
      "sentiment": "Neutral",
      "watch": true,
      "materiality": 90,
      "tier": "Critical",
      "headline": "Arista Networks Announces CFO Transition",
      "what_happened": "Arista Networks said its Chief Financial Officer will step down and that a successor has been appointed effective January 2027. The outgoing CFO will remain in an advisory role through a transition period.",
      "key_numbers": [],
      "why_it_matters": "A CFO change ahead of the fiscal Q4 report can affect guidance philosophy; monitor the first earnings call under the new CFO.",
      "summary_method": "gemini",
      "published_at": "2026-12-16T21:05:00Z",
      "first_seen_at": "2026-12-16T22:01:07Z",
      "is_new": true,
      "cluster_size": 2,
      "score_breakdown": [
        "base exec_change_c_suite 80",
        "+10 primary source (SEC filing or company release)"
      ],
      "sources": [
        {
          "title": "8-K: Item 5.02 Departure/Appointment of Certain Officers",
          "url": "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=ANET&type=8-K&dateb=&owner=include&count=40",
          "publisher": "SEC EDGAR",
          "role": "primary",
          "kind": "sec_filing",
          "published_at": "2026-12-16T21:10:12Z",
          "form": "8-K",
          "accession": "0001596532-26-000123"
        },
        {
          "title": "Arista Networks Announces CFO Transition",
          "url": "https://example.com/sample/anet-cfo-businesswire",
          "publisher": "Business Wire",
          "role": "secondary",
          "kind": "press_release",
          "published_at": "2026-12-16T21:05:00Z",
          "form": null,
          "accession": null
        }
      ]
    },
    {
      "id": "fa60a8db6140",
      "ticker": "AVGO",
      "event_type": "Earnings",
      "sentiment": "Positive",
      "watch": false,
      "materiality": 90,
      "tier": "Critical",
      "headline": "Broadcom Inc. Announces Fourth Quarter and Fiscal Year 2026 Financial Results",
      "what_happened": "Broadcom reported fourth-quarter fiscal 2026 results and issued first-quarter fiscal 2027 revenue guidance. The company also declared a quarterly dividend.",
      "key_numbers": [
        "Fourth-quarter revenue $18.2 billion (illustrative)",
        "Q1 FY2027 revenue guidance approximately $19.5 billion (illustrative)"
      ],
      "why_it_matters": "Earnings print; compare against consensus and prior guidance, with focus on AI semiconductor revenue.",
      "summary_method": "gemini",
      "published_at": "2026-12-10T21:05:00Z",
      "first_seen_at": "2026-12-11T11:01:44Z",
      "is_new": false,
      "cluster_size": 5,
      "score_breakdown": [
        "base earnings 90",
        "+10 primary source (SEC filing or company release)",
        "+5 corroborated by 3+ distinct publishers",
        "+5 contains a quantified figure",
        "-20 older than 72 hours"
      ],
      "sources": [
        {
          "title": "8-K: Item 2.02 Results of Operations and Financial Condition",
          "url": "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=AVGO&type=8-K&dateb=&owner=include&count=40",
          "publisher": "SEC EDGAR",
          "role": "primary",
          "kind": "sec_filing",
          "published_at": "2026-12-10T21:10:05Z",
          "form": "8-K",
          "accession": "0001730168-26-000150"
        },
        {
          "title": "Broadcom Inc. Announces Fourth Quarter and Fiscal Year 2026 Financial Results",
          "url": "https://example.com/sample/avgo-q4-ir",
          "publisher": "Broadcom Investor Relations",
          "role": "secondary",
          "kind": "press_release",
          "published_at": "2026-12-10T21:05:00Z",
          "form": null,
          "accession": null
        },
        {
          "title": "Broadcom forecasts first-quarter revenue above estimates on AI chip demand - Reuters",
          "url": "https://example.com/sample/avgo-q4-reuters",
          "publisher": "Reuters",
          "role": "secondary",
          "kind": "news",
          "published_at": "2026-12-10T21:30:00Z",
          "form": null,
          "accession": null
        },
        {
          "title": "Broadcom Gives Upbeat Forecast as AI Chip Sales Climb - Bloomberg",
          "url": "https://example.com/sample/avgo-q4-bloomberg",
          "publisher": "Bloomberg",
          "role": "secondary",
          "kind": "news",
          "published_at": "2026-12-10T21:35:00Z",
          "form": null,
          "accession": null
        },
        {
          "title": "Broadcom fourth-quarter results: here are the numbers - CNBC",
          "url": "https://example.com/sample/avgo-q4-cnbc",
          "publisher": "CNBC",
          "role": "secondary",
          "kind": "news",
          "published_at": "2026-12-10T21:40:00Z",
          "form": null,
          "accession": null
        }
      ]
    },
    {
      "id": "0f11717f1c1f",
      "ticker": "PLTR",
      "event_type": "M&A / Contract",
      "sentiment": "Positive",
      "watch": false,
      "materiality": 80,
      "tier": "High",
      "headline": "Palantir awarded $480 million U.S. Army software contract",
      "what_happened": "Palantir was awarded a U.S. Army contract worth up to $480 million for data integration and AI software, according to a Department of Defense contract announcement. Work is expected to run through 2031.",
      "key_numbers": [
        "Contract value up to $480 million"
      ],
      "why_it_matters": "Extends Palantir's U.S. government footprint; the award is a ceiling value, so realized revenue depends on task orders.",
      "summary_method": "gemini",
      "published_at": "2026-12-16T22:40:00Z",
      "first_seen_at": "2026-12-17T00:01:12Z",
      "is_new": true,
      "cluster_size": 3,
      "score_breakdown": [
        "base major_contract 70",
        "+5 corroborated by 3+ distinct publishers",
        "+5 contains a quantified figure"
      ],
      "sources": [
        {
          "title": "Palantir awarded $480 million U.S. Army software contract - Reuters",
          "url": "https://example.com/sample/pltr-army-reuters",
          "publisher": "Reuters",
          "role": "primary",
          "kind": "news",
          "published_at": "2026-12-16T22:40:00Z",
          "form": null,
          "accession": null
        },
        {
          "title": "Palantir Wins Army Data Contract Worth Up to $480 Million - Bloomberg",
          "url": "https://example.com/sample/pltr-army-bloomberg",
          "publisher": "Bloomberg",
          "role": "secondary",
          "kind": "news",
          "published_at": "2026-12-16T22:55:00Z",
          "form": null,
          "accession": null
        },
        {
          "title": "Army taps Palantir for $480M data integration award - Defense News",
          "url": "https://example.com/sample/pltr-army-defensenews",
          "publisher": "Defense News",
          "role": "secondary",
          "kind": "news",
          "published_at": "2026-12-16T23:30:00Z",
          "form": null,
          "accession": null
        }
      ]
    },
    {
      "id": "1089404c00d5",
      "ticker": "CRWD",
      "event_type": "M&A / Contract",
      "sentiment": "Positive",
      "watch": false,
      "materiality": 80,
      "tier": "High",
      "headline": "CrowdStrike Expands Strategic Partnership with Global Systems Integrator to Deliver Falcon Platform",
      "what_happened": "CrowdStrike announced an expanded strategic partnership with a global systems integrator to resell and deliver Falcon platform modules to enterprise customers. The agreement adds managed detection and response services built on Falcon.",
      "key_numbers": [],
      "why_it_matters": "Partner-led distribution can widen the enterprise funnel; watch for disclosure of partner-sourced ARR.",
      "summary_method": "gemini",
      "published_at": "2026-12-16T21:15:00Z",
      "first_seen_at": "2026-12-16T22:01:07Z",
      "is_new": true,
      "cluster_size": 2,
      "score_breakdown": [
        "base major_contract 70",
        "+10 primary source (SEC filing or company release)"
      ],
      "sources": [
        {
          "title": "CrowdStrike Expands Strategic Partnership with Global Systems Integrator to Deliver Falcon Platform",
          "url": "https://example.com/sample/crwd-partnership-businesswire",
          "publisher": "Business Wire",
          "role": "primary",
          "kind": "press_release",
          "published_at": "2026-12-16T21:15:00Z",
          "form": null,
          "accession": null
        },
        {
          "title": "CrowdStrike Expands Strategic Partnership with Global Systems Integrator to Deliver Falcon Platform",
          "url": "https://example.com/sample/crwd-partnership-yahoo",
          "publisher": "Yahoo Finance",
          "role": "secondary",
          "kind": "news",
          "published_at": "2026-12-16T21:20:00Z",
          "form": null,
          "accession": null
        }
      ]
    },
    {
      "id": "31f77638f9e8",
      "ticker": "ZS",
      "event_type": "Capital Return",
      "sentiment": "Positive",
      "watch": false,
      "materiality": 80,
      "tier": "High",
      "headline": "Zscaler Announces $1 Billion Share Repurchase Program",
      "what_happened": "Zscaler's board authorized a share repurchase program of up to $1 billion of common stock. Repurchases may be made from time to time through open-market transactions or other means.",
      "key_numbers": [
        "Repurchase authorization up to $1 billion"
      ],
      "why_it_matters": "Signals confidence in free cash flow; compare the size to annual stock-based compensation to judge the net share-count impact.",
      "summary_method": "gemini",
      "published_at": "2026-12-16T21:05:00Z",
      "first_seen_at": "2026-12-16T22:01:07Z",
      "is_new": true,
      "cluster_size": 1,
      "score_breakdown": [
        "base capital_return_program 65",
        "+10 primary source (SEC filing or company release)",
        "+5 contains a quantified figure"
      ],
      "sources": [
        {
          "title": "Zscaler Announces $1 Billion Share Repurchase Program",
          "url": "https://example.com/sample/zs-buyback-businesswire",
          "publisher": "Business Wire",
          "role": "primary",
          "kind": "press_release",
          "published_at": "2026-12-16T21:05:00Z",
          "form": null,
          "accession": null
        }
      ]
    },
    {
      "id": "cd2291cfab87",
      "ticker": "IONQ",
      "event_type": "SEC Filing",
      "sentiment": "Negative",
      "watch": true,
      "materiality": 75,
      "tier": "High",
      "headline": "IonQ Announces Pricing of $500 Million Public Offering of Common Stock",
      "what_happened": "IonQ priced an underwritten public offering of common stock for gross proceeds of $500 million. The company said it intends to use the net proceeds for general corporate purposes, including potential acquisitions.",
      "key_numbers": [
        "Gross proceeds $500 million"
      ],
      "why_it_matters": "Equity issuance dilutes existing holders; the stated use of proceeds suggests more M&A may follow.",
      "summary_method": "gemini",
      "published_at": "2026-12-17T03:05:00Z",
      "first_seen_at": "2026-12-17T04:01:03Z",
      "is_new": true,
      "cluster_size": 2,
      "score_breakdown": [
        "base offering 60",
        "+10 primary source (SEC filing or company release)",
        "+5 contains a quantified figure"
      ],
      "sources": [
        {
          "title": "IonQ Announces Pricing of $500 Million Public Offering of Common Stock",
          "url": "https://example.com/sample/ionq-offering-businesswire",
          "publisher": "Business Wire",
          "role": "primary",
          "kind": "press_release",
          "published_at": "2026-12-17T03:05:00Z",
          "form": null,
          "accession": null
        },
        {
          "title": "IonQ raises $500 million in stock sale - Reuters",
          "url": "https://example.com/sample/ionq-offering-reuters",
          "publisher": "Reuters",
          "role": "secondary",
          "kind": "news",
          "published_at": "2026-12-17T03:31:00Z",
          "form": null,
          "accession": null
        }
      ]
    },
    {
      "id": "6fd693820ad9",
      "ticker": "MSFT",
      "event_type": "Investor Event",
      "sentiment": "Neutral",
      "watch": false,
      "materiality": 60,
      "tier": "Medium",
      "headline": "Microsoft to Webcast Fireside Chat at January Investor Conference",
      "what_happened": "Microsoft will participate in a fireside chat at an investor conference in January. A live webcast will be available on the Microsoft Investor Relations website.",
      "key_numbers": [],
      "why_it_matters": "Management may update targets or strategy; watch for new long-term financial frameworks.",
      "summary_method": "extractive",
      "published_at": "2026-12-16T21:30:00Z",
      "first_seen_at": "2026-12-16T22:01:07Z",
      "is_new": true,
      "cluster_size": 1,
      "score_breakdown": [
        "base conference_presentation 50",
        "+10 primary source (SEC filing or company release)"
      ],
      "sources": [
        {
          "title": "Microsoft to Webcast Fireside Chat at January Investor Conference",
          "url": "https://example.com/sample/msft-ir-webcast",
          "publisher": "Microsoft Investor Relations",
          "role": "primary",
          "kind": "press_release",
          "published_at": "2026-12-16T21:30:00Z",
          "form": null,
          "accession": null
        }
      ]
    },
    {
      "id": "1d9d97ccf07b",
      "ticker": "NVDA",
      "event_type": "Executive Statement",
      "sentiment": "Neutral",
      "watch": false,
      "materiality": 50,
      "tier": "Medium",
      "headline": "Nvidia CEO says demand for AI infrastructure remains strong heading into 2027",
      "what_happened": "Nvidia's chief executive said in remarks at an industry event that customer demand for AI infrastructure remains strong heading into 2027. He did not provide new financial targets.",
      "key_numbers": [],
      "why_it_matters": "Management commentary may signal demand trends; verify against formal guidance at the next earnings report.",
      "summary_method": "gemini",
      "published_at": "2026-12-17T02:10:00Z",
      "first_seen_at": "2026-12-17T04:01:03Z",
      "is_new": true,
      "cluster_size": 3,
      "score_breakdown": [
        "base executive_statement 45",
        "+5 corroborated by 3+ distinct publishers"
      ],
      "sources": [
        {
          "title": "Nvidia CEO says demand for AI infrastructure remains strong heading into 2027 - Reuters",
          "url": "https://example.com/sample/nvda-ceo-reuters",
          "publisher": "Reuters",
          "role": "primary",
          "kind": "news",
          "published_at": "2026-12-17T02:10:00Z",
          "form": null,
          "accession": null
        },
        {
          "title": "Nvidia's CEO Says AI Infrastructure Demand Still Strong - Bloomberg",
          "url": "https://example.com/sample/nvda-ceo-bloomberg",
          "publisher": "Bloomberg",
          "role": "secondary",
          "kind": "news",
          "published_at": "2026-12-17T02:25:00Z",
          "form": null,
          "accession": null
        },
        {
          "title": "Nvidia CEO: AI demand remains strong into 2027 - CNBC",
          "url": "https://example.com/sample/nvda-ceo-cnbc",
          "publisher": "CNBC",
          "role": "secondary",
          "kind": "news",
          "published_at": "2026-12-17T02:40:00Z",
          "form": null,
          "accession": null
        }
      ]
    },
    {
      "id": "fd61cdf3a433",
      "ticker": "PANW",
      "event_type": "SEC Filing",
      "sentiment": "Neutral",
      "watch": false,
      "materiality": 50,
      "tier": "Medium",
      "headline": "Palo Alto Networks files quarterly report (10-Q)",
      "what_happened": "Palo Alto Networks filed its quarterly report on Form 10-Q for the fiscal first quarter. The filing contains the full financial statements and updated risk factors.",
      "key_numbers": [],
      "why_it_matters": "Primary-source filing; review the document for risk factors, financing terms, or compliance flags.",
      "summary_method": "extractive",
      "published_at": "2026-11-20T21:20:44Z",
      "first_seen_at": "2026-11-21T11:01:30Z",
      "is_new": false,
      "cluster_size": 1,
      "score_breakdown": [
        "base periodic_report 60",
        "+10 primary source (SEC filing or company release)",
        "-20 older than 72 hours"
      ],
      "sources": [
        {
          "title": "10-Q: Quarterly report",
          "url": "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=PANW&type=10-Q&dateb=&owner=include&count=40",
          "publisher": "SEC EDGAR",
          "role": "primary",
          "kind": "sec_filing",
          "published_at": "2026-11-20T21:20:44Z",
          "form": "10-Q",
          "accession": "0001327567-26-000088"
        }
      ]
    },
    {
      "id": "bffd6bad823a",
      "ticker": "QBTS",
      "event_type": "SEC Filing",
      "sentiment": "Neutral",
      "watch": false,
      "materiality": 45,
      "tier": "Medium",
      "headline": "D-Wave Quantum files definitive proxy statement (DEF 14A)",
      "what_happened": "D-Wave Quantum filed a definitive proxy statement with the SEC. The filing sets out proposals for an upcoming stockholder meeting.",
      "key_numbers": [],
      "why_it_matters": "Primary-source filing; review the document for risk factors, financing terms, or compliance flags.",
      "summary_method": "extractive",
      "published_at": "2026-12-16T21:45:30Z",
      "first_seen_at": "2026-12-16T22:01:07Z",
      "is_new": true,
      "cluster_size": 1,
      "score_breakdown": [
        "base proxy 35",
        "+10 primary source (SEC filing or company release)"
      ],
      "sources": [
        {
          "title": "DEF 14A: Definitive proxy statement",
          "url": "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=QBTS&type=DEF 14A&dateb=&owner=include&count=40",
          "publisher": "SEC EDGAR",
          "role": "primary",
          "kind": "sec_filing",
          "published_at": "2026-12-16T21:45:30Z",
          "form": "DEF 14A",
          "accession": "0001907982-26-000210"
        }
      ]
    },
    {
      "id": "9b7d9584ee7d",
      "ticker": "RGTI",
      "event_type": "Other",
      "sentiment": "Neutral",
      "watch": false,
      "materiality": 40,
      "tier": "Low",
      "headline": "Rigetti Computing Announces Availability of Its Latest Quantum System on a Public Cloud Platform",
      "what_happened": "Rigetti Computing announced that its latest quantum processing system is now available to customers through a public cloud platform. Researchers can access the system on demand.",
      "key_numbers": [],
      "why_it_matters": "Company-specific development; assess relevance to the investment thesis.",
      "summary_method": "extractive",
      "published_at": "2026-12-16T21:20:00Z",
      "first_seen_at": "2026-12-16T22:01:07Z",
      "is_new": true,
      "cluster_size": 1,
      "score_breakdown": [
        "base other 30",
        "+10 primary source (SEC filing or company release)"
      ],
      "sources": [
        {
          "title": "Rigetti Computing Announces Availability of Its Latest Quantum System on a Public Cloud Platform",
          "url": "https://example.com/sample/rgti-cloud-globenewswire",
          "publisher": "GlobeNewswire",
          "role": "primary",
          "kind": "press_release",
          "published_at": "2026-12-16T21:20:00Z",
          "form": null,
          "accession": null
        }
      ]
    },
    {
      "id": "04bfaeb79f39",
      "ticker": "NET",
      "event_type": "Executive Statement",
      "sentiment": "Neutral",
      "watch": false,
      "materiality": 35,
      "tier": "Low",
      "headline": "Cloudflare CEO says AI crawler traffic is reshaping how websites are monetized",
      "what_happened": "Cloudflare's CEO said in a television interview that AI crawler traffic is changing how publishers monetize content. He described the company's tools for controlling crawler access.",
      "key_numbers": [],
      "why_it_matters": "Management commentary may signal demand trends; verify against formal guidance.",
      "summary_method": "extractive",
      "published_at": "2026-12-15T14:00:00Z",
      "first_seen_at": "2026-12-15T15:01:20Z",
      "is_new": false,
      "cluster_size": 1,
      "score_breakdown": [
        "base executive_statement 45",
        "-10 older than 24 hours"
      ],
      "sources": [
        {
          "title": "Cloudflare CEO says AI crawler traffic is reshaping how websites are monetized - CNBC",
          "url": "https://example.com/sample/net-ceo-cnbc",
          "publisher": "CNBC",
          "role": "primary",
          "kind": "news",
          "published_at": "2026-12-15T14:00:00Z",
          "form": null,
          "accession": null
        }
      ]
    }
  ],
  "tickers": {
    "ANET": {
      "name": "Arista Networks, Inc.",
      "cik": "0001596532",
      "in_last_batch": true,
      "next_event": {
        "type": "Earnings",
        "date": "2027-02-16",
        "source": "finnhub",
        "confirmed": false
      },
      "quartr_url": "https://quartr.com/search?q=ANET",
      "quartr_verified": false
    },
    "CRWD": {
      "name": "CrowdStrike Holdings, Inc.",
      "cik": null,
      "in_last_batch": true,
      "next_event": {
        "type": "Earnings",
        "date": "2027-03-02",
        "source": "finnhub",
        "confirmed": false
      },
      "quartr_url": "https://quartr.com/search?q=CRWD",
      "quartr_verified": false
    },
    "ZS": {
      "name": "Zscaler, Inc.",
      "cik": null,
      "in_last_batch": true,
      "next_event": {
        "type": "Earnings",
        "date": "2027-02-24",
        "source": "finnhub",
        "confirmed": false
      },
      "quartr_url": "https://quartr.com/search?q=ZS",
      "quartr_verified": false
    },
    "PANW": {
      "name": "Palo Alto Networks, Inc.",
      "cik": "0001327567",
      "in_last_batch": true,
      "next_event": {
        "type": "Earnings",
        "date": "2027-02-17",
        "source": "finnhub",
        "confirmed": false
      },
      "quartr_url": "https://quartr.com/search?q=PANW",
      "quartr_verified": false
    },
    "NET": {
      "name": "Cloudflare, Inc.",
      "cik": null,
      "in_last_batch": true,
      "next_event": {
        "type": "Earnings",
        "date": "2027-02-10",
        "source": "finnhub",
        "confirmed": false
      },
      "quartr_url": "https://quartr.com/search?q=NET",
      "quartr_verified": false
    },
    "NVDA": {
      "name": "NVIDIA Corporation",
      "cik": "0001045810",
      "in_last_batch": true,
      "next_event": {
        "type": "Earnings",
        "date": "2027-02-24",
        "source": "finnhub",
        "confirmed": false
      },
      "quartr_url": "https://quartr.com/search?q=NVDA",
      "quartr_verified": false
    },
    "AVGO": {
      "name": "Broadcom Inc.",
      "cik": "0001730168",
      "in_last_batch": true,
      "next_event": {
        "type": "Earnings",
        "date": "2027-03-04",
        "source": "finnhub",
        "confirmed": false
      },
      "quartr_url": "https://quartr.com/search?q=AVGO",
      "quartr_verified": false
    },
    "VRT": {
      "name": "Vertiv Holdings Co",
      "cik": null,
      "in_last_batch": true,
      "next_event": {
        "type": "Earnings",
        "date": "2027-02-10",
        "source": "finnhub",
        "confirmed": false
      },
      "quartr_url": "https://quartr.com/search?q=VRT",
      "quartr_verified": false
    },
    "CRWV": {
      "name": "CoreWeave, Inc.",
      "cik": null,
      "in_last_batch": true,
      "next_event": {
        "type": "Earnings",
        "date": "2027-02-24",
        "source": "finnhub",
        "confirmed": false
      },
      "quartr_url": "https://quartr.com/search?q=CRWV",
      "quartr_verified": false
    },
    "IREN": {
      "name": "IREN Limited",
      "cik": null,
      "in_last_batch": true,
      "next_event": {
        "type": "Earnings",
        "date": "2027-02-12",
        "source": "finnhub",
        "confirmed": false
      },
      "quartr_url": "https://quartr.com/search?q=IREN",
      "quartr_verified": false
    },
    "NBIS": {
      "name": "Nebius Group N.V.",
      "cik": null,
      "in_last_batch": true,
      "next_event": null,
      "quartr_url": "https://quartr.com/search?q=NBIS",
      "quartr_verified": false
    },
    "MSFT": {
      "name": "Microsoft Corporation",
      "cik": "0000789019",
      "in_last_batch": true,
      "next_event": {
        "type": "Earnings",
        "date": "2027-01-27",
        "source": "finnhub",
        "confirmed": false
      },
      "quartr_url": "https://quartr.com/search?q=MSFT",
      "quartr_verified": false
    },
    "PLTR": {
      "name": "Palantir Technologies Inc.",
      "cik": null,
      "in_last_batch": true,
      "next_event": {
        "type": "Earnings",
        "date": "2027-02-01",
        "source": "finnhub",
        "confirmed": false
      },
      "quartr_url": "https://quartr.com/search?q=PLTR",
      "quartr_verified": false
    },
    "SHOP": {
      "name": "Shopify Inc.",
      "cik": null,
      "in_last_batch": true,
      "next_event": {
        "type": "Earnings",
        "date": "2027-02-10",
        "source": "finnhub",
        "confirmed": false
      },
      "quartr_url": "https://quartr.com/search?q=SHOP",
      "quartr_verified": false
    },
    "PATH": {
      "name": "UiPath, Inc.",
      "cik": null,
      "in_last_batch": true,
      "next_event": {
        "type": "Earnings",
        "date": "2027-03-10",
        "source": "finnhub",
        "confirmed": false
      },
      "quartr_url": "https://quartr.com/search?q=PATH",
      "quartr_verified": false
    },
    "IONQ": {
      "name": "IonQ, Inc.",
      "cik": null,
      "in_last_batch": true,
      "next_event": {
        "type": "Earnings",
        "date": "2027-02-25",
        "source": "finnhub",
        "confirmed": false
      },
      "quartr_url": "https://quartr.com/search?q=IONQ",
      "quartr_verified": false
    },
    "QBTS": {
      "name": "D-Wave Quantum Inc.",
      "cik": "0001907982",
      "in_last_batch": true,
      "next_event": {
        "type": "Earnings",
        "date": "2027-02-26",
        "source": "finnhub",
        "confirmed": false
      },
      "quartr_url": "https://quartr.com/search?q=QBTS",
      "quartr_verified": false
    },
    "RGTI": {
      "name": "Rigetti Computing, Inc.",
      "cik": null,
      "in_last_batch": true,
      "next_event": {
        "type": "Earnings",
        "date": "2027-03-05",
        "source": "finnhub",
        "confirmed": false
      },
      "quartr_url": "https://quartr.com/search?q=RGTI",
      "quartr_verified": false
    },
    "IBM": {
      "name": "International Business Machines Corporation",
      "cik": "0000051143",
      "in_last_batch": true,
      "next_event": {
        "type": "Earnings",
        "date": "2027-01-20",
        "source": "finnhub",
        "confirmed": false
      },
      "quartr_url": "https://quartr.com/search?q=IBM",
      "quartr_verified": false
    }
  }
};

/* ------------------------------------------------------------------------------------------------
 * Theme tokens (explicit class strings instead of `dark:` variants, so dark mode works the same
 * in Artifacts and on the Tailwind CDN without extra configuration). Colors chosen for WCAG AA.
 * ---------------------------------------------------------------------------------------------- */

const THEMES = {
  light: {
    page: "bg-slate-50 text-slate-900",
    surface: "bg-white",
    surfaceRead: "bg-white",
    surfaceAlt: "bg-slate-100",
    card: "bg-white border-slate-200 shadow-sm hover:shadow-md",
    border: "border-slate-200",
    borderStrong: "border-slate-300",
    newBorder: "border-blue-600",
    text: "text-slate-900",
    body: "text-slate-700",
    muted: "text-slate-600",
    input: "bg-white border-slate-300 text-slate-900 placeholder-slate-500",
    link: "text-blue-700 hover:text-blue-900",
    focus: "focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2 focus-visible:ring-offset-white",
    focusCard: "focus:outline-none focus:ring-2 focus:ring-blue-600",
    btn: "bg-white border-slate-300 text-slate-800 hover:bg-slate-100",
    btnPrimary: "bg-blue-700 border-blue-700 text-white hover:bg-blue-800",
    btnGhost: "bg-transparent border-transparent text-slate-700 hover:bg-slate-100",
    btnDanger: "bg-white border-red-300 text-red-800 hover:bg-red-50",
    segActive: "bg-slate-900 text-white shadow-sm",
    segIdle: "text-slate-700 hover:bg-slate-100",
    tabActive: "border-blue-700 text-blue-800",
    tabIdle: "border-transparent text-slate-600 hover:text-slate-900 hover:border-slate-300",
    chipOn: "bg-slate-900 text-white border-slate-900",
    chipOff: "bg-white text-slate-800 border-slate-300 hover:bg-slate-100",
    logo: "bg-blue-700 text-white",
    kbd: "bg-slate-100 border-slate-300 text-slate-700",
    skeleton: "bg-slate-200",
    chip: "bg-slate-100 text-slate-800 border-slate-200",
    tickerChip: "bg-slate-900 text-white border-slate-900 hover:bg-slate-700",
    primaryTag: "bg-slate-900 text-white border-slate-900",
    newTag: "bg-blue-600 text-white border-blue-600",
    visitTag: "bg-blue-50 text-blue-900 border-blue-300",
    readTag: "bg-slate-100 text-slate-600 border-slate-200",
    warnTag: "bg-amber-50 text-amber-900 border-amber-300",
    header: "bg-white border-slate-200",
    dashedSlot: "border-slate-300 text-slate-600 hover:bg-white hover:border-slate-400",
    errorText: "text-red-700",
    keyNumber: "bg-slate-100 text-slate-900",
  },
  dark: {
    page: "bg-slate-950 text-slate-100",
    surface: "bg-slate-900",
    surfaceRead: "bg-slate-900",
    surfaceAlt: "bg-slate-800",
    card: "bg-slate-900 border-slate-800 hover:border-slate-700",
    border: "border-slate-800",
    borderStrong: "border-slate-600",
    newBorder: "border-sky-400",
    text: "text-slate-100",
    body: "text-slate-300",
    muted: "text-slate-400",
    input: "bg-slate-900 border-slate-600 text-slate-100 placeholder-slate-400",
    link: "text-sky-300 hover:text-sky-200",
    focus: "focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900",
    focusCard: "focus:outline-none focus:ring-2 focus:ring-sky-400",
    btn: "bg-slate-800 border-slate-700 text-slate-100 hover:bg-slate-700",
    btnPrimary: "bg-sky-300 border-sky-300 text-slate-900 hover:bg-sky-200",
    btnGhost: "bg-transparent border-transparent text-slate-200 hover:bg-slate-800",
    btnDanger: "bg-slate-800 border-red-500 text-red-200 hover:bg-slate-700",
    segActive: "bg-slate-100 text-slate-900 shadow-sm",
    segIdle: "text-slate-200 hover:bg-slate-800",
    tabActive: "border-sky-300 text-sky-200",
    tabIdle: "border-transparent text-slate-400 hover:text-slate-100 hover:border-slate-600",
    chipOn: "bg-slate-100 text-slate-900 border-slate-100",
    chipOff: "bg-slate-900 text-slate-200 border-slate-700 hover:bg-slate-800",
    logo: "bg-sky-300 text-slate-900",
    kbd: "bg-slate-800 border-slate-600 text-slate-200",
    skeleton: "bg-slate-800",
    chip: "bg-slate-800 text-slate-200 border-slate-700",
    tickerChip: "bg-slate-100 text-slate-900 border-slate-100 hover:bg-white",
    primaryTag: "bg-slate-100 text-slate-900 border-slate-100",
    newTag: "bg-sky-300 text-slate-900 border-sky-300",
    visitTag: "bg-slate-800 text-sky-200 border-sky-400",
    readTag: "bg-slate-800 text-slate-400 border-slate-700",
    warnTag: "bg-slate-800 text-amber-200 border-amber-400",
    header: "bg-slate-900 border-slate-800",
    dashedSlot: "border-slate-700 text-slate-300 hover:bg-slate-900 hover:border-slate-500",
    errorText: "text-red-300",
    keyNumber: "bg-slate-800 text-slate-100",
  },
};

/* Left accent bar and dot per tier, so priority reads at a glance without reading the score. */
const TIER_BAR = {
  light: { Critical: "border-l-red-600", High: "border-l-orange-500", Medium: "border-l-blue-500", Low: "border-l-slate-300", none: "border-l-slate-200" },
  dark: { Critical: "border-l-red-500", High: "border-l-orange-400", Medium: "border-l-sky-400", Low: "border-l-slate-600", none: "border-l-slate-800" },
};
const TIER_DOT = {
  light: { Critical: "bg-red-600", High: "bg-orange-500", Medium: "bg-blue-500", Low: "bg-slate-400" },
  dark: { Critical: "bg-red-500", High: "bg-orange-400", Medium: "bg-sky-400", Low: "bg-slate-500" },
};
const TIER_HELP = {
  Critical: "Act now: confirmed, high-impact events",
  High: "Important: read today",
  Medium: "Worth a look",
  Low: "Background coverage",
};

const TIER_STYLES = {
  light: {
    Critical: "bg-red-50 text-red-900 border-red-400",
    High: "bg-orange-50 text-orange-900 border-orange-400",
    Medium: "bg-blue-50 text-blue-900 border-blue-400",
    Low: "bg-gray-100 text-gray-800 border-gray-400",
  },
  dark: {
    Critical: "bg-red-900 text-red-100 border-red-600",
    High: "bg-orange-900 text-orange-100 border-orange-600",
    Medium: "bg-blue-900 text-blue-100 border-blue-600",
    Low: "bg-slate-800 text-slate-100 border-slate-500",
  },
};

const TONES = {
  light: { good: "text-green-800", warn: "text-amber-800", bad: "text-red-700", muted: "text-gray-600", info: "text-blue-800" },
  dark: { good: "text-green-300", warn: "text-amber-300", bad: "text-red-300", muted: "text-slate-300", info: "text-sky-300" },
};

const BANNER_STYLES = {
  light: {
    info: "bg-blue-50 border-blue-300 text-blue-900",
    warn: "bg-amber-50 border-amber-400 text-amber-900",
    error: "bg-red-50 border-red-400 text-red-900",
  },
  dark: {
    info: "bg-slate-800 border-sky-500 text-sky-100",
    warn: "bg-slate-800 border-amber-500 text-amber-100",
    error: "bg-slate-800 border-red-500 text-red-100",
  },
};

const SENTIMENT_META = {
  Positive: { Icon: TrendingUp, tone: "good" },
  Neutral: { Icon: Minus, tone: "muted" },
  Negative: { Icon: TrendingDown, tone: "bad" },
};

const STATUS_META = {
  ok: { label: "OK", Icon: CheckCircle2, tone: "good" },
  partial: { label: "Partial", Icon: AlertTriangle, tone: "warn" },
  failed: { label: "Failed", Icon: XCircle, tone: "bad" },
  disabled: { label: "Disabled", Icon: Circle, tone: "muted" },
};

/* ------------------------------------------------------------------------------------------------
 * Storage (localStorage with in-memory fallback; every call wrapped in try/catch)
 * ---------------------------------------------------------------------------------------------- */

const memoryStore = {};

function storageGet(key, fallback) {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw !== null && raw !== undefined) return JSON.parse(raw);
  } catch (e) {
    /* storage blocked, unavailable, or holds invalid JSON: use the memory copy */
  }
  return Object.prototype.hasOwnProperty.call(memoryStore, key) ? memoryStore[key] : fallback;
}

function storageSet(key, value) {
  memoryStore[key] = value;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (e) {
    return false;
  }
}

function probeStorage() {
  try {
    const k = "__mnm_probe__";
    window.localStorage.setItem(k, "1");
    window.localStorage.removeItem(k);
    return true;
  } catch (e) {
    return false;
  }
}

function usePersistentState(key, fallback, sanitize) {
  const [value, setValue] = useState(() => {
    const stored = storageGet(key, null);
    const clean = sanitize ? sanitize(stored) : stored;
    return clean === null || clean === undefined ? fallback : clean;
  });
  useEffect(() => {
    storageSet(key, value);
  }, [key, value]);
  return [value, setValue];
}

/* ------------------------------------------------------------------------------------------------
 * Helpers
 * ---------------------------------------------------------------------------------------------- */

function cx(...parts) {
  return parts.filter(Boolean).join(" ");
}

function parseTime(iso) {
  if (typeof iso !== "string") return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}

const formatterCache = {};
function getFormatter(name, options) {
  if (!formatterCache[name]) {
    try {
      formatterCache[name] = new Intl.DateTimeFormat("en-US", options);
    } catch (e) {
      formatterCache[name] = null;
    }
  }
  return formatterCache[name];
}

const ET_STYLES = {
  full: { timeZone: ET_ZONE, month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" },
  short: { timeZone: ET_ZONE, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" },
  time: { timeZone: ET_ZONE, hour: "numeric", minute: "2-digit" },
};

/** Render a UTC ISO timestamp in ET, e.g. "Dec 17, 2026, 6:02 AM ET". */
function formatET(iso, style = "full") {
  const t = parseTime(iso);
  if (t === null) return "—";
  const f = getFormatter(`et-${style}`, ET_STYLES[style] || ET_STYLES.full);
  return f ? `${f.format(new Date(t))} ET` : new Date(t).toISOString();
}

/** Render a calendar date (YYYY-MM-DD, already an ET date) without timezone shifting. */
function formatCalendarDate(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd || "");
  if (!m) return "—";
  const f = getFormatter("cal", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric", year: "numeric" });
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12));
  return f ? f.format(d) : ymd;
}

/** Today's ET calendar date as YYYY-MM-DD. */
function etDateString(ms) {
  const f = getFormatter("etYmd", { timeZone: ET_ZONE, year: "numeric", month: "2-digit", day: "2-digit" });
  if (!f) return new Date(ms).toISOString().slice(0, 10);
  const parts = {};
  f.formatToParts(new Date(ms)).forEach((p) => {
    parts[p.type] = p.value;
  });
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** UTC ms for an ET wall-clock time (DST-aware via Intl, no libraries). */
function etWallToUtcMs(y, m, d, hour) {
  const guess = Date.UTC(y, m - 1, d, hour, 0, 0);
  const f = getFormatter("etParts", { timeZone: ET_ZONE, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  if (!f) return guess + 5 * 3600 * 1000;
  const p = {};
  f.formatToParts(new Date(guess)).forEach((x) => {
    p[x.type] = x.value;
  });
  const asEt = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour) % 24, Number(p.minute));
  return guess + (guess - asEt);
}

/**
 * The feed is stale when it is older than STALE_AFTER_HOURS *and* a scheduled weekday run should have
 * produced a newer file (latest weekday 7:00 AM ET that has passed). This avoids false alarms on
 * weekends, when no runs are scheduled.
 */
function isFeedStale(generatedMs, nowMs) {
  if (generatedMs === null || nowMs - generatedMs <= STALE_AFTER_HOURS * 3600 * 1000) return false;
  const today = etDateString(nowMs).split("-").map(Number);
  for (let back = 0; back < 8; back += 1) {
    const noonUtc = Date.UTC(today[0], today[1] - 1, today[2] - back, 12);
    const day = new Date(noonUtc);
    const weekday = day.getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    const expected = etWallToUtcMs(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), 7);
    if (expected > nowMs) continue;
    return generatedMs < expected - 2 * 3600 * 1000;
  }
  return true;
}

function relativeAge(iso, nowMs) {
  const t = parseTime(iso);
  if (t === null) return "";
  const mins = Math.max(0, Math.round((nowMs - t) / 60000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function safeUrl(url) {
  return typeof url === "string" && /^https?:\/\//i.test(url.trim()) ? url.trim() : null;
}

function describeError(e) {
  if (!e) return "unknown error";
  if (e.name === "AbortError") return "request timed out";
  return e.message || String(e);
}

/** Fetch JSON with cache busting, no-store, and a timeout. Never throws: returns { ok, data, error }. */
async function fetchJSON(url) {
  let timer = null;
  try {
    let controller = null;
    try {
      controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    } catch (e) {
      controller = null;
    }
    if (controller) timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    const sep = url.indexOf("?") >= 0 ? "&" : "?";
    const res = await fetch(`${url}${sep}t=${Date.now()}`, {
      cache: "no-store",
      signal: controller ? controller.signal : undefined,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    return { ok: true, data, error: null };
  } catch (e) {
    return { ok: false, data: null, error: describeError(e) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Validate and normalize a feed object (schema v1). Throws with a readable message when invalid. */
function normalizeFeed(raw) {
  if (!raw || typeof raw !== "object") throw new Error("feed.json is not a JSON object");
  if (raw.schema_version !== SCHEMA_VERSION) {
    throw new Error(`unsupported schema_version ${String(raw.schema_version)} (expected ${SCHEMA_VERSION})`);
  }
  if (!Array.isArray(raw.items)) throw new Error("feed.json is missing items[]");
  const items = raw.items
    .filter((i) => i && typeof i.id === "string" && typeof i.ticker === "string")
    .map((i) => {
      const sources = Array.isArray(i.sources) ? i.sources.filter((s) => s && typeof s === "object") : [];
      const ordered = sources
        .map((s, idx) => ({ s, idx }))
        .sort((a, b) => (a.s.role === "primary" ? 0 : 1) - (b.s.role === "primary" ? 0 : 1) || a.idx - b.idx)
        .map((x) => x.s);
      const keyNumbers = Array.isArray(i.key_numbers)
        ? i.key_numbers.filter((k) => typeof k === "string" && k.trim() && k.trim().toLowerCase() !== "not reported")
        : [];
      return {
        ...i,
        ticker: i.ticker.toUpperCase(),
        event_type: EVENT_TYPES.indexOf(i.event_type) >= 0 ? i.event_type : "Other",
        sentiment: SENTIMENTS.indexOf(i.sentiment) >= 0 ? i.sentiment : "Neutral",
        tier: TIERS.indexOf(i.tier) >= 0 ? i.tier : "Low",
        materiality: Number.isFinite(Number(i.materiality)) ? Number(i.materiality) : 0,
        watch: Boolean(i.watch),
        is_new: Boolean(i.is_new),
        key_numbers: keyNumbers,
        sources: ordered,
        cluster_size: Number(i.cluster_size) || ordered.length,
        headline: i.headline || (ordered[0] && ordered[0].title) || "(untitled)",
        what_happened: typeof i.what_happened === "string" ? i.what_happened.replace(GLUED_HEADING, "") : "",
      };
    });
  return {
    ...raw,
    items,
    tickers: raw.tickers && typeof raw.tickers === "object" ? raw.tickers : {},
    source_health: Array.isArray(raw.source_health) ? raw.source_health : [],
    window: raw.window && typeof raw.window === "object" ? raw.window : {},
  };
}

// Some feeds glue a section heading onto the first sentence ("Key TakeawaysSpaceX is ...").
const QUIET_SESSION_MAX = 8; // fewer stories than this since the close counts as a quiet session

const GLUED_HEADING = /^(?:Key Takeaways|Key Points|Highlights|Summary|Overview|At a Glance)\s*:?\s*(?=[A-Z0-9"\u201c])/;

function sortItems(items) {
  return [...items].sort(
    (a, b) => b.materiality - a.materiality || (parseTime(b.published_at) || 0) - (parseTime(a.published_at) || 0)
  );
}

/* ---------- Watchlist helpers ---------- */

function validateEntry(values, list, ignoreIndex) {
  const ticker = String(values.ticker || "").trim().toUpperCase();
  const name = String(values.name || "").trim().replace(/\s+/g, " ");
  const cikRaw = String(values.cik || "").trim();
  const errors = {};
  if (!ticker) errors.ticker = "Ticker is required.";
  else if (!TICKER_RE.test(ticker)) errors.ticker = "Use 1–6 letters or digits, starting with a letter (class suffix like BRK.B allowed).";
  else if (list.some((e, i) => i !== ignoreIndex && e.ticker === ticker)) errors.ticker = `${ticker} is already on the watchlist.`;
  if (!name) errors.name = "Company name is required (the daily job uses it in news searches).";
  else if (name.length > 120) errors.name = "Keep the name under 120 characters.";
  let cik = null;
  if (cikRaw) {
    if (!/^\d{1,10}$/.test(cikRaw)) errors.cik = "CIK must be 1–10 digits.";
    else cik = cikRaw.padStart(10, "0");
  }
  const entry = cik ? { ticker, name, cik } : { ticker, name };
  return { ok: Object.keys(errors).length === 0, errors, entry };
}

function sanitizeWatchlist(raw) {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.tickers)) return null;
  const tickers = [];
  raw.tickers.forEach((t) => {
    if (tickers.length >= MAX_TICKERS || !t || typeof t !== "object") return;
    const v = validateEntry(t, tickers, -1);
    if (v.ok) tickers.push(v.entry);
  });
  return {
    version: typeof raw.version === "string" ? raw.version : DEFAULT_WATCHLIST.version,
    quartr_url_template:
      typeof raw.quartr_url_template === "string" && raw.quartr_url_template.indexOf("{ticker}") >= 0
        ? raw.quartr_url_template
        : QUARTR_FALLBACK_TEMPLATE,
    tickers,
    local_edited: Boolean(raw.local_edited),
  };
}

function bumpVersion(current, nowMs) {
  const today = etDateString(nowMs);
  const m = /^(\d{4}-\d{2}-\d{2})\.(\d+)$/.exec(current || "");
  if (m && m[1] >= today) return `${m[1]}.${Number(m[2]) + 1}`;
  return `${today}.1`;
}

function buildWatchlistFile(wl, version) {
  return {
    version,
    quartr_url_template: wl.quartr_url_template || QUARTR_FALLBACK_TEMPLATE,
    max_tickers: MAX_TICKERS,
    tickers: wl.tickers.map((t) => (t.cik ? { ticker: t.ticker, name: t.name, cik: t.cik } : { ticker: t.ticker, name: t.name })),
  };
}

function quartrUrlFor(ticker, feedTicker, template) {
  const fromFeed = feedTicker && safeUrl(feedTicker.quartr_url);
  if (fromFeed) return fromFeed;
  const tpl = template && template.indexOf("{ticker}") >= 0 ? template : QUARTR_FALLBACK_TEMPLATE;
  return tpl.replace("{ticker}", encodeURIComponent(ticker));
}

function edgarUrlFor(ticker, cik) {
  const id = cik ? String(cik).replace(/^0+/, "") : ticker;
  return `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${encodeURIComponent(id)}&owner=include&count=40`;
}

function sanitizePrefs(raw) {
  if (!raw || typeof raw !== "object") return null;
  const p = { ...DEFAULT_PREFS };
  if (raw.theme === "light" || raw.theme === "dark") p.theme = raw.theme;
  if (raw.view === "digest" || raw.view === "dashboard") p.view = raw.view;
  if (raw.scope === "window" || raw.scope === "all") p.scope = raw.scope;
  p.groupByTicker = Boolean(raw.groupByTicker);
  p.unreadOnly = Boolean(raw.unreadOnly);
  if (raw.eventType === "All" || EVENT_TYPES.indexOf(raw.eventType) >= 0) p.eventType = raw.eventType;
  if (["All", "Watch"].concat(SENTIMENTS).indexOf(raw.sentiment) >= 0) p.sentiment = raw.sentiment;
  if (["All"].concat(TIERS).indexOf(raw.tier) >= 0) p.tier = raw.tier;
  if (raw.dashSort === "activity" || raw.dashSort === "watchlist") p.dashSort = raw.dashSort;
  if (typeof raw.autoRefresh === "boolean") p.autoRefresh = raw.autoRefresh;
  return p;
}

function sanitizeObject(raw) {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null;
}

function downloadJSON(filename, obj) {
  try {
    const blob = new Blob([`${JSON.stringify(obj, null, 2)}\n`], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => {
      try {
        URL.revokeObjectURL(url);
      } catch (e) {
        /* ignore */
      }
    }, 2000);
    return true;
  } catch (e) {
    return false;
  }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    return false;
  }
}

/* ---------- Focus management ---------- */

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function useFocusTrap(ref, active) {
  useEffect(() => {
    if (!active || !ref.current) return undefined;
    const node = ref.current;
    const previous = document.activeElement;
    const first = node.querySelector("[data-autofocus]") || node.querySelector(FOCUSABLE);
    if (first) first.focus();
    function onKey(e) {
      if (e.key !== "Tab") return;
      const els = Array.from(node.querySelectorAll(FOCUSABLE)).filter((el) => el.offsetParent !== null);
      if (!els.length) return;
      const f = els[0];
      const l = els[els.length - 1];
      if (e.shiftKey && document.activeElement === f) {
        e.preventDefault();
        l.focus();
      } else if (!e.shiftKey && document.activeElement === l) {
        e.preventDefault();
        f.focus();
      }
    }
    node.addEventListener("keydown", onKey);
    return () => {
      node.removeEventListener("keydown", onKey);
      if (previous && typeof previous.focus === "function") {
        try {
          previous.focus();
        } catch (e) {
          /* element may be gone */
        }
      }
    };
  }, [ref, active]);
}

/* ------------------------------------------------------------------------------------------------
 * Small presentational components
 * ---------------------------------------------------------------------------------------------- */

function Button({ t, variant, className, children, ...rest }) {
  const v =
    variant === "primary" ? t.btnPrimary : variant === "ghost" ? t.btnGhost : variant === "danger" ? t.btnDanger : t.btn;
  return (
    <button
      type="button"
      className={cx(
        "inline-flex items-center justify-center gap-1.5 rounded-lg border px-3 py-1.5 text-sm font-medium transition-colors disabled:opacity-60 disabled:cursor-not-allowed",
        v,
        t.focus,
        className
      )}
      {...rest}
    >
      {children}
    </button>
  );
}

function Tag({ className, children, title }) {
  return (
    <span title={title} className={cx("inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-xs font-semibold leading-none whitespace-nowrap", className)}>
      {children}
    </span>
  );
}

function SentimentLabel({ sentiment, theme }) {
  const meta = SENTIMENT_META[sentiment] || SENTIMENT_META.Neutral;
  const Icon = meta.Icon;
  return (
    <span className={cx("inline-flex items-center gap-1 text-xs font-semibold", TONES[theme][meta.tone])}>
      <Icon className="w-4 h-4" aria-hidden="true" />
      <span>{sentiment}</span>
    </span>
  );
}

function WatchFlag({ t }) {
  return (
    <Tag className={t.warnTag} title="Ambiguous or developing: re-check later">
      <Eye className="w-3.5 h-3.5" aria-hidden="true" />
      Watch
    </Tag>
  );
}

function ScoreBadge({ item, theme }) {
  const breakdown = Array.isArray(item.score_breakdown) ? item.score_breakdown.join("\n") : "";
  return (
    <span
      className={cx("inline-flex items-center gap-1.5 rounded border px-2 py-0.5 text-xs font-semibold tabular-nums", TIER_STYLES[theme][item.tier])}
      title={breakdown ? `Materiality ${item.materiality}\n${breakdown}` : `Materiality ${item.materiality}`}
    >
      <span className="text-sm font-bold">{item.materiality}</span>
      <span>{item.tier}</span>
      <span className="sr-only">materiality score out of 100</span>
    </span>
  );
}

function Banner({ theme, tone, icon, children, actions }) {
  const Icon = icon || Info;
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      className={cx("flex flex-col sm:flex-row sm:items-center gap-2 rounded-lg border px-3 py-2 text-sm", BANNER_STYLES[theme][tone])}
    >
      <div className="flex items-start gap-2 flex-1 min-w-0">
        <Icon className="w-4 h-4 mt-0.5 flex-shrink-0" aria-hidden="true" />
        <div className="min-w-0">{children}</div>
      </div>
      {actions ? <div className="flex flex-wrap gap-2 flex-shrink-0">{actions}</div> : null}
    </div>
  );
}

function Segmented({ t, label, options, value, onChange }) {
  return (
    <div role="radiogroup" aria-label={label} className={cx("inline-flex rounded-lg border p-0.5", t.borderStrong, t.surface)}>
      {options.map((o) => {
        const active = o.value === value;
        const Icon = o.icon;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={active}
            onClick={() => onChange(o.value)}
            className={cx("inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-sm font-medium whitespace-nowrap transition-colors", active ? t.segActive : t.segIdle, t.focus)}
          >
            {Icon ? <Icon className="w-4 h-4" aria-hidden="true" /> : null}
            <span>{o.label}</span>
          </button>
        );
      })}
    </div>
  );
}

function SelectFilter({ t, id, label, value, onChange, options }) {
  return (
    <label htmlFor={id} className="inline-flex items-center gap-1.5 text-sm">
      <span className={t.muted}>{label}</span>
      <select
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={cx("rounded-lg border px-2 py-1.5 text-sm", t.input, t.focus)}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

function Switch({ t, theme, checked, onChange, label, id }) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className={cx("inline-flex items-center gap-2 rounded-md px-1 py-1 text-sm", t.focus)}
    >
      <span
        aria-hidden="true"
        className={cx(
          "relative inline-flex h-5 w-9 flex-shrink-0 items-center rounded-full border transition-colors",
          checked ? (theme === "dark" ? "bg-sky-300 border-sky-300" : "bg-blue-700 border-blue-700") : cx(t.surfaceAlt, t.borderStrong)
        )}
      >
        <span
          className={cx(
            "inline-block h-3.5 w-3.5 rounded-full shadow transition-transform",
            checked ? "translate-x-4" : "translate-x-0.5",
            checked && theme === "dark" ? "bg-slate-900" : "bg-white"
          )}
        />
      </span>
      <span>{label}</span>
    </button>
  );
}

function SkeletonCard({ t }) {
  return (
    <div className={cx("rounded-xl border p-4 animate-pulse", t.surface, t.border)} aria-hidden="true">
      <div className="flex gap-2">
        <div className={cx("h-5 w-12 rounded", t.skeleton)} />
        <div className={cx("h-5 w-24 rounded", t.skeleton)} />
        <div className={cx("h-5 w-16 rounded ml-auto", t.skeleton)} />
      </div>
      <div className={cx("mt-3 h-5 w-3/4 rounded", t.skeleton)} />
      <div className={cx("mt-3 h-4 w-full rounded", t.skeleton)} />
      <div className={cx("mt-2 h-4 w-5/6 rounded", t.skeleton)} />
      <div className={cx("mt-2 h-4 w-2/3 rounded", t.skeleton)} />
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------
 * News card + sources strip
 * ---------------------------------------------------------------------------------------------- */

const SOURCES_SHOWN = 5;

function SourcesStrip({ sources, t }) {
  const [showAll, setShowAll] = useState(false);
  if (!sources.length) return null;
  const hidden = sources.length - SOURCES_SHOWN;
  const visible = showAll || hidden <= 1 ? sources : sources.slice(0, SOURCES_SHOWN);
  return (
    <div>
      <h4 className={cx("text-xs font-semibold uppercase tracking-wide", t.muted)}>Sources ({sources.length})</h4>
      <ul className="mt-1.5 space-y-2">
        {visible.map((s, i) => {
          const url = safeUrl(s.url);
          return (
            <li key={`${s.url || ""}-${i}`} className="text-sm leading-snug">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                {s.kind === "sec_filing" || s.kind === "press_release" ? (
                  <Tag className={t.primaryTag} title="Comes from the company itself (SEC filing or company press release)">Official</Tag>
                ) : null}
                <span className="font-semibold">{s.publisher || "Unknown publisher"}</span>
                <span className={cx("text-xs tabular-nums", t.muted)}>
                  {formatET(s.published_at, "short")}
                  {s.kind ? ` · ${KIND_LABELS[s.kind] || s.kind}` : ""}
                  {s.form ? ` · ${s.form}` : ""}
                </span>
              </div>
              {url ? (
                <a href={url} target="_blank" rel="noopener noreferrer" className={cx("underline underline-offset-2 break-words", t.link, t.focus)}>
                  {s.title || url}
                  <ExternalLink className="inline-block w-3 h-3 ml-1 align-baseline" aria-hidden="true" />
                  <span className="sr-only"> (opens in a new tab)</span>
                </a>
              ) : (
                <span className="break-words">{s.title}</span>
              )}
            </li>
          );
        })}
      </ul>
      {hidden > 1 ? (
        <button
          type="button"
          onClick={() => setShowAll((v) => !v)}
          aria-expanded={showAll}
          className={cx("mt-2 text-sm font-medium underline underline-offset-2", t.link, t.focus)}
        >
          {showAll ? "Show fewer sources" : `Show all ${sources.length} sources`}
        </button>
      ) : null}
    </div>
  );
}

/* SEC filing headlines arrive as "Broadcom files 8-K: Item 2.02 Results of Operations ...". Show them in plain English;
 * the original stays in the title attribute. */
const ITEM_8K_LABELS = {
  "1.01": "Material agreement",
  "1.02": "Agreement terminated",
  "1.03": "Bankruptcy",
  "2.01": "Acquisition or sale completed",
  "2.02": "Quarterly results",
  "2.03": "New debt obligation",
  "2.04": "Debt acceleration",
  "2.05": "Restructuring costs",
  "2.06": "Impairment",
  "3.01": "Listing notice",
  "3.02": "Unregistered share sale",
  "3.03": "Shareholder rights change",
  "4.01": "Auditor change",
  "4.02": "Prior financials unreliable",
  "5.01": "Change in control",
  "5.02": "Executive or director change",
  "5.03": "Charter or bylaw change",
  "5.07": "Shareholder vote results",
  "7.01": "Investor disclosure",
  "8.01": "Other events",
};
const FORM_LABELS = {
  "10-K": "Annual report",
  "10-Q": "Quarterly report",
  "425": "Merger communication",
  "S-4": "Merger registration",
  "DEFM14A": "Merger proxy",
  "SC 13D": "Activist stake disclosed",
  "SC 13G": "Large stake disclosed",
  "6-K": "Foreign issuer report",
  "20-F": "Annual report",
  "DEF 14A": "Proxy statement",
};
function displayHeadline(headline) {
  const m = /^(.*?) files ([A-Z0-9][A-Z0-9 \-\/]*?): (.*)$/.exec(headline || "");
  if (!m) return headline;
  const [, company, form, rest] = m;
  if (/^8-K/.test(form)) {
    const codes = (rest.match(/\d\.\d{2}/g) || []).filter((c) => c !== "9.01");
    let labels = codes.map((c) => ITEM_8K_LABELS[c]).filter(Boolean);
    const specific = labels.filter((l) => l !== "Other events" && l !== "Investor disclosure");
    if (specific.length) labels = specific;
    if (!labels.length) return headline;
    return `${company}: ${labels.slice(0, 2).join(", ")} (${form})`;
  }
  const label = FORM_LABELS[form.replace(/\/A$/, "")];
  return label ? `${company}: ${label} (${form})` : headline;
}
function looksLikeCoverPage(text) {
  return /\b\d{10}\b|\b(?:us-gaap|dei|srt):|[a-z]+-\d{8}\b|date of report|_{6,}/i.test(String(text || "").slice(0, 300));
}

function publisherSummary(sources) {
  const seen = [];
  sources.forEach((s) => {
    if (s.publisher && seen.indexOf(s.publisher) < 0) seen.push(s.publisher);
  });
  if (!seen.length) return "";
  return seen.length <= 2 ? seen.join(", ") : `${seen.slice(0, 2).join(", ")} +${seen.length - 2}`;
}

function NewsCard({ item, t, theme, companyName, isRead, isNew, expanded, onToggleExpand, onToggleRead, onOpenTicker, nowMs, navigable }) {
  const headingId = `h-${item.id}`;
  const detailsId = `d-${item.id}`;
  const pubs = publisherSummary(item.sources);
  const squash = (x) => String(x || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  const headline = displayHeadline(item.headline);
  const cleanWhat = looksLikeCoverPage(item.what_happened) ? "" : item.what_happened;
  const showSnippet = Boolean(cleanWhat) && squash(cleanWhat).indexOf(squash(item.headline)) !== 0;
  return (
    <article
      tabIndex={navigable ? 0 : undefined}
      data-nav-item={navigable ? "" : undefined}
      data-item-id={item.id}
      aria-labelledby={headingId}
      className={cx("rounded-xl border border-l-4 transition-shadow", t.card, TIER_BAR[theme][item.tier], t.focusCard)}
    >
      <div className="p-4 sm:px-5">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
              {onOpenTicker ? (
                <button
                  type="button"
                  onClick={() => onOpenTicker(item.ticker)}
                  className={cx("relative inline-flex items-center rounded-md border px-1.5 py-0.5 text-xs font-bold leading-none transition-colors before:absolute before:-inset-2 before:content-['']", t.tickerChip, t.focus)}
                  title={`Open ${item.ticker} details`}
                  aria-label={`${item.ticker}: open ticker details`}
                >
                  {item.ticker}
                </button>
              ) : (
                <Tag className={t.primaryTag}>{item.ticker}</Tag>
              )}
              {companyName ? <span className={cx("hidden sm:inline truncate", t.muted)} style={{ maxWidth: "14rem" }}>{companyName}</span> : null}
              {companyName ? <span className={cx("hidden sm:inline", t.muted)} aria-hidden="true">·</span> : null}
              <span className="font-medium">{item.event_type}</span>
              {item.sentiment !== "Neutral" ? <SentimentLabel sentiment={item.sentiment} theme={theme} /> : null}
              {item.watch ? <WatchFlag t={t} /> : null}
              {isNew ? <Tag className={t.newTag}>New</Tag> : null}
            </div>
            <h3 id={headingId} className={cx("mt-1.5 text-base font-semibold leading-snug", isRead ? t.muted : "")}>
              {onToggleExpand ? (
                <button
                  type="button"
                  onClick={() => onToggleExpand(item.id)}
                  aria-expanded={expanded}
                  aria-controls={detailsId}
                  className={cx("text-left rounded hover:underline underline-offset-2", t.focus)}
                  title={headline !== item.headline ? item.headline : undefined}
                >
                  {headline}
                </button>
              ) : (
                headline
              )}
            </h3>
          </div>
          <div className="flex flex-col items-end gap-1 flex-shrink-0">
            <ScoreBadge item={item} theme={theme} />
            <time dateTime={item.published_at} title={formatET(item.published_at)} className={cx("text-xs tabular-nums whitespace-nowrap", t.muted)}>
              {relativeAge(item.published_at, nowMs)}
            </time>
          </div>
        </div>

        {!expanded && showSnippet ? <p className={cx("mt-1.5 text-sm leading-relaxed line-clamp-2", t.body)}>{cleanWhat}</p> : null}

        {expanded ? (
          <div id={detailsId} className="mt-3 space-y-4 text-sm leading-relaxed">
            <div>
              <h4 className={cx("text-xs font-semibold uppercase tracking-wide", t.muted)}>What happened</h4>
              <p className={cx("mt-1", t.body)}>{cleanWhat || (headline !== item.headline ? item.headline : "") || "Not reported"}</p>
            </div>
            {item.key_numbers.length ? (
              <div>
                <h4 className={cx("text-xs font-semibold uppercase tracking-wide", t.muted)}>Key numbers</h4>
                <ul className="mt-1.5 flex flex-wrap gap-1.5">
                  {item.key_numbers.map((k, i) => (
                    <li key={i} className={cx("rounded-md px-2 py-1 text-sm font-medium tabular-nums", t.keyNumber)}>
                      {k}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {item.why_it_matters ? (
              <div>
                <h4 className={cx("text-xs font-semibold uppercase tracking-wide", t.muted)}>Why it matters</h4>
                <p className={cx("mt-1", t.body)}>{item.why_it_matters}</p>
              </div>
            ) : null}
            <div className={cx("pt-3 border-t", t.border)}>
              <SourcesStrip sources={item.sources} t={t} />
            </div>
            <p className={cx("text-xs", t.muted)}>
              {item.summary_method === "gemini" ? "AI summary (Gemini); figures checked against the source text." : "Summary quoted from the source text."}{" "}
              Score {item.materiality}/100. Hover the score for the breakdown.
            </p>
          </div>
        ) : null}

        <div className={cx("mt-3 flex flex-wrap items-center gap-x-2 gap-y-2 text-xs", t.muted)}>
          <span className="tabular-nums">{formatET(item.published_at, "short")}</span>
          {item.is_new && (parseTime(item.first_seen_at) || 0) - (parseTime(item.published_at) || 0) > 24 * 3600 * 1000 ? (
            <span title="Published earlier, but the news sources only surfaced it since the last close, so it counts as new.">
              (picked up {relativeAge(item.first_seen_at, nowMs)})
            </span>
          ) : null}
          <span aria-hidden="true">·</span>
          <span>
            {item.cluster_size} {item.cluster_size === 1 ? "source" : "sources"}
            {pubs ? `: ${pubs}` : ""}
          </span>
          <div className="ml-auto flex items-center gap-1">
            {onToggleExpand ? (
              <Button t={t} variant="ghost" className="px-2 py-2 sm:py-1 text-xs" onClick={() => onToggleExpand(item.id)} aria-expanded={expanded} aria-controls={detailsId}>
                {expanded ? "Hide details" : "Details"}
                <ChevronDown className={cx("w-4 h-4 transition-transform", expanded ? "rotate-180" : "")} aria-hidden="true" />
              </Button>
            ) : null}
            {onToggleRead ? (
              <Button t={t} variant="ghost" className="px-2 py-2 sm:py-1 text-xs" onClick={() => onToggleRead(item.id)} aria-pressed={isRead} title={isRead ? "Mark unread (m)" : "Mark as read (m)"}>
                {isRead ? <CheckCircle2 className="w-4 h-4" aria-hidden="true" /> : <Check className="w-4 h-4" aria-hidden="true" />}
                {isRead ? "Read" : "Mark read"}
              </Button>
            ) : null}
          </div>
        </div>
      </div>
    </article>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Ticker dashboard tile
 * ---------------------------------------------------------------------------------------------- */

function topStory(items) {
  let best = null;
  items.forEach((i) => {
    if (!best || i.materiality > best.materiality) best = i;
  });
  return best;
}

function TickerTile({ entry, feedTicker, items, newCount, inBatch, t, theme, onOpen, nowMs }) {
  const top = topStory(items);
  const latest = items[0];
  const next = feedTicker && feedTicker.next_event;
  return (
    <button
      type="button"
      data-nav-item=""
      onClick={(e) => onOpen(entry.ticker, e.currentTarget)}
      className={cx("group text-left rounded-xl border border-l-4 p-4 flex flex-col gap-3 h-full transition-shadow", t.card, TIER_BAR[theme][top ? top.tier : "none"], t.focusCard)}
      aria-label={`${entry.ticker}, ${entry.name}. ${items.length} ${items.length === 1 ? "story" : "stories"}${newCount ? `, ${newCount} new` : ""}. Open details`}
    >
      <div className="flex items-start gap-2 w-full">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="text-lg font-bold tracking-tight">{entry.ticker}</span>
            {newCount > 0 ? <Tag className={t.newTag}>{newCount} new</Tag> : null}
          </div>
          <div className={cx("text-xs truncate", t.muted)}>{entry.name}</div>
        </div>
        {top ? <ScoreBadge item={top} theme={theme} /> : null}
      </div>
      {!inBatch ? (
        <Tag className={t.warnTag}>
          <AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" />
          Not in last run yet
        </Tag>
      ) : null}
      <div className="flex-1 w-full">
        {top ? (
          <div>
            <p className={cx("text-xs font-semibold uppercase tracking-wide", t.muted)}>Top story · {top.event_type}</p>
            <p className="mt-1 text-sm font-medium leading-snug line-clamp-3" title={top.headline}>
              {displayHeadline(top.headline)}
            </p>
          </div>
        ) : (
          <p className={cx("text-sm", t.muted)}>No material news in the last 30 days.</p>
        )}
      </div>
      <div className={cx("flex flex-wrap items-center gap-x-3 gap-y-1 text-xs pt-2 border-t w-full tabular-nums", t.border, t.muted)}>
        {latest ? (
          <span>
            {items.length} {items.length === 1 ? "story" : "stories"} · latest {relativeAge(latest.published_at, nowMs)}
          </span>
        ) : (
          <span>Quiet</span>
        )}
        {next && next.date ? (
          <span className="inline-flex items-center gap-1">
            <Calendar className="w-3.5 h-3.5" aria-hidden="true" />
            {next.type || "Event"} {formatCalendarDate(next.date)}
            {next.confirmed ? "" : "?"}
          </span>
        ) : null}
        <span className="ml-auto inline-flex items-center gap-0.5 font-medium group-hover:underline">
          Open
          <ChevronRight className="w-4 h-4" aria-hidden="true" />
        </span>
      </div>
    </button>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Manual link field (Deck / Transcript / Charts)
 * ---------------------------------------------------------------------------------------------- */

function ManualLinkField({ field, value, onSave, t }) {
  const [editing, setEditing] = useState(!value);
  const [draft, setDraft] = useState(value || "");
  const [error, setError] = useState("");
  const Icon = field.icon;
  const inputId = `manual-${field.key}`;

  useEffect(() => {
    setDraft(value || "");
    setEditing(!value);
    setError("");
  }, [value]);

  function save() {
    const v = draft.trim();
    if (!v) {
      onSave("");
      return;
    }
    if (!safeUrl(v)) {
      setError("Enter a full URL starting with https://");
      return;
    }
    onSave(v);
    setEditing(false);
  }

  return (
    <div className={cx("rounded-md border p-2.5", t.border)}>
      <div className="flex items-center gap-1.5 text-sm font-semibold">
        <Icon className="w-4 h-4" aria-hidden="true" />
        {field.label}
        <span className={cx("text-xs font-normal", t.muted)}>(manual link)</span>
      </div>
      {!editing && value ? (
        <div className="mt-1.5 flex flex-wrap items-center gap-2">
          <a href={value} target="_blank" rel="noopener noreferrer" className={cx("text-sm underline underline-offset-2 break-all", t.link, t.focus)}>
            {value}
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
          <Button t={t} variant="ghost" className="px-2 py-0.5" onClick={() => setEditing(true)} aria-label={`Edit ${field.label} link`}>
            <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
            Edit
          </Button>
          <Button t={t} variant="ghost" className="px-2 py-0.5" onClick={() => onSave("")} aria-label={`Clear ${field.label} link`}>
            <X className="w-3.5 h-3.5" aria-hidden="true" />
            Clear
          </Button>
        </div>
      ) : (
        <form
          noValidate
          className="mt-1.5 flex flex-col sm:flex-row gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <label htmlFor={inputId} className="sr-only">
            {field.label} URL
          </label>
          <input
            id={inputId}
            type="url"
            inputMode="url"
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              setError("");
            }}
            placeholder="Paste a link (placeholder: not set)"
            aria-invalid={Boolean(error)}
            aria-describedby={error ? `${inputId}-err` : undefined}
            className={cx("flex-1 min-w-0 rounded-md border px-2 py-1.5 text-sm", t.input, t.focus)}
          />
          <Button t={t} type="submit">
            <Check className="w-4 h-4" aria-hidden="true" />
            Save
          </Button>
        </form>
      )}
      {error ? (
        <p id={`${inputId}-err`} className={cx("mt-1 text-xs", t.errorText)}>
          {error}
        </p>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Ticker drawer (right panel on desktop, bottom sheet on mobile)
 * ---------------------------------------------------------------------------------------------- */

function TickerDrawer({ ticker, entry, feedTicker, items, inBatch, template, links, onSaveLink, onClose, t, theme, readMap, onToggleRead, nowMs }) {
  const panelRef = useRef(null);
  useFocusTrap(panelRef, true);
  const [expanded, setExpanded] = useState(() => (items[0] ? { [items[0].id]: true } : {}));
  const [linksOpen, setLinksOpen] = useState(false);
  const quartr = quartrUrlFor(ticker, feedTicker, template);
  const cik = (feedTicker && feedTicker.cik) || (entry && entry.cik) || null;
  const next = feedTicker && feedTicker.next_event;
  const titleId = "drawer-title";
  const top = topStory(items);
  const savedLinks = MANUAL_LINK_FIELDS.filter((f) => links && safeUrl(links[f.key]));
  const toggle = (id) => setExpanded((m) => ({ ...m, [id]: !m[id] }));
  const linkBtn = cx("inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-sm font-medium transition-colors", t.btn, t.focus);

  return (
    <div className="fixed inset-0 z-40">
      <div className="absolute inset-0 bg-black" style={{ opacity: 0.45 }} onClick={onClose} aria-hidden="true" />
      <aside
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={cx(
          "absolute left-0 right-0 bottom-0 h-5/6 rounded-t-2xl md:rounded-none md:top-0 md:left-auto md:h-full md:w-full md:max-w-2xl flex flex-col shadow-2xl border",
          t.page,
          t.border
        )}
      >
        <div className={cx("border-b px-4 sm:px-6 pt-3 pb-4", t.header)}>
          <div className={cx("mx-auto mb-2 h-1.5 w-10 rounded-full md:hidden", t.skeleton)} aria-hidden="true" />
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1">
              <h2 id={titleId} className="text-2xl font-bold tracking-tight">
                {ticker}
              </h2>
              <p className={cx("text-sm", t.muted)}>{(entry && entry.name) || (feedTicker && feedTicker.name) || ""}</p>
            </div>
            {top ? <ScoreBadge item={top} theme={theme} /> : null}
            <Button t={t} variant="ghost" onClick={onClose} aria-label="Close details (Esc)" data-autofocus="" className="px-2">
              <X className="w-5 h-5" aria-hidden="true" />
            </Button>
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            <a href={edgarUrlFor(ticker, cik)} target="_blank" rel="noopener noreferrer" className={linkBtn}>
              <FileText className="w-4 h-4" aria-hidden="true" />
              SEC filings
              <ExternalLink className="w-3 h-3" aria-hidden="true" />
              <span className="sr-only"> (opens in a new tab)</span>
            </a>
            <a href={quartr} target="_blank" rel="noopener noreferrer" className={linkBtn} title="Generic Quartr search, not a verified company page">
              <Link2 className="w-4 h-4" aria-hidden="true" />
              Quartr search
              <Tag className={t.warnTag}>unverified</Tag>
              <span className="sr-only"> (opens in a new tab)</span>
            </a>
            {savedLinks.map((f) => {
              const Icon = f.icon;
              return (
                <a key={f.key} href={safeUrl(links[f.key])} target="_blank" rel="noopener noreferrer" className={linkBtn}>
                  <Icon className="w-4 h-4" aria-hidden="true" />
                  {f.label}
                  <ExternalLink className="w-3 h-3" aria-hidden="true" />
                  <span className="sr-only"> (opens in a new tab)</span>
                </a>
              );
            })}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-4 space-y-6">
          {!inBatch ? (
            <Banner theme={theme} tone="warn" icon={AlertTriangle}>
              {ticker} wasn't in the last run. Commit watchlist.json so the daily job includes it.
            </Banner>
          ) : null}

          <section aria-labelledby="drawer-history" className="space-y-3">
            <div className="flex items-baseline gap-2">
              <h3 id="drawer-history" className="text-base font-semibold">
                News, last 30 days
              </h3>
              <span className={cx("text-sm tabular-nums", t.muted)}>
                {items.length} {items.length === 1 ? "story" : "stories"}
              </span>
            </div>
            {items.length ? (
              items.map((item) => (
                <NewsCard
                  key={item.id}
                  item={item}
                  t={t}
                  theme={theme}
                  companyName=""
                  isRead={Boolean(readMap[item.id])}
                  isNew={false}
                  expanded={Boolean(expanded[item.id])}
                  onToggleExpand={toggle}
                  onToggleRead={onToggleRead}
                  nowMs={nowMs}
                  navigable={false}
                />
              ))
            ) : (
              <div className={cx("rounded-xl border px-4 py-8 text-center text-sm", t.surface, t.border, t.muted)}>
                <Inbox className="mx-auto mb-2 w-6 h-6" aria-hidden="true" />
                No material news for {ticker} in the last 30 days.
              </div>
            )}
          </section>

          <section aria-labelledby="drawer-links" className={cx("rounded-xl border", t.surface, t.border)}>
            <h3 id="drawer-links">
              <button
                type="button"
                onClick={() => setLinksOpen((o) => !o)}
                aria-expanded={linksOpen}
                aria-controls="drawer-links-body"
                className={cx("w-full flex items-center gap-2 px-4 py-3 text-left text-sm font-semibold rounded-xl", t.focus)}
              >
                <Link2 className="w-4 h-4" aria-hidden="true" />
                Your research links
                <span className={cx("font-normal", t.muted)}>
                  ({savedLinks.length} of {MANUAL_LINK_FIELDS.length} saved)
                </span>
                <ChevronDown className={cx("w-4 h-4 ml-auto transition-transform", linksOpen ? "rotate-180" : "")} aria-hidden="true" />
              </button>
            </h3>
            {linksOpen ? (
              <div id="drawer-links-body" className="px-4 pb-4 space-y-2">
                <p className={cx("text-xs", t.muted)}>
                  Paste links to the earnings deck, transcript or charts. They're saved in this browser and show as buttons at the top.
                </p>
                {MANUAL_LINK_FIELDS.map((f) => (
                  <ManualLinkField key={f.key} field={f} value={(links && links[f.key]) || ""} onSave={(v) => onSaveLink(ticker, f.key, v)} t={t} />
                ))}
              </div>
            ) : null}
          </section>

          <dl className={cx("grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1 text-xs tabular-nums", t.muted)}>
            <div className="flex items-center gap-1.5">
              <dt className="inline-flex items-center gap-1.5">
                <Calendar className="w-3.5 h-3.5" aria-hidden="true" />
                Next event:
              </dt>
              <dd>
                {next && next.date
                  ? `${next.type || "event"} ${formatCalendarDate(next.date)}${next.confirmed ? " (confirmed)" : " (unconfirmed)"}`
                  : "not available"}
              </dd>
            </div>
            <div className="flex items-center gap-1.5">
              <dt>SEC CIK:</dt>
              <dd>{cik || "not resolved"}</dd>
            </div>
          </dl>
        </div>
      </aside>
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Manage Watchlist modal
 * ---------------------------------------------------------------------------------------------- */

function FieldError({ id, message, t }) {
  if (!message) return null;
  return (
    <p id={id} className={cx("mt-1 text-xs", t.errorText)}>
      {message}
    </p>
  );
}

function WatchlistModal({ watchlist, feedVersion, onSave, onClose, onResetToDefault, t, theme, nowMs }) {
  const panelRef = useRef(null);
  const addTickerRef = useRef(null);
  useFocusTrap(panelRef, true);

  const [draft, setDraft] = useState(() => watchlist.tickers.map((x) => ({ ...x })));
  const [editIndex, setEditIndex] = useState(-1);
  const [editValues, setEditValues] = useState({ ticker: "", name: "", cik: "" });
  const [editErrors, setEditErrors] = useState({});
  const [addValues, setAddValues] = useState({ ticker: "", name: "", cik: "" });
  const [addErrors, setAddErrors] = useState({});
  const [exportText, setExportText] = useState("");
  const [copied, setCopied] = useState(false);

  const dirty = JSON.stringify(draft) !== JSON.stringify(watchlist.tickers);
  const openSlots = MAX_TICKERS - draft.length;

  function startEdit(i) {
    setEditIndex(i);
    setEditValues({ ticker: draft[i].ticker, name: draft[i].name, cik: draft[i].cik || "" });
    setEditErrors({});
  }

  function saveEdit() {
    const v = validateEntry(editValues, draft, editIndex);
    if (!v.ok) {
      setEditErrors(v.errors);
      return;
    }
    setDraft((d) => d.map((x, i) => (i === editIndex ? v.entry : x)));
    setEditIndex(-1);
    setEditErrors({});
  }

  function remove(i) {
    setDraft((d) => d.filter((_, idx) => idx !== i));
    if (editIndex === i) setEditIndex(-1);
  }

  function add(e) {
    if (e) e.preventDefault();
    if (draft.length >= MAX_TICKERS) {
      setAddErrors({ ticker: `The watchlist is full (${MAX_TICKERS} tickers). Remove one first.` });
      return;
    }
    const v = validateEntry(addValues, draft, -1);
    if (!v.ok) {
      setAddErrors(v.errors);
      return;
    }
    setDraft((d) => d.concat([v.entry]));
    setAddValues({ ticker: "", name: "", cik: "" });
    setAddErrors({});
    if (addTickerRef.current) addTickerRef.current.focus();
  }

  function handleSave() {
    onSave(draft, null);
    onClose();
  }

  function handleDownload() {
    const version = bumpVersion(watchlist.version, nowMs);
    const file = buildWatchlistFile({ ...watchlist, tickers: draft }, version);
    downloadJSON("watchlist.json", file);
    setExportText(`${JSON.stringify(file, null, 2)}\n`);
    setCopied(false);
    onSave(draft, version);
  }

  const inputCls = cx("w-full rounded-md border px-2 py-1.5 text-sm", t.input, t.focus);

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4">
      <div className="absolute inset-0 bg-black" style={{ opacity: 0.5 }} onClick={onClose} aria-hidden="true" />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="wl-title"
        className={cx("relative w-full sm:max-w-3xl h-5/6 sm:h-auto flex flex-col rounded-t-2xl sm:rounded-xl border shadow-2xl", t.surface, t.border, t.text)}
        style={{ maxHeight: "92vh" }}
      >
        <div className={cx("flex items-start gap-3 border-b px-4 py-3", t.border)}>
          <div className="flex-1">
            <h2 id="wl-title" className="text-lg font-bold">
              Manage Watchlist ({draft.length}/{MAX_TICKERS})
            </h2>
            <p className={cx("text-xs tabular-nums", t.muted)}>
              Local version {watchlist.version} · feed built from {feedVersion || "unknown"} · {openSlots} open {openSlots === 1 ? "slot" : "slots"}
            </p>
          </div>
          <Button t={t} variant="ghost" onClick={onClose} aria-label="Close watchlist manager (Esc)">
            <X className="w-5 h-5" aria-hidden="true" />
          </Button>
        </div>

        <div className="flex-1 overflow-y-auto px-4 py-3 space-y-4">
          <p className={cx("text-sm", t.muted)}>
            Changes are saved in this browser. The daily job reads <code className="font-mono">data/watchlist.json</code> in your repo, so after editing,
            click <strong>Download watchlist.json</strong> and commit the file to the repo's <code className="font-mono">data/</code> folder.
          </p>

          <ol className="space-y-1.5" aria-label="Watchlist tickers">
            {draft.map((entry, i) => (
              <li key={`${entry.ticker}-${i}`} className={cx("rounded-md border px-3 py-2", t.border)}>
                {editIndex === i ? (
                  <form
                    noValidate
                    className="grid gap-2 sm:grid-cols-12 items-start"
                    onSubmit={(e) => {
                      e.preventDefault();
                      saveEdit();
                    }}
                  >
                    <div className="sm:col-span-2">
                      <label className="sr-only" htmlFor={`edit-ticker-${i}`}>
                        Ticker
                      </label>
                      <input
                        id={`edit-ticker-${i}`}
                        value={editValues.ticker}
                        onChange={(e) => setEditValues((v) => ({ ...v, ticker: e.target.value.toUpperCase() }))}
                        className={cx(inputCls, "uppercase font-semibold")}
                        aria-invalid={Boolean(editErrors.ticker)}
                        aria-describedby={editErrors.ticker ? `edit-ticker-err-${i}` : undefined}
                        maxLength={10}
                        autoComplete="off"
                      />
                    </div>
                    <div className="sm:col-span-5">
                      <label className="sr-only" htmlFor={`edit-name-${i}`}>
                        Company name
                      </label>
                      <input
                        id={`edit-name-${i}`}
                        value={editValues.name}
                        onChange={(e) => setEditValues((v) => ({ ...v, name: e.target.value }))}
                        className={inputCls}
                        aria-invalid={Boolean(editErrors.name)}
                        aria-describedby={editErrors.name ? `edit-name-err-${i}` : undefined}
                        autoComplete="off"
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <label className="sr-only" htmlFor={`edit-cik-${i}`}>
                        CIK (optional)
                      </label>
                      <input
                        id={`edit-cik-${i}`}
                        value={editValues.cik}
                        onChange={(e) => setEditValues((v) => ({ ...v, cik: e.target.value }))}
                        className={cx(inputCls, "tabular-nums")}
                        placeholder="CIK (opt.)"
                        inputMode="numeric"
                        aria-invalid={Boolean(editErrors.cik)}
                        aria-describedby={editErrors.cik ? `edit-cik-err-${i}` : undefined}
                        autoComplete="off"
                      />
                    </div>
                    <div className="sm:col-span-3 flex gap-1.5">
                      <Button t={t} variant="primary" type="submit">
                        <Check className="w-4 h-4" aria-hidden="true" />
                        Apply
                      </Button>
                      <Button t={t} onClick={() => setEditIndex(-1)}>
                        Cancel
                      </Button>
                    </div>
                    <div className="sm:col-span-12">
                      <FieldError id={`edit-ticker-err-${i}`} message={editErrors.ticker} t={t} />
                      <FieldError id={`edit-name-err-${i}`} message={editErrors.name} t={t} />
                      <FieldError id={`edit-cik-err-${i}`} message={editErrors.cik} t={t} />
                    </div>
                  </form>
                ) : (
                  <div className="flex items-center gap-3">
                    <span className={cx("w-6 text-xs tabular-nums text-right", t.muted)}>{i + 1}</span>
                    <span className="w-16 font-bold">{entry.ticker}</span>
                    <span className="flex-1 min-w-0 truncate text-sm">{entry.name}</span>
                    <span className={cx("hidden sm:inline text-xs tabular-nums", t.muted)}>{entry.cik ? `CIK ${entry.cik}` : "CIK auto"}</span>
                    <Button t={t} variant="ghost" className="px-2 py-1" onClick={() => startEdit(i)} aria-label={`Edit ${entry.ticker}`}>
                      <Pencil className="w-4 h-4" aria-hidden="true" />
                    </Button>
                    <Button t={t} variant="ghost" className="px-2 py-1" onClick={() => remove(i)} aria-label={`Remove ${entry.ticker}`}>
                      <Trash2 className="w-4 h-4" aria-hidden="true" />
                    </Button>
                  </div>
                )}
              </li>
            ))}
            {openSlots ? (
              <li>
                <button
                  type="button"
                  onClick={() => addTickerRef.current && addTickerRef.current.focus()}
                  className={cx("w-full flex items-center gap-3 rounded-md border border-dashed px-3 py-2 text-sm text-left", t.dashedSlot, t.focus)}
                >
                  <Plus className="w-4 h-4" aria-hidden="true" />
                  <span>
                    {openSlots} open {openSlots === 1 ? "slot" : "slots"}: add a ticker below
                  </span>
                </button>
              </li>
            ) : null}
          </ol>

          <form noValidate onSubmit={add} className={cx("rounded-md border p-3", t.border, t.surfaceAlt)} aria-labelledby="wl-add-title">
            <h3 id="wl-add-title" className="text-sm font-semibold">
              Add ticker
            </h3>
            <div className="mt-2 grid gap-2 sm:grid-cols-12 items-start">
              <div className="sm:col-span-2">
                <label htmlFor="add-ticker" className={cx("block text-xs mb-0.5", t.muted)}>
                  Ticker
                </label>
                <input
                  id="add-ticker"
                  ref={addTickerRef}
                  value={addValues.ticker}
                  onChange={(e) => {
                    setAddValues((v) => ({ ...v, ticker: e.target.value.toUpperCase() }));
                    setAddErrors((er) => ({ ...er, ticker: undefined }));
                  }}
                  className={cx(inputCls, "uppercase font-semibold")}
                  placeholder="e.g. AMD"
                  maxLength={10}
                  aria-invalid={Boolean(addErrors.ticker)}
                  aria-describedby={addErrors.ticker ? "add-ticker-err" : undefined}
                  disabled={draft.length >= MAX_TICKERS}
                  autoComplete="off"
                />
              </div>
              <div className="sm:col-span-6">
                <label htmlFor="add-name" className={cx("block text-xs mb-0.5", t.muted)}>
                  Company name
                </label>
                <input
                  id="add-name"
                  value={addValues.name}
                  onChange={(e) => {
                    setAddValues((v) => ({ ...v, name: e.target.value }));
                    setAddErrors((er) => ({ ...er, name: undefined }));
                  }}
                  className={inputCls}
                  placeholder="e.g. Advanced Micro Devices, Inc."
                  aria-invalid={Boolean(addErrors.name)}
                  aria-describedby={addErrors.name ? "add-name-err" : undefined}
                  disabled={draft.length >= MAX_TICKERS}
                  autoComplete="off"
                />
              </div>
              <div className="sm:col-span-2">
                <label htmlFor="add-cik" className={cx("block text-xs mb-0.5", t.muted)}>
                  CIK (optional)
                </label>
                <input
                  id="add-cik"
                  value={addValues.cik}
                  onChange={(e) => {
                    setAddValues((v) => ({ ...v, cik: e.target.value }));
                    setAddErrors((er) => ({ ...er, cik: undefined }));
                  }}
                  className={cx(inputCls, "tabular-nums")}
                  inputMode="numeric"
                  placeholder="auto"
                  aria-invalid={Boolean(addErrors.cik)}
                  aria-describedby={addErrors.cik ? "add-cik-err" : undefined}
                  disabled={draft.length >= MAX_TICKERS}
                  autoComplete="off"
                />
              </div>
              <div className="sm:col-span-2 sm:pt-4">
                <Button t={t} variant="primary" type="submit" disabled={draft.length >= MAX_TICKERS} className="w-full">
                  <Plus className="w-4 h-4" aria-hidden="true" />
                  Add
                </Button>
              </div>
            </div>
            <FieldError id="add-ticker-err" message={addErrors.ticker} t={t} />
            <FieldError id="add-name-err" message={addErrors.name} t={t} />
            <FieldError id="add-cik-err" message={addErrors.cik} t={t} />
            {draft.length >= MAX_TICKERS ? (
              <p className={cx("mt-2 text-xs", t.muted)}>The watchlist is full ({MAX_TICKERS}/{MAX_TICKERS}). Remove a ticker to add another.</p>
            ) : null}
          </form>

          {exportText ? (
            <div className="space-y-2">
              <Banner theme={theme} tone="info" icon={Download}>
                Saved locally as a new version. If the download didn't start (some previews block downloads), copy this text into{" "}
                <code className="font-mono">data/watchlist.json</code> in your repo and commit it.
              </Banner>
              <label htmlFor="wl-export" className="sr-only">
                watchlist.json contents
              </label>
              <textarea
                id="wl-export"
                readOnly
                value={exportText}
                rows={8}
                className={cx("w-full rounded-md border p-2 font-mono text-xs", t.input, t.focus)}
              />
              <Button
                t={t}
                onClick={async () => {
                  const ok = await copyText(exportText);
                  setCopied(ok ? "Copied" : "Copy failed. Select the text and copy it manually.");
                }}
              >
                <Copy className="w-4 h-4" aria-hidden="true" />
                Copy JSON
              </Button>
              {copied ? (
                <span role="status" className={cx("ml-2 text-sm", t.muted)}>
                  {copied}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className={cx("flex flex-wrap items-center gap-2 border-t px-4 py-3", t.border)}>
          <Button t={t} onClick={handleDownload}>
            <Download className="w-4 h-4" aria-hidden="true" />
            Download watchlist.json
          </Button>
          <Button
            t={t}
            variant="danger"
            onClick={() => {
              setDraft(DEFAULT_WATCHLIST.tickers.map((x) => ({ ...x })));
              setEditIndex(-1);
              onResetToDefault();
            }}
          >
            <RotateCcw className="w-4 h-4" aria-hidden="true" />
            Reset to default
          </Button>
          <div className="flex-1" />
          <Button t={t} onClick={onClose}>
            {dirty ? "Discard changes" : "Close"}
          </Button>
          <Button t={t} variant="primary" onClick={handleSave} disabled={!dirty}>
            <Check className="w-4 h-4" aria-hidden="true" />
            Save
          </Button>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Data health popover
 * ---------------------------------------------------------------------------------------------- */

function overallHealth(sourceHealth) {
  const active = sourceHealth.filter((s) => s && s.status !== "disabled");
  if (!active.length) return "partial";
  if (active.some((s) => s.status === "failed")) return "failed";
  if (active.some((s) => s.status === "partial")) return "partial";
  return "ok";
}

function HealthPopover({ feed, feedSource, storageOk, t, theme, open, setOpen }) {
  const wrapRef = useRef(null);
  const health = feed ? feed.source_health : [];
  const overall = overallHealth(health);
  const meta = STATUS_META[overall] || STATUS_META.partial;
  const OverallIcon = meta.Icon;
  const label = overall === "ok" ? "All sources OK" : overall === "failed" ? "Source issues" : "Some sources degraded";

  useEffect(() => {
    if (!open) return undefined;
    function onDown(e) {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false);
    }
    document.addEventListener("mousedown", onDown);
    document.addEventListener("touchstart", onDown);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("touchstart", onDown);
    };
  }, [open, setOpen]);

  return (
    <div ref={wrapRef} className="relative inline-block">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-controls="health-popover"
        title="Data sources and run details"
        className={cx("inline-flex items-center gap-1 rounded px-1 -mx-1 py-1.5 sm:py-0 font-medium whitespace-nowrap hover:underline underline-offset-2", TONES[theme][meta.tone], t.focus)}
      >
        <OverallIcon className="w-3.5 h-3.5" aria-hidden="true" />
        <span className="sr-only">Data health: </span>
        <span className="sm:hidden">{overall === "ok" ? "Sources OK" : overall === "failed" ? "Source issues" : "Degraded"}</span>
        <span className="hidden sm:inline">{label}</span>
      </button>
      {open ? (
        <div
          id="health-popover"
          role="dialog"
          aria-label="Data health"
          className={cx("absolute left-0 z-30 mt-2 w-80 max-w-xs sm:max-w-sm rounded-xl border p-3 shadow-xl text-sm", t.surface, t.border, t.text)}
        >
          <div className="flex items-center justify-between">
            <h2 className="font-semibold">Data health</h2>
            <Button t={t} variant="ghost" className="px-1.5 py-0.5" onClick={() => setOpen(false)} aria-label="Close data health">
              <X className="w-4 h-4" aria-hidden="true" />
            </Button>
          </div>
          <ul className="mt-2 space-y-2">
            {health.length ? (
              health.map((s) => {
                const m = STATUS_META[s.status] || STATUS_META.partial;
                const Icon = m.Icon;
                return (
                  <li key={s.source} className={cx("rounded-md border p-2", t.border)}>
                    <div className="flex items-center gap-2">
                      <span className="font-medium flex-1">{SOURCE_LABELS[s.source] || s.source}</span>
                      <span className={cx("inline-flex items-center gap-1 text-xs font-semibold", TONES[theme][m.tone])}>
                        <Icon className="w-4 h-4" aria-hidden="true" />
                        {m.label}
                      </span>
                    </div>
                    <div className={cx("text-xs tabular-nums", t.muted)}>
                      {s.source === "gemini" ? "Summaries produced" : "Items fetched"}: {Number(s.items_fetched) || 0}
                    </div>
                    {Array.isArray(s.errors) && s.errors.length ? (
                      <ul className={cx("mt-1 list-disc pl-4 text-xs", TONES[theme].bad)}>
                        {s.errors.map((er, i) => (
                          <li key={i} className="break-words">
                            {String(er)}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </li>
                );
              })
            ) : (
              <li className={t.muted}>No source health reported.</li>
            )}
          </ul>
          <dl className={cx("mt-3 pt-2 border-t space-y-1 text-xs", t.border, t.muted)}>
            <div>
              <dt className="inline font-semibold">Feed: </dt>
              <dd className="inline">{feedSource === "live" ? "live ./data/feed.json" : "embedded sample data"}</dd>
            </div>
            {feed && feed.window ? (
              <div className="tabular-nums">
                <dt className="inline font-semibold">Digest window: </dt>
                <dd className="inline">
                  {formatET(feed.window.start, "short")} → {formatET(feed.window.end, "short")}
                </dd>
              </div>
            ) : null}
            <div>
              <dt className="inline font-semibold">Watchlist used: </dt>
              <dd className="inline tabular-nums">{(feed && feed.watchlist_version) || "unknown"}</dd>
            </div>
            <div>
              <dt className="inline font-semibold">Your settings: </dt>
              <dd className="inline">{storageOk ? "saved in this browser" : "kept in memory only (storage unavailable)"}</dd>
            </div>
          </dl>
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------
 * App
 * ---------------------------------------------------------------------------------------------- */

export default function App() {
  const [prefs, setPrefs] = usePersistentState(STORAGE_KEYS.prefs, DEFAULT_PREFS, sanitizePrefs);
  const [watchlist, setWatchlist] = usePersistentState(STORAGE_KEYS.watchlist, { ...DEFAULT_WATCHLIST, local_edited: false }, sanitizeWatchlist);
  const [readMap, setReadMap] = usePersistentState(STORAGE_KEYS.read, {}, sanitizeObject);
  const [links, setLinks] = usePersistentState(STORAGE_KEYS.links, {}, sanitizeObject);

  const [feedState, setFeedState] = useState({ feed: null, source: "none" });
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [checking, setChecking] = useState(false);
  const [toast, setToast] = useState(null);
  const [query, setQuery] = useState("");
  const [drawerTicker, setDrawerTicker] = useState(null);
  const [watchlistOpen, setWatchlistOpen] = useState(false);
  const [healthOpen, setHealthOpen] = useState(false);
  const [expanded, setExpanded] = useState({});
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [showLow, setShowLow] = useState(false);
  const [pending, setPending] = useState(null); // { feed, added } waiting for the reader to click "Show"
  const [lastCheckedMs, setLastCheckedMs] = useState(null);
  const dismissedGenRef = useRef(null); // generated_at of a background update the reader dismissed
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [storageOk] = useState(() => probeStorage());

  const prevVisitRef = useRef(null);
  if (prevVisitRef.current === null) {
    const stored = storageGet(STORAGE_KEYS.lastVisit, "");
    prevVisitRef.current = typeof stored === "string" && parseTime(stored) !== null ? stored : "";
  }
  const feedRef = useRef(feedState);
  feedRef.current = feedState;
  const searchRef = useRef(null);
  const mainRef = useRef(null);
  const drawerOpenerRef = useRef(null);

  const t = THEMES[prefs.theme] || THEMES.light;
  const theme = prefs.theme === "dark" ? "dark" : "light";
  const setPref = useCallback((key, value) => setPrefs((p) => ({ ...p, [key]: value })), [setPrefs]);

  const showToast = useCallback((message, tone) => {
    setToast({ message, tone: tone || "info", id: Date.now() });
  }, []);

  useEffect(() => {
    if (!toast) return undefined;
    const id = setTimeout(() => setToast(null), 4500);
    return () => clearTimeout(id);
  }, [toast]);

  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 60000);
    return () => clearInterval(id);
  }, []);

  /* ---- Feed loading ---- */
  const applyFeed = useCallback((feed) => {
    setFeedState({ feed, source: "live" });
    setPending(null);
    setLoadError("");
  }, []);

  /* mode: "initial" | "retry" | "check" (button) | "auto" (background timer, silent unless there's news) */
  const loadFeed = useCallback(
    async (mode) => {
      if (mode === "check") setChecking(true);
      else if (mode !== "auto") setLoading(true);
      const res = await fetchJSON(FEED_URL);
      setLastCheckedMs(Date.now());
      let feed = null;
      let error = res.error;
      if (res.ok) {
        try {
          feed = normalizeFeed(res.data);
        } catch (e) {
          error = describeError(e);
        }
      }
      const current = feedRef.current;
      const live = current.source === "live" && current.feed;
      if (feed) {
        const prevGen = live ? current.feed.generated_at : null;
        const prevIds = new Set(live ? current.feed.items.map((i) => i.id) : []);
        const added = feed.items.filter((i) => !prevIds.has(i.id)).length;
        if (mode === "auto") {
          if (!prevGen) {
            applyFeed(feed); // recovered from sample/fallback data
          } else if (prevGen !== feed.generated_at && dismissedGenRef.current !== feed.generated_at) {
            if (added > 0) setPending({ feed, added });
            else applyFeed(feed); // only scores, sources or summaries changed: update in place
          }
        } else {
          applyFeed(feed);
          if (mode === "check") {
            if (prevGen && prevGen === feed.generated_at) {
              showToast(`Already up to date (last updated ${formatET(feed.generated_at)})`, "info");
            } else {
              showToast(prevGen ? `Updated: ${added} new ${added === 1 ? "story" : "stories"}` : "Updated: loaded the live feed", "good");
            }
          }
        }
      } else if (mode === "auto") {
        /* Background check failed: stay quiet and keep showing what we have; the next check will retry. */
      } else {
        if (current.source !== "live") {
          let sample = null;
          try {
            sample = normalizeFeed(SAMPLE_FEED);
          } catch (e) {
            sample = null;
          }
          setFeedState({ feed: sample, source: "embedded" });
          if (mode !== "check") setLoadError(error || "unknown error");
          if (mode === "check") {
            showToast("Already up to date: no live feed is reachable here (preview mode), so embedded sample data is shown.", "info");
          }
        } else if (mode === "check") {
          showToast(`Couldn't check for updates (${error}). Still showing the last loaded data.`, "warn");
        } else {
          setLoadError(error || "unknown error");
        }
      }
      setLoading(false);
      setChecking(false);
    },
    [showToast, applyFeed]
  );

  const showPending = useCallback(() => {
    if (!pending) return;
    applyFeed(pending.feed);
    try {
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (e) {
      window.scrollTo(0, 0);
    }
  }, [pending, applyFeed]);

  /* Auto-refresh: check every AUTO_REFRESH_MS while the tab is visible, and right away when the reader
   * comes back to a tab that hasn't checked for a while. Hidden tabs don't poll. */
  const lastCheckedRef = useRef(null);
  lastCheckedRef.current = lastCheckedMs;
  useEffect(() => {
    if (!prefs.autoRefresh) return undefined;
    function due() {
      const visible = typeof document === "undefined" || document.visibilityState !== "hidden";
      const last = lastCheckedRef.current;
      return visible && last !== null && Date.now() - last >= AUTO_REFRESH_MS;
    }
    function tick() {
      if (due()) loadFeed("auto");
    }
    const id = setInterval(tick, 30000);
    document.addEventListener("visibilitychange", tick);
    window.addEventListener("focus", tick);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", tick);
      window.removeEventListener("focus", tick);
    };
  }, [prefs.autoRefresh, loadFeed]);

  useEffect(() => {
    loadFeed("initial");
  }, [loadFeed]);

  /* Record this visit (the previous value is kept in prevVisitRef for "New since last visit"). */
  useEffect(() => {
    if (loading) return;
    storageSet(STORAGE_KEYS.lastVisit, new Date().toISOString());
  }, [loading]);

  /* Adopt the repo's watchlist.json when the local list was never edited. */
  useEffect(() => {
    if (watchlist.local_edited) return undefined;
    let cancelled = false;
    (async () => {
      const res = await fetchJSON(WATCHLIST_URL);
      if (cancelled || !res.ok) return;
      const clean = sanitizeWatchlist(res.data);
      if (clean && clean.tickers.length) {
        setWatchlist((w) => (w.local_edited ? w : { ...clean, local_edited: false }));
      }
    })();
    return () => {
      cancelled = true;
    };
    // run once on mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* Prune read-state to ids still in the feed. */
  useEffect(() => {
    const feed = feedState.feed;
    if (!feed) return;
    const ids = new Set(feed.items.map((i) => i.id));
    setReadMap((m) => {
      const keys = Object.keys(m);
      if (keys.every((k) => ids.has(k))) return m;
      const next = {};
      keys.forEach((k) => {
        if (ids.has(k)) next[k] = m[k];
      });
      return next;
    });
  }, [feedState.feed, setReadMap]);

  /* ---- Derived data ---- */
  const feed = feedState.feed;
  const feedTickers = (feed && feed.tickers) || {};
  const watchSet = useMemo(() => new Set(watchlist.tickers.map((x) => x.ticker)), [watchlist.tickers]);
  const nameOf = useMemo(() => {
    const m = {};
    watchlist.tickers.forEach((x) => {
      m[x.ticker] = x.name;
    });
    return m;
  }, [watchlist.tickers]);

  const missingFromBatch = useMemo(
    () => (feed ? watchlist.tickers.filter((x) => !feedTickers[x.ticker] || feedTickers[x.ticker].in_last_batch === false).map((x) => x.ticker) : []),
    [feed, feedTickers, watchlist.tickers]
  );

  const watchedItems = useMemo(() => (feed ? sortItems(feed.items.filter((i) => watchSet.has(i.ticker))) : []), [feed, watchSet]);

  const itemsByTicker = useMemo(() => {
    const m = {};
    watchedItems.forEach((i) => {
      (m[i.ticker] = m[i.ticker] || []).push(i);
    });
    Object.keys(m).forEach((k) => {
      m[k].sort((a, b) => (parseTime(b.published_at) || 0) - (parseTime(a.published_at) || 0));
    });
    return m;
  }, [watchedItems]);

  const prevVisit = prevVisitRef.current;
  const isNewSinceVisit = useCallback(
    (item) => {
      if (readMap[item.id]) return false;
      if (!prevVisit) return item.is_new;
      const seen = parseTime(item.first_seen_at);
      return seen !== null && seen > parseTime(prevVisit);
    },
    [prevVisit, readMap]
  );

  /* Every filter except tier, so the tier chips can show how many items each tier would add. */
  const baseItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    return watchedItems.filter((i) => {
      if (prefs.scope === "window" && !i.is_new) return false;
      if (prefs.eventType !== "All" && i.event_type !== prefs.eventType) return false;
      if (prefs.sentiment === "Watch" && !i.watch) return false;
      if (SENTIMENTS.indexOf(prefs.sentiment) >= 0 && i.sentiment !== prefs.sentiment) return false;
      if (prefs.unreadOnly && readMap[i.id]) return false;
      if (q) {
        const hay = [i.ticker, nameOf[i.ticker], i.headline, displayHeadline(i.headline), i.what_happened, i.why_it_matters, i.event_type]
          .concat(i.key_numbers)
          .concat(i.sources.map((s) => `${s.publisher} ${s.title}`))
          .join(" ")
          .toLowerCase();
        if (hay.indexOf(q) < 0) return false;
      }
      return true;
    });
  }, [watchedItems, prefs.scope, prefs.eventType, prefs.sentiment, prefs.unreadOnly, query, readMap, nameOf]);

  const filteredItems = useMemo(() => (prefs.tier === "All" ? baseItems : baseItems.filter((i) => i.tier === prefs.tier)), [baseItems, prefs.tier]);

  const groups = useMemo(() => {
    if (prefs.groupByTicker) {
      const order = [];
      const m = {};
      filteredItems.forEach((i) => {
        if (!m[i.ticker]) {
          m[i.ticker] = [];
          order.push(i.ticker);
        }
        m[i.ticker].push(i);
      });
      return order.map((tk) => ({ key: tk, label: tk, sublabel: nameOf[tk] || "", items: m[tk] }));
    }
    return TIERS.map((tier) => ({
      key: tier,
      tier,
      label: tier,
      sublabel: TIER_HELP[tier],
      items: filteredItems.filter((i) => i.tier === tier),
    })).filter((g) => g.items.length);
  }, [filteredItems, prefs.groupByTicker, nameOf]);

  const tierCounts = useMemo(() => {
    const c = { Critical: 0, High: 0, Medium: 0, Low: 0 };
    baseItems.forEach((i) => {
      c[i.tier] = (c[i.tier] || 0) + 1;
    });
    return c;
  }, [baseItems]);

  const toggleExpand = useCallback((id) => setExpanded((m) => ({ ...m, [id]: !m[id] })), []);
  const allExpanded = filteredItems.length > 0 && filteredItems.every((i) => expanded[i.id]);
  const toggleExpandAll = useCallback(() => {
    setExpanded((m) => {
      const next = { ...m };
      const open = !filteredItems.every((i) => m[i.id]);
      filteredItems.forEach((i) => {
        next[i.id] = open;
      });
      return next;
    });
  }, [filteredItems]);

  /* Dashboard order: tickers with the most important news first, quiet ones last. */
  const dashboardEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = watchlist.tickers.filter((x) => {
      if (!q) return true;
      return `${x.ticker} ${x.name}`.toLowerCase().indexOf(q) >= 0 || (itemsByTicker[x.ticker] || []).some((i) => i.headline.toLowerCase().indexOf(q) >= 0);
    });
    if (prefs.dashSort !== "activity") return list;
    const rank = (x) => {
      const items = itemsByTicker[x.ticker] || [];
      const top = topStory(items);
      return [top ? top.materiality : -1, items[0] ? parseTime(items[0].published_at) || 0 : 0];
    };
    return list
      .map((x, idx) => ({ x, idx, r: rank(x) }))
      .sort((a, b) => b.r[0] - a.r[0] || b.r[1] - a.r[1] || a.idx - b.idx)
      .map((o) => o.x);
  }, [watchlist.tickers, itemsByTicker, query, prefs.dashSort]);

  const newSinceVisitCount = useMemo(() => watchedItems.filter((i) => isNewSinceVisit(i)).length, [watchedItems, isNewSinceVisit]);

  const generatedMs = feed ? parseTime(feed.generated_at) : null;
  const isStale = feedState.source === "live" && isFeedStale(generatedMs, nowMs);
  const activeFilterCount =
    (prefs.eventType !== "All" ? 1 : 0) + (prefs.sentiment !== "All" ? 1 : 0) + (prefs.tier !== "All" ? 1 : 0) + (prefs.unreadOnly ? 1 : 0);
  const filtersActive = activeFilterCount > 0 || query.trim() !== "";

  /* ---- Actions ---- */
  const toggleRead = useCallback(
    (id) => {
      setReadMap((m) => {
        const next = { ...m };
        if (next[id]) delete next[id];
        else next[id] = new Date().toISOString();
        return next;
      });
    },
    [setReadMap]
  );

  const markAllRead = useCallback(() => {
    const stamp = new Date().toISOString();
    setReadMap((m) => {
      const next = { ...m };
      filteredItems.forEach((i) => {
        next[i.id] = next[i.id] || stamp;
      });
      return next;
    });
    showToast(`Marked ${filteredItems.length} ${filteredItems.length === 1 ? "item" : "items"} as read`, "good");
  }, [filteredItems, setReadMap, showToast]);

  const clearFilters = useCallback(() => {
    setPrefs((p) => ({ ...p, eventType: "All", sentiment: "All", tier: "All", unreadOnly: false }));
    setQuery("");
  }, [setPrefs]);

  const saveWatchlist = useCallback(
    (tickers, newVersion) => {
      setWatchlist((w) => ({ ...w, tickers, version: newVersion || w.version, local_edited: true }));
    },
    [setWatchlist]
  );

  const resetWatchlist = useCallback(() => {
    setWatchlist({ ...DEFAULT_WATCHLIST, local_edited: false });
    showToast("Watchlist reset to the default list", "info");
  }, [setWatchlist, showToast]);

  const saveLink = useCallback(
    (ticker, key, value) => {
      setLinks((l) => {
        const cur = { ...(l[ticker] || {}) };
        if (value) cur[key] = value;
        else delete cur[key];
        const next = { ...l };
        if (Object.keys(cur).length) next[ticker] = cur;
        else delete next[ticker];
        return next;
      });
    },
    [setLinks]
  );

  const openDrawer = useCallback((ticker, opener) => {
    drawerOpenerRef.current = opener || null;
    setDrawerTicker(ticker);
  }, []);

  const closeDrawer = useCallback(() => {
    setDrawerTicker(null);
  }, []);

  /* ---- Keyboard navigation ---- */
  const moveFocus = useCallback(
    (delta, byRow) => {
      const root = mainRef.current;
      if (!root) return;
      const nodes = Array.from(root.querySelectorAll("[data-nav-item]"));
      if (!nodes.length) return;
      const active = document.activeElement;
      let idx = nodes.findIndex((n) => n === active || n.contains(active));
      let step = delta;
      if (byRow && prefs.view === "dashboard") {
        const top = nodes[0].offsetTop;
        const cols = Math.max(1, nodes.filter((n) => n.offsetTop === top).length);
        step = delta * cols;
      }
      idx = idx < 0 ? (delta > 0 ? 0 : nodes.length - 1) : Math.min(nodes.length - 1, Math.max(0, idx + step));
      const target = nodes[idx];
      target.focus();
      try {
        target.scrollIntoView({ block: "nearest", behavior: "smooth" });
      } catch (e) {
        target.scrollIntoView();
      }
    },
    [prefs.view]
  );

  useEffect(() => {
    function onKey(e) {
      const el = e.target;
      const tag = (el && el.tagName) || "";
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(tag) || (el && el.isContentEditable);
      if (e.key === "Escape") {
        if (drawerTicker) {
          e.preventDefault();
          closeDrawer();
        } else if (watchlistOpen) {
          e.preventDefault();
          setWatchlistOpen(false);
        } else if (healthOpen) {
          e.preventDefault();
          setHealthOpen(false);
        } else if (typing && el === searchRef.current) {
          el.blur();
        }
        return;
      }
      if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
      if (drawerTicker || watchlistOpen) return;
      if (e.key === "/") {
        e.preventDefault();
        if (searchRef.current) searchRef.current.focus();
        return;
      }
      if (e.key === "j" || e.key === "ArrowDown") {
        e.preventDefault();
        moveFocus(1, e.key === "ArrowDown");
      } else if (e.key === "k" || e.key === "ArrowUp") {
        e.preventDefault();
        moveFocus(-1, e.key === "ArrowUp");
      } else if (prefs.view === "dashboard" && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
        e.preventDefault();
        moveFocus(e.key === "ArrowRight" ? 1 : -1, false);
      } else if ((e.key === "Enter" || e.key === "o") && prefs.view === "digest" && el && el.hasAttribute && el.hasAttribute("data-item-id")) {
        e.preventDefault();
        toggleExpand(el.getAttribute("data-item-id"));
      } else if (e.key === "m" && prefs.view === "digest") {
        const card = el && el.closest ? el.closest("[data-item-id]") : null;
        if (card) {
          e.preventDefault();
          toggleRead(card.getAttribute("data-item-id"));
        }
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawerTicker, watchlistOpen, healthOpen, closeDrawer, moveFocus, prefs.view, toggleRead, toggleExpand]);

  /* Restore focus to the tile that opened the drawer. */
  useEffect(() => {
    if (drawerTicker === null && drawerOpenerRef.current) {
      const node = drawerOpenerRef.current;
      drawerOpenerRef.current = null;
      try {
        node.focus();
      } catch (e) {
        /* ignore */
      }
    }
  }, [drawerTicker]);

  /* ---- Render ---- */
  const lastUpdatedLabel = feed ? formatET(feed.generated_at) : "—";
  const drawerEntry = drawerTicker ? watchlist.tickers.find((x) => x.ticker === drawerTicker) : null;

  const tabs = [
    { value: "digest", label: "Morning Digest", short: "Digest", icon: List, newCount: watchedItems.filter((i) => i.is_new).length, noun: "new stories" },
    {
      value: "dashboard", label: "Ticker Dashboard", short: "Tickers", icon: LayoutGrid, noun: "tickers with new stories",
      newCount: new Set(watchedItems.filter((i) => i.is_new).map((i) => i.ticker)).size,
    },
  ];
  /* On a quiet session the "since last close" view can hide the week's important stories: point to them. */
  const quietCatchUp = useMemo(() => {
    if (prefs.scope !== "window" || filteredItems.length >= QUIET_SESSION_MAX) return [];
    const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
    return watchedItems.filter(
      (i) => !i.is_new && !readMap[i.id] && (i.tier === "Critical" || i.tier === "High" || i.tier === "Medium") && (parseTime(i.published_at) || 0) >= cutoff
    );
  }, [prefs.scope, filteredItems.length, watchedItems, readMap]);
  const scopeLabel =
    prefs.scope === "window" && feed && feed.window && feed.window.start ? `since ${formatET(feed.window.start, "short")}` : "in the last 30 days";
  const slotsLeft = MAX_TICKERS - watchlist.tickers.length;
  const tickersWithNews = watchlist.tickers.filter((x) => (itemsByTicker[x.ticker] || []).length).length;
  const lowCollapsed = !prefs.groupByTicker && prefs.tier === "All" && !showLow && !query.trim();

  return (
    <div className={cx("min-h-screen font-sans antialiased", t.page)}>
      <a href="#main" className={cx("sr-only focus:not-sr-only focus:absolute focus:z-50 focus:m-2 focus:rounded focus:px-3 focus:py-2", t.btnPrimary)}>
        Skip to content
      </a>

      {/* Header: brand + status, actions, then view tabs and search */}
      <header className={cx("md:sticky md:top-0 z-20 border-b", t.header)}>
        <div className="mx-auto max-w-6xl px-4 sm:px-6">
          <div className="flex items-center gap-3 pt-3 pb-2">
            <span className={cx("hidden sm:inline-flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-xl", t.logo)} aria-hidden="true">
              <Activity className="w-5 h-5" />
            </span>
            <div className="min-w-0 flex-1">
              <h1 className="truncate text-base sm:text-lg font-bold tracking-tight leading-tight">{APP_TITLE}</h1>
              <div className={cx("flex flex-wrap items-center gap-x-3 sm:gap-x-2 text-xs tabular-nums", t.muted)}>
                <span className="inline-flex items-center gap-1 whitespace-nowrap" title={`Last Updated: ${lastUpdatedLabel}`}>
                  <Clock className="w-3.5 h-3.5" aria-hidden="true" />
                  <span className="sm:hidden">
                    <span className="sr-only">Last Updated: </span>
                    {feed ? formatET(feed.generated_at, "short") : "—"}
                  </span>
                  <span className="hidden sm:inline">Last Updated: {lastUpdatedLabel}</span>
                  {feedState.source === "embedded" ? " (sample)" : ""}
                </span>
                <span className="hidden sm:inline" aria-hidden="true">·</span>
                <HealthPopover feed={feed} feedSource={feedState.source} storageOk={storageOk} t={t} theme={theme} open={healthOpen} setOpen={setHealthOpen} />
                <span className="hidden sm:inline" aria-hidden="true">·</span>
                <button
                  type="button"
                  onClick={() => setPref("autoRefresh", !prefs.autoRefresh)}
                  aria-pressed={prefs.autoRefresh}
                  title={
                    prefs.autoRefresh
                      ? `Auto-refresh is on: checks for new stories every ${AUTO_REFRESH_MS / 60000} minutes while this tab is open. Click to pause.`
                      : "Auto-refresh is paused. Click to turn it back on."
                  }
                  className={cx("inline-flex items-center gap-1 rounded px-1 -mx-1 py-1.5 sm:py-0 font-medium whitespace-nowrap hover:underline underline-offset-2", prefs.autoRefresh ? TONES[theme].good : t.muted, t.focus)}
                >
                  {prefs.autoRefresh ? (
                    <span className="relative inline-flex h-2 w-2" aria-hidden="true">
                      <span className={cx("absolute inline-flex h-full w-full rounded-full opacity-75 animate-ping", theme === "dark" ? "bg-green-400" : "bg-green-600")} />
                      <span className={cx("relative inline-flex h-2 w-2 rounded-full", theme === "dark" ? "bg-green-400" : "bg-green-600")} />
                    </span>
                  ) : (
                    <Pause className="w-3.5 h-3.5" aria-hidden="true" />
                  )}
                  <span className="sr-only">Auto-refresh: </span>
                  <span>
                    {prefs.autoRefresh ? "Live" : "Paused"}
                    {prefs.autoRefresh && lastCheckedMs ? (
                      <span className={cx("hidden sm:inline font-normal", t.muted)}>, checked {relativeAge(new Date(lastCheckedMs).toISOString(), nowMs)}</span>
                    ) : null}
                  </span>
                </button>
              </div>
            </div>
            <div className="flex items-center gap-1.5 flex-shrink-0">
              <Button
                t={t}
                onClick={() => (pending ? showPending() : loadFeed("check"))}
                disabled={checking || loading}
                aria-label="Check for Updates"
                title="Check for updates"
                className="h-10 min-w-[2.5rem] sm:h-auto px-2.5"
              >
                {checking ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <RefreshCw className="w-4 h-4" aria-hidden="true" />}
                <span className="hidden lg:inline">Check for Updates</span>
              </Button>
              <Button t={t} onClick={() => setWatchlistOpen(true)} aria-label={`Manage Watchlist (${watchlist.tickers.length}/${MAX_TICKERS})`} title="Manage watchlist" className="h-10 min-w-[2.5rem] sm:h-auto px-2.5">
                <List className="w-4 h-4" aria-hidden="true" />
                <span className="hidden sm:inline">Watchlist</span>
                <span className={cx("hidden sm:inline text-xs tabular-nums", t.muted)}>
                  {watchlist.tickers.length}/{MAX_TICKERS}
                </span>
              </Button>
              <a
                href="./guide.html"
                target="_blank"
                rel="noopener noreferrer"
                title="User guide (opens in a new tab)"
                aria-label="User guide (opens in a new tab)"
                className={cx("hidden sm:inline-flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-sm font-medium transition-colors", t.btn, t.focus)}
              >
                <HelpCircle className="w-4 h-4" aria-hidden="true" />
                <span className="hidden md:inline">Guide</span>
              </a>
              <Button
                t={t}
                onClick={() => setPref("theme", theme === "dark" ? "light" : "dark")}
                aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
                title={theme === "dark" ? "Light theme" : "Dark theme"}
                className="h-10 min-w-[2.5rem] sm:h-auto px-2.5"
              >
                {theme === "dark" ? <Sun className="w-4 h-4" aria-hidden="true" /> : <Moon className="w-4 h-4" aria-hidden="true" />}
              </Button>
            </div>
          </div>

          <div className="flex flex-col-reverse sm:flex-row sm:items-end gap-2 sm:gap-4">
            <div role="tablist" aria-label="View" className="flex gap-1 -mb-px">
              {tabs.map((tab) => {
                const active = prefs.view === tab.value;
                const Icon = tab.icon;
                return (
                  <button
                    key={tab.value}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    aria-controls="main"
                    onClick={() => setPref("view", tab.value)}
                    className={cx("inline-flex items-center gap-2 border-b-2 px-3 py-2.5 text-sm font-semibold whitespace-nowrap transition-colors", active ? t.tabActive : t.tabIdle, t.focus)}
                  >
                    <Icon className="w-4 h-4" aria-hidden="true" />
                    <span className="sm:hidden">{tab.short}</span>
                    <span className="hidden sm:inline">{tab.label}</span>
                    {tab.newCount ? (
                      <span
                        title={`${tab.newCount} ${tab.noun} since the last close`}
                        className={cx("rounded-full px-1.5 py-0.5 text-xs font-semibold tabular-nums leading-none", active ? t.chipOn : t.chip)}
                      >
                        {tab.newCount}
                        <span className="sr-only"> {tab.noun} since the last close</span>
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
            <div className="relative sm:ml-auto w-full sm:w-80 sm:pb-2">
              <label htmlFor="search" className="sr-only">
                Search news (press / to focus)
              </label>
              <Search className={cx("absolute left-3 top-2.5 w-4 h-4 pointer-events-none", t.muted)} aria-hidden="true" />
              <input
                id="search"
                ref={searchRef}
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={prefs.view === "digest" ? "Search news" : "Search tickers"}
                className={cx("w-full rounded-lg border pl-9 pr-10 py-2 text-sm", t.input, t.focus)}
                autoComplete="off"
              />
              <kbd className={cx("hidden md:inline absolute right-2.5 top-2 rounded border px-1.5 text-xs font-mono", t.kbd)} aria-hidden="true">
                /
              </kbd>
            </div>
          </div>
        </div>
      </header>

      <main id="main" ref={mainRef} className="mx-auto max-w-6xl px-4 sm:px-6 py-5 space-y-4" tabIndex={-1}>
        {/* Banners */}
        {feed && feed.is_sample ? (
          <Banner theme={theme} tone="info" icon={Info}>
            <strong>Sample data.</strong> Headlines, figures and example.com links are illustrative, not real news.
            {feedState.source === "embedded" ? " The live feed (./data/feed.json) isn't reachable here, which is expected in a preview." : " The daily job will replace this file on its first run."}
          </Banner>
        ) : null}
        {loadError && feedState.source !== "live" ? (
          <Banner
            theme={theme}
            tone="error"
            icon={XCircle}
            actions={
              <Button t={t} onClick={() => loadFeed("retry")} disabled={loading}>
                <RotateCcw className="w-4 h-4" aria-hidden="true" />
                Retry
              </Button>
            }
          >
            Couldn't load <code className="font-mono">./data/feed.json</code> ({loadError}). Showing embedded sample data instead.
          </Banner>
        ) : null}
        {loadError && feedState.source === "live" ? (
          <Banner
            theme={theme}
            tone="error"
            icon={XCircle}
            actions={
              <Button t={t} onClick={() => loadFeed("retry")} disabled={loading}>
                <RotateCcw className="w-4 h-4" aria-hidden="true" />
                Retry
              </Button>
            }
          >
            Couldn't reload the feed ({loadError}). Still showing the last good data.
          </Banner>
        ) : null}
        {isStale ? (
          <Banner theme={theme} tone="warn" icon={AlertTriangle}>
            <strong>Data may be stale.</strong> Last updated {lastUpdatedLabel}, more than {STALE_AFTER_HOURS} hours ago, and a scheduled weekday run has
            been missed. Check the repo's Actions tab for a failed run.
          </Banner>
        ) : null}
        {missingFromBatch.length > 0 && !loading ? (
          <Banner
            theme={theme}
            tone="warn"
            icon={AlertTriangle}
            actions={
              <Button t={t} onClick={() => setWatchlistOpen(true)}>
                <List className="w-4 h-4" aria-hidden="true" />
                Manage Watchlist
              </Button>
            }
          >
            Not in last batch: <strong>{missingFromBatch.join(", ")}</strong>. Commit watchlist.json so the next run includes{" "}
            {missingFromBatch.length === 1 ? "it" : "them"}.
          </Banner>
        ) : null}

        {loading && !feed ? (
          <div className="space-y-3" aria-busy="true" aria-label="Loading news">
            <SkeletonCard t={t} />
            <SkeletonCard t={t} />
            <SkeletonCard t={t} />
          </div>
        ) : prefs.view === "digest" ? (
          <section aria-labelledby="digest-title" className="space-y-4">
            {/* Summary line + bulk actions */}
            <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
              <div className="min-w-0">
                <h2 id="digest-title" className="sr-only sm:not-sr-only text-xl font-bold tracking-tight">
                  Morning Digest
                </h2>
                <p className={cx("text-sm tabular-nums", t.muted)}>
                  {filteredItems.length} {filteredItems.length === 1 ? "story" : "stories"} {scopeLabel}
                  {newSinceVisitCount ? ` · ${newSinceVisitCount} new since your last visit` : ""}
                </p>
              </div>
              <div className="ml-auto flex items-center gap-1.5">
                <Button t={t} variant="ghost" onClick={toggleExpandAll} disabled={!filteredItems.length} className="px-2.5">
                  <ChevronDown className={cx("w-4 h-4 transition-transform", allExpanded ? "rotate-180" : "")} aria-hidden="true" />
                  {allExpanded ? "Collapse all" : "Expand all"}
                </Button>
                <Button t={t} onClick={markAllRead} disabled={!filteredItems.length} className="px-2.5">
                  <CheckCircle2 className="w-4 h-4" aria-hidden="true" />
                  Mark all read
                </Button>
              </div>
            </div>

            {quietCatchUp.length ? (
              <div role="note" className={cx("flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border px-4 py-3 text-sm", t.surface, t.border)}>
                <Sparkles className={cx("hidden sm:block w-4 h-4 shrink-0", t.muted)} aria-hidden="true" />
                <p className="min-w-0 flex-1">
                  <span className="font-semibold">Quiet session.</span>{" "}
                  {quietCatchUp.length} important {quietCatchUp.length === 1 ? "story" : "stories"} from the past week came out before the last close.
                </p>
                <Button t={t} onClick={() => setPref("scope", "all")} className="px-2.5">
                  Show them
                  <ArrowUpRight className="w-4 h-4" aria-hidden="true" />
                </Button>
              </div>
            ) : null}

            {/* Tier chips double as the tier filter */}
            <div role="group" aria-label="Filter by tier" className="flex flex-wrap gap-2">
              {[{ key: "All", label: "All", count: baseItems.length }].concat(TIERS.map((tier) => ({ key: tier, label: tier, count: tierCounts[tier] }))).map((c) => {
                const on = prefs.tier === c.key;
                return (
                  <button
                    key={c.key}
                    type="button"
                    aria-pressed={on}
                    onClick={() => setPref("tier", on && c.key !== "All" ? "All" : c.key)}
                    disabled={c.key !== "All" && !c.count && !on}
                    title={c.key === "All" ? "Show every tier" : `${TIER_HELP[c.key]} (materiality ${TIER_RANGES[c.key]})`}
                    className={cx(
                      "inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-sm font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed",
                      on ? t.chipOn : t.chipOff,
                      t.focus
                    )}
                  >
                    {c.key !== "All" ? <span className={cx("h-2.5 w-2.5 rounded-full", TIER_DOT[theme][c.key])} aria-hidden="true" /> : null}
                    {c.label}
                    <span className="tabular-nums opacity-80">{c.count}</span>
                  </button>
                );
              })}
            </div>

            {/* Other filters: always shown on desktop, behind a toggle on phones */}
            <div className="md:hidden">
              <Button t={t} onClick={() => setFiltersOpen((o) => !o)} aria-expanded={filtersOpen} aria-controls="digest-filters">
                <SlidersHorizontal className="w-4 h-4" aria-hidden="true" />
                {filtersOpen ? "Hide filters" : "Filters"}
                {activeFilterCount - (prefs.tier !== "All" ? 1 : 0) > 0 ? (
                  <span className={cx("rounded-full px-1.5 text-xs tabular-nums", t.chipOn)}>{activeFilterCount - (prefs.tier !== "All" ? 1 : 0)}</span>
                ) : null}
              </Button>
            </div>
            <div
              id="digest-filters"
              className={cx("flex-wrap items-center gap-x-4 gap-y-3 rounded-xl border px-3 py-3", t.surface, t.border, filtersOpen ? "flex" : "hidden", "md:flex")}
            >
              <Segmented
                t={t}
                label="Time range"
                value={prefs.scope}
                onChange={(v) => setPref("scope", v)}
                options={[
                  { value: "window", label: "Since last close" },
                  { value: "all", label: "Last 30 days" },
                ]}
              />
              <SelectFilter
                t={t}
                id="f-event"
                label="Event"
                value={prefs.eventType}
                onChange={(v) => setPref("eventType", v)}
                options={[{ value: "All", label: "All events" }].concat(EVENT_TYPES.map((x) => ({ value: x, label: x })))}
              />
              <SelectFilter
                t={t}
                id="f-sentiment"
                label="Sentiment"
                value={prefs.sentiment}
                onChange={(v) => setPref("sentiment", v)}
                options={[{ value: "All", label: "All" }]
                  .concat(SENTIMENTS.map((x) => ({ value: x, label: x })))
                  .concat([{ value: "Watch", label: "Watch flag only" }])}
              />
              <Switch t={t} theme={theme} id="sw-unread" checked={prefs.unreadOnly} onChange={(v) => setPref("unreadOnly", v)} label="Unread only" />
              <Switch t={t} theme={theme} id="sw-group" checked={prefs.groupByTicker} onChange={(v) => setPref("groupByTicker", v)} label="Group by ticker" />
              {filtersActive ? (
                <Button t={t} variant="ghost" onClick={clearFilters} className="px-2 py-1 md:ml-auto">
                  <X className="w-4 h-4" aria-hidden="true" />
                  Clear filters
                </Button>
              ) : null}
            </div>


            {filteredItems.length === 0 ? (
              <div className={cx("rounded-xl border px-4 py-12 text-center", t.surface, t.border)}>
                <Inbox className={cx("mx-auto w-8 h-8", t.muted)} aria-hidden="true" />
                {filtersActive ? (
                  <>
                    <p className="mt-2 font-medium">No stories match your filters.</p>
                    <div className="mt-3">
                      <Button t={t} onClick={clearFilters}>
                        Clear filters
                      </Button>
                    </div>
                  </>
                ) : prefs.scope === "window" ? (
                  <>
                    <p className="mt-2 font-medium">You're all caught up: no high-signal events since the last close.</p>
                    <div className="mt-3">
                      <Button t={t} onClick={() => setPref("scope", "all")}>
                        Show last 30 days
                      </Button>
                    </div>
                  </>
                ) : (
                  <p className="mt-2 font-medium">No retained items for your watchlist in the last 30 days.</p>
                )}
              </div>
            ) : (
              groups.map((g) => {
                const collapsed = g.key === "Low" && lowCollapsed;
                return (
                  <section key={g.key} aria-labelledby={`grp-${g.key}`} className="space-y-3 pt-2">
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                      {g.tier ? <span className={cx("h-2.5 w-2.5 rounded-full", TIER_DOT[theme][g.tier])} aria-hidden="true" /> : null}
                      <h3 id={`grp-${g.key}`} className="text-sm font-bold uppercase tracking-wide">
                        {g.label}
                      </h3>
                      <span className={cx("rounded-full px-2 py-0.5 text-xs font-semibold tabular-nums", t.chip)}>{g.items.length}</span>
                      <span className={cx("text-xs", t.muted)}>{g.sublabel}</span>
                      {g.key === "Low" && !prefs.groupByTicker && prefs.tier === "All" && !query.trim() ? (
                        <Button t={t} variant="ghost" className="ml-auto px-2 py-1 text-xs" onClick={() => setShowLow((v) => !v)} aria-expanded={!collapsed}>
                          {collapsed ? "Show" : "Hide"}
                          <ChevronDown className={cx("w-4 h-4 transition-transform", collapsed ? "" : "rotate-180")} aria-hidden="true" />
                        </Button>
                      ) : null}
                    </div>
                    {collapsed ? (
                      <button
                        type="button"
                        onClick={() => setShowLow(true)}
                        className={cx("w-full rounded-xl border border-dashed px-4 py-4 text-sm font-medium transition-colors", t.dashedSlot, t.focus)}
                      >
                        Show {g.items.length} lower-priority {g.items.length === 1 ? "story" : "stories"}
                      </button>
                    ) : (
                      g.items.map((item) => (
                        <NewsCard
                          key={item.id}
                          item={item}
                          t={t}
                          theme={theme}
                          companyName={nameOf[item.ticker] || (feedTickers[item.ticker] && feedTickers[item.ticker].name) || ""}
                          isRead={Boolean(readMap[item.id])}
                          isNew={isNewSinceVisit(item)}
                          expanded={Boolean(expanded[item.id])}
                          onToggleExpand={toggleExpand}
                          onToggleRead={toggleRead}
                          onOpenTicker={(tk) => openDrawer(tk, document.activeElement)}
                          nowMs={nowMs}
                          navigable
                        />
                      ))
                    )}
                  </section>
                );
              })
            )}
          </section>
        ) : (
          <section aria-labelledby="dash-title" className="space-y-4">
            <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
              <div>
                <h2 id="dash-title" className="sr-only sm:not-sr-only text-xl font-bold tracking-tight">
                  Ticker Dashboard
                </h2>
                <p className={cx("text-sm tabular-nums", t.muted)}>
                  {watchlist.tickers.length} tickers · {tickersWithNews} with news in the last 30 days
                </p>
              </div>
              <div className="ml-auto">
                <Segmented
                  t={t}
                  label="Sort tickers"
                  value={prefs.dashSort}
                  onChange={(v) => setPref("dashSort", v)}
                  options={[
                    { value: "activity", label: "Most important first" },
                    { value: "watchlist", label: "Watchlist order" },
                  ]}
                />
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {dashboardEntries.map((x) => {
                const items = itemsByTicker[x.ticker] || [];
                return (
                  <TickerTile
                    key={x.ticker}
                    entry={x}
                    feedTicker={feedTickers[x.ticker]}
                    items={items}
                    newCount={items.filter((i) => isNewSinceVisit(i)).length}
                    inBatch={missingFromBatch.indexOf(x.ticker) < 0}
                    t={t}
                    theme={theme}
                    onOpen={openDrawer}
                    nowMs={nowMs}
                  />
                );
              })}
              {!query.trim() && slotsLeft > 0 ? (
                <button
                  type="button"
                  onClick={() => setWatchlistOpen(true)}
                  className={cx("rounded-xl border-2 border-dashed p-4 flex flex-col items-center justify-center gap-1 text-sm transition-colors", t.dashedSlot, t.focus)}
                  style={{ minHeight: "9rem" }}
                >
                  <Plus className="w-5 h-5" aria-hidden="true" />
                  <span className="font-semibold">Add a ticker</span>
                  <span className="text-xs tabular-nums">
                    {slotsLeft} of {MAX_TICKERS} {slotsLeft === 1 ? "slot" : "slots"} left
                  </span>
                </button>
              ) : null}
              {query.trim() && !dashboardEntries.length ? (
                <p className={cx("text-sm col-span-full", t.muted)}>No tickers match "{query.trim()}".</p>
              ) : null}
            </div>
          </section>
        )}
      </main>

      <footer className={cx("mx-auto max-w-6xl px-4 sm:px-6 py-8 text-xs space-y-1.5", t.muted)}>
        <p className="hidden md:flex flex-wrap items-center gap-x-2 gap-y-1">
          <Keyboard className="w-4 h-4" aria-hidden="true" />
          Keyboard:
          {[
            ["j / k", "next / previous"],
            ["Enter", "expand"],
            ["m", "mark read"],
            ["/", "search"],
            ["Esc", "close"],
          ].map(([k, d]) => (
            <span key={k} className="inline-flex items-center gap-1">
              <kbd className={cx("rounded border px-1.5 font-mono", t.kbd)}>{k}</kbd>
              {d}
            </span>
          ))}
        </p>
        <p>
          Summaries are automated and not investment advice. Verify against primary sources.{" "}
          <a href="./guide.html" target="_blank" rel="noopener noreferrer" className={cx("underline underline-offset-2", t.link, t.focus)}>
            Read the user guide
          </a>
          .
        </p>
        <p className="tabular-nums">
          All times ET (America/New_York). Feed schema v{SCHEMA_VERSION}. Watchlist version {watchlist.version}.
        </p>
      </footer>

      {/* New stories arrived in the background: offer them instead of moving the page under the reader */}
      {pending ? (
        <div className="fixed inset-x-0 top-3 md:top-32 z-30 flex justify-center px-3 pointer-events-none">
          <div role="status" className={cx("pointer-events-auto flex items-center gap-1 rounded-full border pl-1 pr-1 py-1 text-sm font-semibold shadow-lg", t.btnPrimary)}>
            <button type="button" onClick={showPending} className={cx("inline-flex items-center gap-1.5 rounded-full px-3 py-1", t.focus)}>
              <ArrowUp className="w-4 h-4" aria-hidden="true" />
              {pending.added} new {pending.added === 1 ? "story" : "stories"}: show
            </button>
            <button
              type="button"
              onClick={() => {
                dismissedGenRef.current = pending.feed.generated_at;
                setPending(null);
              }}
              aria-label="Dismiss: keep the current list" title="Dismiss" className={cx("rounded-full p-1 opacity-80 hover:opacity-100", t.focus)}>
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>
        </div>
      ) : null}

      {/* Toast */}
      <div aria-live="polite" className="fixed bottom-4 left-1/2 z-50 -translate-x-1/2 transform px-3 w-full max-w-md pointer-events-none">
        {toast ? (
          <div
            key={toast.id}
            className={cx(
              "pointer-events-auto flex items-start gap-2 rounded-lg border px-3 py-2 text-sm shadow-lg",
              BANNER_STYLES[theme][toast.tone === "warn" ? "warn" : toast.tone === "bad" ? "error" : "info"]
            )}
          >
            {toast.tone === "good" ? (
              <CheckCircle2 className="w-4 h-4 mt-0.5 flex-shrink-0" aria-hidden="true" />
            ) : toast.tone === "warn" ? (
              <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" aria-hidden="true" />
            ) : (
              <Info className="w-4 h-4 mt-0.5 flex-shrink-0" aria-hidden="true" />
            )}
            <span className="flex-1">{toast.message}</span>
            <button type="button" onClick={() => setToast(null)} className={cx("rounded", t.focus)} aria-label="Dismiss notification">
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>
        ) : null}
      </div>

      {drawerTicker ? (
        <TickerDrawer
          key={drawerTicker}
          ticker={drawerTicker}
          entry={drawerEntry}
          feedTicker={feedTickers[drawerTicker]}
          items={itemsByTicker[drawerTicker] || []}
          inBatch={missingFromBatch.indexOf(drawerTicker) < 0}
          template={watchlist.quartr_url_template}
          links={links[drawerTicker]}
          onSaveLink={saveLink}
          onClose={closeDrawer}
          t={t}
          theme={theme}
          readMap={readMap}
          onToggleRead={toggleRead}
          nowMs={nowMs}
        />
      ) : null}

      {watchlistOpen ? (
        <WatchlistModal
          watchlist={watchlist}
          feedVersion={feed ? feed.watchlist_version : ""}
          onSave={saveWatchlist}
          onClose={() => setWatchlistOpen(false)}
          onResetToDefault={resetWatchlist}
          t={t}
          theme={theme}
          nowMs={nowMs}
        />
      ) : null}
    </div>
  );
}
