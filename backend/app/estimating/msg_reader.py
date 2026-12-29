"""
Read an Outlook .msg file (a saved or dragged-out Outlook email) without Outlook.

A .msg is an OLE compound file: each property is a stream named
__substg1.0_<property id><type>, attachments and forwarded emails are storages.
Only what an RFQ needs is read here: headers, the body and the attachments.
Anything unreadable raises, and the caller reports "couldn't read the file".
"""
from __future__ import annotations

import io
import re
import struct
from datetime import datetime, timedelta, timezone
from html import unescape

_ATTACH = "__attach_version1.0_"
_RECIP = "__recip_version1.0_"
MAX_ATTACHMENTS = 60


def html_text(s: str) -> str:
    """Plain text from an HTML body, keeping line breaks and table cells apart."""
    s = re.sub(r"(?is)<(script|style|head|title)\b.*?</\1>", " ", s)
    s = re.sub(r"(?is)<!--.*?-->", " ", s)
    s = re.sub(r"(?i)<li\b[^>]*>", "\n• ", s)
    s = re.sub(r"(?i)</t[dh]>", "\t", s)
    s = re.sub(r"(?i)<br\s*/?>|</(p|div|tr|li|h[1-6]|table|ul|ol)>", "\n", s)
    s = unescape(re.sub(r"<[^>]+>", "", s)).replace("\xa0", " ")
    s = re.sub(r"[ \r]+", " ", s)
    return re.sub(r"\n\s*\n\s*\n+", "\n\n", s).strip()


def _lzfu(data: bytes) -> bytes:
    """Compressed RTF (MS-OXRTFCP), used when Outlook stored no text or HTML body."""
    prebuf = (b"{\\rtf1\\ansi\\mac\\deff0\\deftab720{\\fonttbl;}{\\f0\\fnil \\froman \\fswiss "
              b"\\fmodern \\fscript \\fdecor MS Sans SerifSymbolArialTimes New RomanCourier"
              b"{\\colortbl\\red0\\green0\\blue0\r\n\\par \\pard\\plain\\f0\\fs20\\b\\i\\u\\tab\\tx")
    comp_size, raw_size, magic, _crc = struct.unpack("<IIII", data[:16])
    if magic == 0x414C454D:                       # "MELA": stored uncompressed
        return data[16:16 + raw_size]
    buf = bytearray(4096)
    buf[:len(prebuf)] = prebuf
    w, out, i, end = len(prebuf), bytearray(), 16, min(len(data), comp_size + 4)
    while i < end:
        flags = data[i]
        i += 1
        for bit in range(8):
            if i >= end:
                break
            if flags >> bit & 1:
                if i + 1 >= end:
                    return bytes(out)
                ref = data[i] << 8 | data[i + 1]
                i += 2
                off, ln = ref >> 4, (ref & 15) + 2
                if off == w:
                    return bytes(out)
                for k in range(ln):
                    ch = buf[(off + k) & 4095]
                    out.append(ch)
                    buf[w] = ch
                    w = (w + 1) & 4095
            else:
                ch = data[i]
                i += 1
                out.append(ch)
                buf[w] = ch
                w = (w + 1) & 4095
    return bytes(out)


def _rtf_text(rtf: bytes) -> str:
    s = rtf.decode("cp1252", "replace")
    if "\\fromhtml" in s:                         # HTML wrapped in RTF: unwrap the tags
        s = re.sub(r"\\\*\\htmltag\d* ?", "", s)
        s = re.sub(r"\\htmlrtf\b.*?\\htmlrtf0 ?", "", s, flags=re.S)
    s = re.sub(r"\{\\(?:fonttbl|colortbl|stylesheet|info)\b(?:[^{}]|\{[^{}]*\})*\}", "", s)
    s = re.sub(r"\\'([0-9a-fA-F]{2})", lambda m: bytes([int(m[1], 16)]).decode("cp1252", "replace"), s)
    s = re.sub(r"\\u(-?\d+) ?\??", lambda m: chr(int(m[1]) % 65536), s)
    s = re.sub(r"\\(par|line)\b ?", "\n", s)
    s = re.sub(r"\\tab\b ?", "\t", s)
    s = re.sub(r"\\[a-zA-Z]+-?\d* ?", "", s)
    s = re.sub(r"\\([{}\\])", lambda m: {"{": "\x01", "}": "\x02", "\\": "\x03"}[m[1]], s)
    s = re.sub(r"[{}]", "", s).translate({1: "{", 2: "}", 3: "\\"})
    return html_text(s) if "<" in s and ">" in s else s.strip()


class _Node:
    """One message: the file itself, or a forwarded email stored inside it."""

    def __init__(self, ole, path):
        self.ole, self.path = ole, path
        self.streams, self.stores = {}, set()
        depth = len(path)
        for entry in ole.listdir(streams=True, storages=False):
            if [p.lower() for p in entry[:depth]] != [p.lower() for p in path] or len(entry) <= depth:
                continue
            if len(entry) == depth + 1:
                self.streams[entry[depth].lower()] = entry
            else:
                self.stores.add(entry[depth])

    def raw(self, prop: str, typ: str):
        e = self.streams.get(f"__substg1.0_{prop}{typ}".lower())
        return self.ole.openstream(e).read() if e else None

    def text(self, prop: str) -> str:
        b = self.raw(prop, "001F")
        if b is not None:
            return b.decode("utf-16-le", "replace").rstrip("\x00")
        b = self.raw(prop, "001E")
        return b.decode("cp1252", "replace").rstrip("\x00") if b is not None else ""

    def fixed(self, prop_id: int, header: int):
        """8-byte value from the fixed-size property table, or None."""
        e = self.streams.get("__properties_version1.0")
        if not e:
            return None
        b = self.ole.openstream(e).read()
        for i in range(header, len(b) - 15, 16):
            tag = struct.unpack_from("<I", b, i)[0]
            if tag >> 16 == prop_id:
                return b[i + 8:i + 16]
        return None

    def child(self, name):
        return _Node(self.ole, self.path + [name])


def _body(n: _Node) -> str:
    html = n.raw("1013", "0102")
    if html:
        m = re.search(rb"charset=[\"']?([\w-]+)", html[:3000], re.I)
        for enc in ([m[1].decode()] if m else []) + ["utf-8", "cp1252"]:
            try:
                t = html_text(html.decode(enc))
                break
            except (LookupError, UnicodeDecodeError):
                t = ""
        if t:
            return t
    t = html_text(n.text("1013")) if n.text("1013") else ""
    if t:
        return t
    t = n.text("1000").replace("\r\n", "\n").strip()
    if t:
        return re.sub(r"\n\s*\n\s*\n+", "\n\n", t)
    rtf = n.raw("1009", "0102")
    return _rtf_text(_lzfu(rtf)) if rtf else ""


def _when(n: _Node, header: int) -> str:
    for prop in (0x0039, 0x0E06):                 # sent, then received
        b = n.fixed(prop, header)
        if b:
            ticks = struct.unpack("<Q", b)[0]
            if ticks:
                try:
                    return (datetime(1601, 1, 1, tzinfo=timezone.utc) + timedelta(microseconds=ticks // 10)
                            ).strftime("%Y-%m-%d %H:%M UTC")
                except OverflowError:
                    pass
    return ""


def _parse(n: _Node, top: bool, depth: int) -> dict:
    header = 32 if top else 24
    sender = n.text("0C1A")
    addr = n.text("5D01") or n.text("5D02") or n.text("0C1F")
    if addr and "@" in addr and addr.lower() not in sender.lower():
        sender = f"{sender} <{addr}>".strip()
    out = {"from": sender, "to": n.text("0E04"), "cc": n.text("0E03"), "date": _when(n, header),
           "subject": n.text("0037"), "body": _body(n), "attachments": []}
    for name in sorted(s for s in n.stores if s.lower().startswith(_ATTACH))[:MAX_ATTACHMENTS]:
        a = n.child(name)
        fn = a.text("3707") or a.text("3704") or a.text("3001") or "attachment"
        inner = next((s for s in a.stores if s.lower() == "__substg1.0_3701000d"), None)
        if inner:                                  # an email attached to the email
            if depth < 2:
                out["attachments"].append({"name": fn, "message": _parse(a.child(inner), False, depth + 1)})
            continue
        data = a.raw("3701", "0102")
        if not data:
            continue
        hidden = a.fixed(0x7FFE, 8)
        out["attachments"].append({
            "name": fn, "data": data,
            # Pictures shown inside the body: signature logos, but also pasted screenshots.
            "inline": bool(a.text("3712")) or bool(hidden and hidden[0]),
        })
    return out


def parse_msg(data: bytes) -> dict:
    import olefile
    with olefile.OleFileIO(io.BytesIO(data)) as ole:
        return _parse(_Node(ole, []), True, 0)
