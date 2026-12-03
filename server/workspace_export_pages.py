"""Bounded offline HTML pages with JSON embedded as inert script data."""

import json
import re
from dataclasses import dataclass
from pathlib import Path


HTML_PAGE_BYTE_LIMIT = 2 * 1024 * 1024
PAGE_NAME_RE = re.compile(r"chat-\d{4}-(?:0[1-9]|1[0-2])-\d{3,}\.html", re.ASCII)
_SCRIPT_ESCAPES = str.maketrans({"<": r"\u003c", ">": r"\u003e", "&": r"\u0026",
                               "\u2028": r"\u2028", "\u2029": r"\u2029"})


def inert_json(value):
    """Encode JSON without allowing its contents to end a script element."""
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).translate(_SCRIPT_ESCAPES)


@dataclass(frozen=True)
class OfflineHtmlPage:
    name: str
    month: str
    first_day: str | None
    last_day: str | None
    count: int
    number: int


class OfflineHtmlPages:
    """Buffer one page of chronological messages and write its links when it ends."""

    def __init__(self, folder, *, title, scope, write_page, write_catalog, byte_limit=HTML_PAGE_BYTE_LIMIT):
        self.folder = Path(folder)
        self.title = title
        self.scope = scope
        self.byte_limit = byte_limit
        self.write_page = write_page
        self.write_catalog = write_catalog
        self._pages: list[OfflineHtmlPage] = []
        self._day_pages: dict[str, str] = {}
        self._start_page("", 1)

    @staticmethod
    def _page_name(month, number):
        return f"chat-{month}-{number:03d}.html"

    def _start_page(self, month, number):
        self._month = month
        self._number = number
        self._rows: list[str] = []
        self._days: list[list[str | int]] = []
        self._previous_stamp = None
        self._body_bytes = 2  # The brackets around the row array.

    def _write_current(self, *, following=None, standalone=False):
        name = "index.html" if standalone else self._page_name(self._month, self._number)
        first_day = self._days[0][0] if self._days else None
        last_day = self._days[-1][0] if self._days else None
        page = OfflineHtmlPage(name, self._month, first_day, last_day, len(self._rows), self._number)
        with (self.folder / name).open("x", encoding="utf-8", newline="\n") as stream:
            self.write_page(stream, title=self.title, scope=self.scope, page=page,
                            rows=self._rows, days=self._days,
                            previous=self._pages[-1].name if self._pages else None,
                            following=following, directory=None if standalone else "index.html")
        self._pages.append(page)
        for day, _ in self._days:
            self._day_pages.setdefault(day, name)

    def _next_page(self, month):
        number = self._number + 1 if month == self._month else 1
        self._write_current(following=self._page_name(month, number))
        self._start_page(month, number)

    def append(self, stamp, render):
        day = stamp.date().isoformat()
        month = day[:7]
        if self._rows and month != self._month:
            self._next_page(month)
        elif not self._rows:
            self._month = month

        encoded = inert_json(render(self._previous_stamp))
        size = len(encoded.encode("utf-8"))
        if self._rows and self._body_bytes + 1 + size > self.byte_limit:
            self._next_page(month)
            # A page beginning mid-day still needs its own visible date marker.
            encoded = inert_json(render(None))
            size = len(encoded.encode("utf-8"))

        if not self._days or self._days[-1][0] != day:
            self._days.append([day, len(self._rows)])
        self._body_bytes += size + bool(self._rows)
        self._rows.append(encoded)
        self._previous_stamp = stamp

    def finish(self):
        if not self._pages:
            self._write_current(standalone=True)
        else:
            self._write_current()
            with (self.folder / "index.html").open("x", encoding="utf-8", newline="\n") as stream:
                days = [[day, filename] for day, filename in self._day_pages.items()]
                self.write_catalog(stream, title=self.title, scope=self.scope, pages=self._pages,
                                   days=days, count=sum(page.count for page in self._pages))
        self._rows.clear()
        return "index.html"
