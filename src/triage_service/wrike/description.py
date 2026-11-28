"""Parsing della descrizione HTML di una task Wrike in sezioni (spec §5.2b).

Un titolo è una riga in grassetto o un titolo HTML, oppure una riga semplice il cui
testo coincide con un titolo atteso: i PO non sempre mettono il grassetto.

Il testo è dato, mai istruzione: qui si estrae solo struttura, senza interpretare nulla.
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from html.parser import HTMLParser
from typing import Literal

_BLOCK_TAGS = {"p", "div", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6", "table", "tr", "blockquote"}
_HEADINGS = {"h1", "h2", "h3", "h4", "h5", "h6"}
_BOLD = {"b", "strong"}
_SKIP = {"script", "style"}
_SPACES = re.compile(r"\s+")


@dataclass(frozen=True)
class Block:
    kind: Literal["line", "item"]
    text: str


@dataclass(frozen=True)
class Section:
    blocks: tuple[Block, ...]

    def text(self) -> str:
        return "\n".join(b.text for b in self.blocks)

    def items(self) -> list[str]:
        return [b.text for b in self.blocks if b.kind == "item"]


@dataclass
class ParsedDescription:
    sections: dict[str, Section] = field(default_factory=dict)
    duplicates: list[str] = field(default_factory=list)


def _clean(text: str) -> str:
    return _SPACES.sub(" ", text.replace("\xa0", " ")).strip()


def _title_key(text: str) -> str:
    return _clean(text).casefold().rstrip(":").strip()


@dataclass
class _RawBlock:
    kind: Literal["line", "item"]
    segments: list[tuple[str, bool]]  # (testo, in grassetto o in un titolo HTML)

    @property
    def text(self) -> str:
        return _clean("".join(s for s, _ in self.segments))

    @property
    def is_title(self) -> bool:
        if self.kind != "line":
            return False
        visible = [(s, bold) for s, bold in self.segments if s.strip()]
        if visible and not visible[-1][1] and visible[-1][0].strip() == ":":
            visible = visible[:-1]  # "<b>Contesto</b>:": i due punti finali fuori dal grassetto
        return bool(visible) and all(bold for _, bold in visible)


class _Splitter(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.blocks: list[_RawBlock] = []
        self._segments: list[tuple[str, bool]] = []
        self._li = 0  # profondità degli elementi di lista aperti
        self._bold = 0
        self._heading = 0
        self._skip = 0
        self._links: list[tuple[str | None, int]] = []  # (href, indice del primo segmento)

    def _flush(self) -> None:
        block = _RawBlock("item" if self._li else "line", self._segments)
        if block.text:
            self.blocks.append(block)
        self._segments = []

    def _break(self) -> None:
        """Fine riga: dentro un elemento di lista `<p>`, `<div>` e `<br>` non lo spezzano."""
        if self._li:
            self._segments.append((" ", self._styled))
        else:
            self._flush()

    def handle_starttag(self, tag, attrs):
        if tag in _SKIP:
            self._skip += 1
        elif tag in ("ul", "ol"):
            self._flush()
        elif tag == "br" or tag in _BLOCK_TAGS:
            self._break()
            if tag in _HEADINGS:
                self._heading += 1
        elif tag == "li":
            self._flush()
            self._li += 1
        elif tag in _BOLD:
            self._bold += 1
        elif tag == "a":
            self._links.append((dict(attrs).get("href"), len(self._segments)))

    def handle_startendtag(self, tag, attrs):
        if tag == "br":
            self._break()

    def handle_endtag(self, tag):
        if tag in _SKIP:
            self._skip = max(0, self._skip - 1)
        elif tag in ("ul", "ol"):
            self._flush()
        elif tag in _BLOCK_TAGS:
            self._break()
            if tag in _HEADINGS:
                self._heading = max(0, self._heading - 1)
        elif tag == "li":
            self._flush()
            self._li = max(0, self._li - 1)
        elif tag in _BOLD:
            self._bold = max(0, self._bold - 1)
        elif tag == "a" and self._links:
            href, start = self._links.pop()
            label = _clean("".join(s for s, _ in self._segments[start:]))
            if href and _clean(href) != label:
                self._segments.append((f" ({_clean(href)})", self._styled))

    @property
    def _styled(self) -> bool:
        return self._bold > 0 or self._heading > 0

    def handle_data(self, data):
        if not self._skip:
            self._segments.append((data, self._styled))

    def close(self):
        super().close()
        self._flush()


def parse_description(html: str, titles: Mapping[str, str]) -> ParsedDescription:
    """`titles`: chiave della sezione → titolo atteso (dalla mappatura del tracker)."""
    by_title = {_title_key(t): key for key, t in titles.items()}
    splitter = _Splitter()
    splitter.feed(html or "")
    splitter.close()

    result = ParsedDescription()
    collected: dict[str, list[Block]] = {}
    current: list[Block] | None = None  # None: fuori da una sezione riconosciuta
    for raw in splitter.blocks:
        # titolo: riga in grassetto o titolo HTML (se non previsto chiude la sezione),
        # oppure riga semplice il cui testo è esattamente un titolo atteso
        expected = raw.kind == "line" and _title_key(raw.text) in by_title
        if raw.is_title or expected:
            key = by_title.get(_title_key(raw.text))
            if key is None:
                current = None
            elif key in collected:
                if key not in result.duplicates:
                    result.duplicates.append(key)
                current = None  # vale la prima occorrenza
            else:
                current = collected[key] = []
            continue
        if current is not None:
            current.append(Block(raw.kind, raw.text))
    result.sections = {k: Section(tuple(v)) for k, v in collected.items()}
    return result
