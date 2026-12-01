# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""Import a small, real sample of mail from the local Mailspring database.

Read-only: the Mailspring database is opened with mode=ro and never written.
Output is mockups/shared/seed.local.js, which is gitignored because it holds
real mail (yours and your correspondents').

Run:  uv run tools/import_mailspring.py
"""

from __future__ import annotations

import json
import re
import sqlite3
import time
from html.parser import HTMLParser
from pathlib import Path

MAILSPRING_DIR = Path.home() / "Library" / "Application Support" / "Mailspring"
DB_PATH = MAILSPRING_DIR / "edgehill.db"
CONFIG_PATH = MAILSPRING_DIR / "config.json"
OUT_PATH = Path(__file__).resolve().parent.parent / "mockups" / "shared" / "seed.local.js"

MAX_THREADS_PER_ACCOUNT = 60
MIN_THREADS_PER_ACCOUNT = 10  # top up from non-inbox folders when the inbox is nearly empty
MAX_MESSAGES_PER_THREAD = 6
MAX_BODY_CHARS = 5000
UNTRIAGED_LARGE = 14  # newest N stay untriaged in a busy account
UNTRIAGED_SMALL = 4

SKIP_ROLES = {"sent", "drafts", "trash", "spam", "snoozed"}
SKIP_PATHS = {"DMARC", "Mailspring"}

BLOCK_TAGS = {
    "p", "div", "br", "tr", "li", "h1", "h2", "h3", "h4", "h5", "h6",
    "table", "ul", "ol", "section", "article", "header", "footer", "hr", "pre",
}
SKIP_TAGS = {"style", "script", "head", "title", "blockquote", "svg", "noscript"}
VOID_TAGS = {"br", "hr", "img", "meta", "link", "input", "area", "base", "col", "embed", "source", "track", "wbr"}
# Soft hyphens, zero-width and bidi control characters that marketing mail pads its preheaders with,
# plus the no-break space. Built from code points so no invisible character sits in this source file.
_INVISIBLE_CODEPOINTS = [
    0x00AD, 0x034F, 0x061C, 0x115F, 0x1160, 0x17B4, 0x17B5, 0x180E, 0xFEFF, 0x00A0,
    *range(0x200B, 0x2010), *range(0x202A, 0x202F), *range(0x2060, 0x2065),
]
INVISIBLE = re.compile("[" + "".join(map(chr, _INVISIBLE_CODEPOINTS)) + "]")
HIDDEN_STYLE = re.compile(r"display\s*:\s*none|visibility\s*:\s*hidden|max-height\s*:\s*0|font-size\s*:\s*0", re.IGNORECASE)
QUOTE_CLASS = re.compile(r"gmail_quote|gmail_extra|yahoo_quoted|moz-cite-prefix|protonmail_quote|OutlookMessageHeader", re.IGNORECASE)
QUOTE_LINE = re.compile(r"^(On .{5,120} wrote:|-----\s*Original Message\s*-----|From: .+)$", re.IGNORECASE)


class TextExtractor(HTMLParser):
    """HTML email body -> plain text, dropping styles, hidden preheaders and quoted replies."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self.stack: list[tuple[str, bool]] = []  # (tag, starts_a_skipped_region)
        self.skip_depth = 0

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in VOID_TAGS:
            if tag in BLOCK_TAGS and not self.skip_depth:
                self.parts.append("\n")
            return
        attr = {k: (v or "") for k, v in attrs}
        skips = (
            tag in SKIP_TAGS
            or bool(HIDDEN_STYLE.search(attr.get("style", "")))
            or bool(QUOTE_CLASS.search(attr.get("class", "")))
        )
        self.stack.append((tag, skips))
        if skips:
            self.skip_depth += 1
        elif tag in BLOCK_TAGS and not self.skip_depth:
            self.parts.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if tag in VOID_TAGS:
            return
        # Close back to the matching open tag; tolerate the unbalanced markup emails are full of.
        for i in range(len(self.stack) - 1, -1, -1):
            if self.stack[i][0] == tag:
                for _, skipped in self.stack[i:]:
                    if skipped:
                        self.skip_depth -= 1
                del self.stack[i:]
                break
        if tag in BLOCK_TAGS and not self.skip_depth:
            self.parts.append("\n")

    def handle_data(self, data: str) -> None:
        if not self.skip_depth:
            self.parts.append(data)


def html_to_text(html: str) -> str:
    parser = TextExtractor()
    parser.feed(html)
    parser.close()
    text = INVISIBLE.sub(" ", "".join(parser.parts))
    lines: list[str] = []
    for raw in text.split("\n"):
        line = re.sub(r"[ \t\r\f\v]+", " ", raw).strip()
        if QUOTE_LINE.match(line):
            break  # everything after is the quoted previous message
        if line.startswith(">"):
            continue
        lines.append(line)
    out: list[str] = []
    for line in lines:
        if line or (out and out[-1]):
            out.append(line)
    text = "\n".join(out).strip()
    if len(text) > MAX_BODY_CHARS:
        text = text[:MAX_BODY_CHARS].rsplit(" ", 1)[0] + " …"
    return text


GENERIC_MAILBOX_DOMAINS = {
    "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "yahoo.com",
    "yahoo.com.au", "icloud.com", "me.com", "bigpond.com", "proton.me", "protonmail.com",
}
SECOND_LEVEL = {"com", "co", "net", "org", "gov", "edu", "id"}


def display_name(name: str | None, email: str) -> str:
    """A human label for a sender whose display name is missing or is just their address."""
    name = (name or "").strip().strip('"')
    if name and "@" not in name and name != "-":
        return name
    local, _, domain = email.partition("@")
    if domain.lower() in GENERIC_MAILBOX_DOMAINS or not domain:
        return local
    labels = domain.lower().split(".")
    while len(labels) > 1 and (len(labels[-1]) <= 2 or labels[-1] in SECOND_LEVEL):
        labels.pop()
    return labels[-1].capitalize()


def person(entry: dict) -> dict:
    email = entry["email"]
    return {"name": display_name(entry.get("name"), email), "email": email}


RULES: list[tuple[str, re.Pattern[str]]] = [
    ("money", re.compile(r"invoice|statement|payment|paypal|\$\d|rent\b|receipt|merchant credit|refund|remittance", re.IGNORECASE)),
    ("do", re.compile(r"action required|verify|\bcase\b|caseid|resolution|migration|exceeded|attention|requirements|run failed|delivery attempted|lost parcel|missing", re.IGNORECASE)),
    ("read", re.compile(r"week in email|cashback|deals|newsletter|bfcm|black friday|cyber monday|digest|explor", re.IGNORECASE)),
    ("reply", re.compile(r"^re:|customer message|order #|fault|quote|not working|\?", re.IGNORECASE)),
]
# Most filed mail has no date; a few get one so the due-date UI has something real to show.
DUE_CYCLE = [None, 0, None, None, 2, None, None, -1, None, 5, None, None, 1, None, None, None, 8]


def classify(subject: str, sender_email: str) -> str:
    haystack = f"{subject} {sender_email}"
    for bucket, pattern in RULES:
        if pattern.search(haystack):
            return bucket
    return "keep"


def main() -> None:
    started = time.monotonic()
    config = json.loads(CONFIG_PATH.read_text())
    accounts_cfg = config["*"]["accounts"]
    db = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True)
    db.row_factory = sqlite3.Row

    accounts: list[dict] = []
    threads: list[dict] = []
    waiting: list[dict] = []
    unsynced_messages = 0
    unsynced_threads = 0

    for acct in accounts_cfg:
        aid, email = acct["id"], acct["emailAddress"]
        folders = db.execute("SELECT id, role, path FROM Folder WHERE accountId = ?", (aid,)).fetchall()
        if not folders:
            print(f"[skip] {email}: no synced folders")
            continue
        inbox_ids = [f["id"] for f in folders if f["role"] == "inbox"]
        other_ids = [
            f["id"] for f in folders
            if f["role"] not in SKIP_ROLES and f["role"] != "inbox" and f["path"] not in SKIP_PATHS
        ]

        def thread_ids(folder_ids: list[str], limit: int, exclude: set[str]) -> list[str]:
            if not folder_ids or limit <= 0:
                return []
            marks = ",".join("?" * len(folder_ids))
            rows = db.execute(
                f"SELECT id, MAX(lastMessageReceivedTimestamp) AS ts FROM ThreadCategory "
                f"WHERE value IN ({marks}) GROUP BY id ORDER BY ts DESC LIMIT ?",
                (*folder_ids, limit + len(exclude)),
            ).fetchall()
            return [r["id"] for r in rows if r["id"] not in exclude][:limit]

        chosen = thread_ids(inbox_ids, MAX_THREADS_PER_ACCOUNT, set())
        if len(chosen) < MIN_THREADS_PER_ACCOUNT:
            chosen += thread_ids(other_ids, MIN_THREADS_PER_ACCOUNT - len(chosen), set(chosen))
        print(f"[{email}] importing {len(chosen)} threads")

        account_threads: list[dict] = []
        for n, tid in enumerate(chosen, 1):
            trow = db.execute("SELECT subject, unread, data FROM Thread WHERE id = ?", (tid,)).fetchone()
            mrows = db.execute(
                "SELECT m.id, m.data, b.value AS body FROM Message m LEFT JOIN MessageBody b ON b.id = m.id "
                "WHERE m.threadId = ? AND m.draft = 0 ORDER BY m.date DESC LIMIT ?",
                (tid, MAX_MESSAGES_PER_THREAD),
            ).fetchall()
            if not mrows:
                continue
            messages: list[dict] = []
            attachments: list[str] = []
            for mrow in reversed(mrows):
                m = json.loads(mrow["data"])
                # Mailspring fetches bodies lazily and only writes `snippet` once a body has been
                # fetched, so most rows in the database legitimately have neither. There is nothing
                # to show for those, so they are left out rather than given invented text.
                if not m["from"] or "snippet" not in m:
                    unsynced_messages += 1
                    continue
                sender = person(m["from"][0])
                body = html_to_text(mrow["body"]) if mrow["body"] else ""
                attachments += [f["filename"] for f in m["files"] if f.get("filename")]
                messages.append({
                    "id": m["id"],
                    "from": sender,
                    "to": [person(p) for p in m["to"][:4]],
                    "date": m["date"] * 1000,
                    "mine": sender["email"].lower() == email.lower(),
                    "body": body or m["snippet"],
                    "snippet": m["snippet"],
                })
            if not messages:
                unsynced_threads += 1
                continue
            theirs = [m for m in messages if not m["mine"]]
            lead = theirs[-1] if theirs else messages[0]
            account_threads.append({
                "id": tid,
                "accountId": aid,
                "subject": trow["subject"] or "(no subject)",
                "from": lead["from"],
                "date": messages[-1]["date"],
                "unread": bool(trow["unread"]),
                "snippet": lead["snippet"],
                "attachments": attachments[:5],
                "messages": messages,
            })
            if n % 20 == 0:
                print(f"  {n}/{len(chosen)} threads, {time.monotonic() - started:.1f}s")

        account_threads.sort(key=lambda t: t["date"], reverse=True)
        keep_untriaged = UNTRIAGED_LARGE if len(account_threads) > 20 else UNTRIAGED_SMALL
        for i, t in enumerate(account_threads):
            if i < keep_untriaged:
                t["bucketId"], t["dueIn"] = None, None
                continue
            t["bucketId"] = classify(t["subject"], t["from"]["email"])
            due = DUE_CYCLE[i % len(DUE_CYCLE)]
            t["dueIn"] = due if t["bucketId"] in ("reply", "do", "money") else None

        # Waiting-on: one that has already arrived (front and centre on first load), one still pending.
        untriaged_people = [
            t for t in account_threads[:keep_untriaged]
            if t["unread"] and not re.search(r"no-?reply|donotreply|notification", t["from"]["email"], re.IGNORECASE)
        ]
        if untriaged_people:
            hit = untriaged_people[0]
            waiting.append({
                "accountId": aid, "who": hit["from"]["name"], "email": hit["from"]["email"],
                "note": hit["subject"], "arrivedThreadId": hit["id"],
            })
        replies = [t for t in account_threads[keep_untriaged:] if t["bucketId"] == "reply"]
        if replies:
            pending = replies[0]
            waiting.append({
                "accountId": aid, "who": pending["from"]["name"], "email": pending["from"]["email"],
                "note": pending["subject"], "arrivedThreadId": None,
            })

        accounts.append({"id": aid, "email": email, "name": acct["name"], "label": acct["label"]})
        threads += account_threads

    seed = {
        "kind": "local",
        "generatedAt": int(time.time() * 1000),
        "accounts": accounts,
        "buckets": [
            {"id": "reply", "name": "Reply"},
            {"id": "do", "name": "Do"},
            {"id": "money", "name": "Money"},
            {"id": "read", "name": "Read"},
            {"id": "keep", "name": "Keep"},
        ],
        "threads": threads,
        "waiting": waiting,
    }
    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(seed, ensure_ascii=False, separators=(",", ":")).replace("</", "<\\/")
    OUT_PATH.write_text(
        "// Real mail imported from Mailspring by tools/import_mailspring.py. Gitignored: never commit.\n"
        f"window.REEMAIL_SEED_LOCAL = {payload};\n"
    )
    print(
        f"wrote {OUT_PATH} ({OUT_PATH.stat().st_size / 1024:.0f} KB): "
        f"{len(accounts)} accounts, {len(threads)} threads, {len(waiting)} waiting, "
        f"{time.monotonic() - started:.1f}s"
    )
    print(f"left out {unsynced_messages} messages / {unsynced_threads} threads with no body synced locally")


if __name__ == "__main__":
    main()
