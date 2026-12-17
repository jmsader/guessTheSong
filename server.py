#!/usr/bin/env python3
"""Guess That Song - local game server.

Scans configured music folders for audio files, parses embedded tags
(title/artist/album/genre) and cover art, and serves the game UI + audio.

Usage:
    python3 server.py [music_dir ...] [--port 8765]

If no dirs are given, reads library.json ({"music_dirs": [...]}) next to this
file, falling back to ~/Music.
"""

import http.server
import json
import os
import re
import struct
import sys
import threading
import urllib.parse
import urllib.request
from pathlib import Path

PORT_DEFAULT = 8765
# File extensions the scanner picks up; everything else is ignored.
AUDIO_EXTS = {".mp3", ".m4a", ".aac", ".flac", ".wav", ".aiff", ".aif"}
PROJECT_DIR = Path(__file__).resolve().parent
STATIC_DIR = PROJECT_DIR / "static"       # index.html, app.js, style.css
# Folders picked in the browser land here (the browser can't reveal absolute
# paths, so uploaded audio is copied into this managed library instead).
UPLOAD_DIR = Path.home() / "Music" / "GuessTheSong"
COVER_CACHE_DIR = PROJECT_DIR / ".cover_cache"  # downloaded/embedded art cache

# ---------------------------------------------------------------- config ----

def load_music_dirs(argv):
    """Resolve music folders and port from CLI args.

    Priority: positional args > library.json ("music_dirs") > ~/Music.
    Returns (list_of_absolute_dirs, port).
    """
    port = PORT_DEFAULT
    dirs = []
    skip_next = False
    for i, a in enumerate(argv):
        if skip_next:
            skip_next = False
            continue
        if a == "--port" and i + 1 < len(argv):
            try:
                port = int(argv[i + 1])
            except ValueError:
                pass  # non-numeric port: keep the default
            skip_next = True  # don't treat the port number as a directory
            continue
        if not a.startswith("--"):
            dirs.append(a)
    if not dirs:  # fall back to the on-disk config file
        cfg = PROJECT_DIR / "library.json"
        if cfg.exists():
            try:
                dirs = json.loads(cfg.read_text()).get("music_dirs", [])
            except Exception:
                dirs = []  # malformed config: treat as empty
    if not dirs:
        dirs = [str(Path.home() / "Music")]
    return [os.path.expanduser(d) for d in dirs], port

MUSIC_DIRS, PORT = load_music_dirs(sys.argv[1:])

# ------------------------------------------------------------ tag parsing ---

def _decode_text(enc_byte, data):
    """Decode an ID3 text frame body using its encoding byte.

    0 = Latin-1, 1 = UTF-16 (with BOM), 2 = UTF-16 BE, 3 = UTF-8.
    """
    try:
        if enc_byte == 0:
            return data.decode("latin-1").strip("\x00").strip()
        if enc_byte in (1, 2):
            return data.decode("utf-16").strip("\x00").strip()
        return data.decode("utf-8", "replace").strip("\x00").strip()
    except Exception:
        return ""


def parse_mp3(path):
    """Minimal ID3v2 (2.2/2.3/2.4) + ID3v1 parser.

    Extracts title/artist/album/genre text frames and embedded APIC/PIC
    cover art (returned under the private "_cover" key as raw bytes).
    Never raises: any parse failure just yields fewer tags.
    """
    meta = {}
    try:
        with open(path, "rb") as f:
            head = f.read(10)
            if head[:3] == b"ID3":
                major = head[3]
                # synchsafe integer: each byte contributes only 7 bits
                size = (head[6] & 0x7F) << 21 | (head[7] & 0x7F) << 14 \
                    | (head[8] & 0x7F) << 7 | (head[9] & 0x7F)
                tag = f.read(min(size, 20 * 1024 * 1024))  # cap at 20 MB
            else:
                tag = b""

            pos = 0
            if major == 2:  # ID3v2.2: 3-char frame IDs, 3-byte sizes
                ids = {b"TT2": "title", b"TP1": "artist", b"TAL": "album", b"TCO": "genre"}
                while pos + 6 <= len(tag):
                    fid = tag[pos:pos + 3]
                    fsz = int.from_bytes(tag[pos + 3:pos + 6], "big")
                    body = tag[pos + 6:pos + 6 + fsz]
                    if fid in ids and body:
                        meta[ids[fid]] = _decode_text(body[0], body[1:])
                    pos += 6 + fsz
            elif major in (3, 4):  # ID3v2.3/2.4: 4-char frame IDs, 10-byte headers
                ids = {b"TIT2": "title", b"TPE1": "artist", b"TALB": "album",
                       b"TCON": "genre"}
                while pos + 10 <= len(tag):
                    fid = tag[pos:pos + 4]
                    if not re.fullmatch(rb"[A-Z0-9]{4}", fid or b""):
                        break  # padding or corrupt frame — stop
                    if major == 4:  # v2.4 uses synchsafe sizes, v2.3 plain big-endian
                        fsz = (tag[pos + 4] & 0x7F) << 21 | (tag[pos + 5] & 0x7F) << 14 \
                            | (tag[pos + 6] & 0x7F) << 7 | (tag[pos + 7] & 0x7F)
                    else:
                        fsz = int.from_bytes(tag[pos + 4:pos + 8], "big")
                    body = tag[pos + 10:pos + 10 + fsz]
                    if fid in ids and body:
                        meta[ids[fid]] = _decode_text(body[0], body[1:])
                    elif fid == b"APIC" and body:
                        # APIC layout: [encoding][MIME text \0][description text \0][image bytes]
                        # Text terminators are 1 byte (enc 0/3) or 2 bytes (enc 1/2).
                        enc = body[0]
                        if enc in (1, 2):
                            i = 1
                            while i + 1 < len(body) and body[i:i + 2] != b"\x00\x00":
                                i += 2
                            mime_end = i
                        else:
                            mime_end = body.find(b"\x00", 1)
                        if mime_end > 0:
                            rest = body[mime_end + 1:]  # everything after the MIME string
                            # skip the description text to reach the image bytes
                            if enc in (1, 2):
                                j = 0
                                while j + 1 < len(rest) and rest[j:j + 2] != b"\x00\x00":
                                    j += 2
                                img = rest[j + 2:]
                            else:
                                j = rest.find(b"\x00")
                                img = rest[j + 1:] if j >= 0 else b""
                            if len(img) > 100:  # ignore tiny/blank images
                                meta["_cover"] = img
                    pos += 10 + fsz

            # ID3v1 fallback: fixed-layout 128-byte tag at end of file,
            # only used for fields the v2 tag didn't provide.
            f.seek(-128, os.SEEK_END)
            tail = f.read()
            if tail[:3] == b"TAG":
                meta.setdefault("title", tail[3:33].split(b"\x00")[0].decode("latin-1").strip())
                meta.setdefault("artist", tail[33:63].split(b"\x00")[0].decode("latin-1").strip())
                meta.setdefault("album", tail[63:93].split(b"\x00")[0].decode("latin-1").strip())
    except Exception:
        pass
    return {k: v for k, v in meta.items() if v}


def _walk_atoms(data, offset, end, depth=0):
    """Iterate MP4 atoms in data[offset:end].

    Yields (atom_type, payload_start, payload_end). Handles the three size
    encodings: normal 32-bit, 64-bit extended (size==1), and
    to-end-of-file (size==0). Bails out on malformed lengths.
    """
    pos = offset
    while pos + 8 <= end and depth < 12:
        sz = int.from_bytes(data[pos:pos + 4], "big")
        atype = data[pos + 4:pos + 8]
        hdr = 8
        if sz == 1:  # 64-bit largesize follows the header
            if pos + 16 > end:
                break
            sz = int.from_bytes(data[pos + 8:pos + 16], "big")
            hdr = 16
        elif sz == 0:
            sz = end - pos
        if sz < hdr or pos + sz > end:
            break
        yield atype, pos + hdr, pos + sz
        pos += sz


def parse_m4a(path):
    """Parse MP4/M4A metadata from the moov → udta → meta → ilst chain.

    Reads ©nam/©ART/©alb/©gen text atoms and covr image data. Loads the whole
    file into memory (fine for typical track sizes) since moov may sit at
    either end of the file.
    """
    meta = {}
    try:
        with open(path, "rb") as f:
            data = f.read()

            def parse_ilst(s, e):
                """Extract tags from an ilst atom's child entries."""
                out = {}
                names = {b"\xa9nam": "title", b"\xa9ART": "artist", b"\xa9alb": "album",
                         b"\xa9gen": "genre"}
                for atype, as_, ae in _walk_atoms(data, s, e):
                    key = None
                    if atype in names:
                        key = names[atype]
                    elif atype == b"covr":
                        key = "_cover"
                    if not key:
                        continue
                    for t5, ds, de in _walk_atoms(data, as_, ae):
                        if t5 == b"data" and de - ds > 4:
                            # data payload = [1 reserved byte][3 flag bytes][value]
                            payload = data[ds + 4:de]
                            if key == "_cover":
                                if len(payload) > 100:
                                    out["_cover"] = payload
                            else:
                                txt = payload.decode("utf-8", "replace").strip()
                                if txt:
                                    out[key] = txt
                return out

            meta = {}
            # Depth-first search from the top level down to any ilst atom.
            for atype, s, e in _walk_atoms(data, 0, len(data)):
                if atype != b"moov":
                    continue
                stack = [(s, e)]
                while stack:
                    cs, ce = stack.pop()
                    for t2, s2, e2 in _walk_atoms(data, cs, ce):
                        if t2 == b"ilst":
                            meta = parse_ilst(s2, e2)
                        elif t2 in (b"udta", b"moov"):
                            stack.append((s2, e2))
                        elif t2 == b"meta":
                            stack.append((s2 + 4, e2))
                break
    except Exception:
        pass
    return meta


def parse_flac(path):
    """Parse FLAC metadata blocks: VORBIS_COMMENT (tags) and PICTURE (cover).

    FLAC stores metadata as a chain of length-prefixed blocks after the
    'fLaC' magic; we only care about block types 4 and 6.
    """
    meta = {}
    try:
        with open(path, "rb") as f:
            if f.read(4) != b"fLaC":
                return meta
            while True:
                hdr = f.read(4)
                if len(hdr) < 4:
                    break
                last = bool(hdr[0] & 0x80)
                btype = hdr[0] & 0x7F
                blen = int.from_bytes(hdr[1:4], "big")
                body = f.read(blen)
                if btype == 4:  # VORBIS_COMMENT: vendor string + KEY=VALUE pairs
                    pos = 0
                    vlen = int.from_bytes(body[pos:pos + 4], "little"); pos += 4 + vlen
                    n = int.from_bytes(body[pos:pos + 4], "little"); pos += 4
                    for _ in range(n):
                        clen = int.from_bytes(body[pos:pos + 4], "little"); pos += 4
                        comment = body[pos:pos + clen].decode("utf-8", "replace"); pos += clen
                        if "=" in comment:
                            k, v = comment.split("=", 1)
                            k = k.upper()
                            if k == "TITLE": meta["title"] = v
                            elif k == "ARTIST": meta["artist"] = v
                            elif k == "ALBUM": meta["album"] = v
                            elif k == "GENRE": meta["genre"] = v
                elif btype == 6 and body:  # PICTURE block with embedded image
                    pos = 4 + int.from_bytes(body[0:4], "big")  # picture type + mime length
                    pos += int.from_bytes(body[pos:pos + 4], "big")  # description len
                    pos += 4 * 4 + 4  # w,h,depth,colors
                    dlen = int.from_bytes(body[pos:pos + 4], "little"); pos += 4
                    if len(body) - pos > 100:
                        meta["_cover"] = body[pos:pos + dlen]
                if last:
                    break
    except Exception:
        pass
    return meta


def filename_fallback(path):
    """Guess artist/title from the filename when tags are missing.

    'Artist - Title.mp3' splits into artist + title; anything else becomes
    just a title (the whole cleaned-up stem).
    """
    stem = Path(path).stem.replace("_", " ").strip()
    m = re.match(r"^(.+?)\s*[-–]\s*(.+)$", stem)
    if m:
        return {"artist": m.group(1).strip(), "title": m.group(2).strip()}
    return {"title": stem}


def parse_tags(path):
    """Dispatch to the right format parser, then fill gaps from the filename."""
    ext = Path(path).suffix.lower()
    meta = {}
    try:
        if ext == ".mp3":
            meta = parse_mp3(path)
        elif ext in (".m4a", ".aac"):
            meta = parse_m4a(path)
        elif ext == ".flac":
            meta = parse_flac(path)
    except Exception:
        pass
    fb = filename_fallback(path)
    meta.setdefault("title", fb.get("title", ""))
    if not meta.get("artist"):
        meta["artist"] = fb.get("artist", "Unknown Artist")
    return meta

# ------------------------------------------------------------- library ------

class Library:
    """Scans music dirs for audio files and caches their parsed metadata.

    Track IDs are short MD5 hashes of the absolute path, so they're stable
    across rescans as long as the file doesn't move. Tag parsing is cached
    per (mtime, size) so repeated scans of an unchanged library are cheap.
    """

    def __init__(self, dirs):
        self.dirs = [d for d in dirs if os.path.isdir(d)]
        self.tracks = {}          # id -> track dict
        self.id_to_path = {}      # id -> absolute path
        self._cache = {}          # path -> ((mtime, size), meta)
        self.lock = threading.Lock()

    def scan_full(self):
        """Walk all music dirs and return the full track list (JSON-ready)."""
        import hashlib
        tracks = {}
        paths = {}
        for d in self.dirs:
            for root, _dirs, files in os.walk(d):
                # skip hidden directories entirely (e.g. .cover_cache)
                if any(part.startswith(".") for part in Path(root).parts):
                    continue
                for name in files:
                    ext = Path(name).suffix.lower()
                    if ext not in AUDIO_EXTS or name.startswith("."):
                        continue
                    path = os.path.join(root, name)
                    try:
                        st = os.stat(path)
                    except OSError:
                        continue
                    key = (st.st_mtime, st.st_size)
                    with self.lock:
                        cached = self._cache.get(path)
                        if cached and cached[0] == key:
                            meta = cached[1]
                        else:
                            meta = parse_tags(path)
                            self._cache[path] = (key, meta)
                    tid = hashlib.md5(path.encode()).hexdigest()[:16]
                    tracks[tid] = {
                        "id": tid,
                        "title": meta.get("title") or Path(name).stem,
                        "artist": meta.get("artist", "Unknown Artist"),
                        "album": meta.get("album", ""),
                        "genre": meta.get("genre", "") or "Unknown",
                        "has_cover": "_cover" in meta,
                    }
                    paths[tid] = path
        with self.lock:
            self.tracks = tracks
            self._paths = paths
            self.id_to_path = dict(paths)
        return list(tracks.values())

    def get_cover(self, tid):
        """Return (bytes, content_type) for a track's cover art, or None.

        Resolution order: disk cache → embedded art in the audio file →
        iTunes Search API lookup. Successful results are written to the
        disk cache so repeat views need no parsing or network access.
        """
        COVER_CACHE_DIR.mkdir(exist_ok=True)
        cached_file = COVER_CACHE_DIR / f"{tid}.img"
        if cached_file.exists():
            data = cached_file.read_bytes()
            return data, _sniff_image_type(data)

        path = self.id_to_path.get(tid)
        meta = {}
        if path:
            ext = Path(path).suffix.lower()
            try:
                if ext == ".mp3":
                    meta = parse_mp3(path)
                elif ext in (".m4a", ".aac"):
                    meta = parse_m4a(path)
                elif ext == ".flac":
                    meta = parse_flac(path)
            except Exception:
                pass
        if "_cover" in meta:
            data = meta["_cover"]
            cached_file.write_bytes(data)
            return data, _sniff_image_type(data)

        # No embedded art — try the public iTunes Search API (needs internet).
        track = self.tracks.get(tid)
        if not track:
            return None
        term = urllib.parse.quote(f"{track['artist']} {track['title']}")
        try:
            req = urllib.request.Request(
                f"https://itunes.apple.com/search?term={term}&entity=song&limit=5",
                headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=8) as r:
                results = json.loads(r.read()).get("results", [])
        except Exception:
            return None
        # Pick the search result that best matches our artist + title.
        import difflib
        best, best_score = None, 0.0
        want_t = track["title"].lower()
        want_a = track["artist"].lower()
        for res in results:
            score = difflib.SequenceMatcher(
                None, f"{res.get('trackName','').lower()} {res.get('artistName','').lower()}",
                f"{want_t} {want_a}").ratio()
            if score > best_score:
                best, best_score = res, score
        if not best or best_score < 0.5 or not best.get("artworkUrl100"):
            return None  # nothing close enough — show the placeholder instead
        art_url = re.sub(r"\d+x\d+bb", "400x400bb", best["artworkUrl100"])  # upscale
        try:
            req = urllib.request.Request(art_url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=8) as r:
                data = r.read()
            cached_file.write_bytes(data)
            return data, _sniff_image_type(data)
        except Exception:
            return None


def _sniff_image_type(data):
    """Detect image MIME type from magic bytes (covers are JPEG/PNG/WEBP/TIFF)."""
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data[:4] in (b"II*\x00", b"MM\x00*"):
        return "image/tiff"
    return "image/jpeg"

LIBRARY = Library(MUSIC_DIRS)

# --------------------------------------------------------------- server -----

class Handler(http.server.SimpleHTTPRequestHandler):
    """Routes:
        GET  /api/library     → JSON track list (rescans with per-file cache)
        POST /api/library/dirs→ link a new music folder (updates library.json,
                                rescans immediately — no server restart needed)
        POST /api/library/upload→ receive one uploaded audio file (from the
                                browser's native folder picker) into UPLOAD_DIR
        /audio/<id>           → audio file, HTTP Range supported for <audio> seeking
        /cover/<id>           → cover art bytes (embedded or iTunes fallback)
        everything else       → static files from static/ (path-traversal guarded)
    """

    def log_message(self, fmt, *args):  # quieter logs
        pass

    def _send_json(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _send_file(self, path, content_type=None):
        """Send a file, honoring Range requests (browsers use these to seek)."""
        size = os.path.getsize(path)
        range_hdr = self.headers.get("Range")
        start, end = 0, size - 1
        partial = False
        if range_hdr:
            m = re.match(r"bytes=(\d*)-(\d*)", range_hdr)
            if m:
                g1, g2 = m.group(1), m.group(2)
                if g1:
                    start = int(g1)
                    end = int(g2) if g2 else size - 1
                elif g2:  # suffix range
                    start = max(0, size - int(g2))
                partial = True
        end = min(end, size - 1)
        length = end - start + 1

        self.send_response(206 if partial else 200)
        ctype = content_type or _mime(path)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(length))
        if partial:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        if self.command != "HEAD":
            # stream in chunks so large files don't load fully into memory
            with open(path, "rb") as f:
                f.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = f.read(min(64 * 1024, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        route = parsed.path

        if route == "/api/library":
            tracks = LIBRARY.scan_full()
            self._send_json({
                "dirs": LIBRARY.dirs,
                "count": len(tracks),
                "tracks": sorted(tracks, key=lambda t: (t["artist"].lower(), t["title"].lower())),
            })
            return

        if route.startswith("/audio/"):
            tid = route.split("/", 2)[2]
            path = LIBRARY.id_to_path.get(tid)
            if not path or not os.path.isfile(path):
                self._send_json({"error": "not found"}, 404)
                return
            self._send_file(path)
            return

        if route.startswith("/cover/"):
            tid = route.split("/", 2)[2]
            result = LIBRARY.get_cover(tid)
            if not result:
                self.send_response(404)
                self.end_headers()
                return
            data, ctype = result
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Cache-Control", "max-age=86400")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return

        # static files — resolve() + prefix check blocks ../ path traversal
        if route == "/":
            route = "/index.html"
        fs_path = (STATIC_DIR / route.lstrip("/")).resolve()
        if not str(fs_path).startswith(str(STATIC_DIR)) or not fs_path.is_file():
            self.send_response(404)
            self.end_headers()
            return
        self._send_file(str(fs_path))

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)

        if parsed.path == "/api/library/dirs":
            # Link a music folder from the game UI. Safe-ish because this
            # server only binds to 127.0.0.1 (local machine only).
            try:
                length = int(self.headers.get("Content-Length", 0))
                body = json.loads(self.rfile.read(length) or b"{}")
            except Exception:
                self._send_json({"error": "invalid JSON body"}, 400)
                return
            raw = str(body.get("path", "")).strip()
            if not raw:
                self._send_json({"error": "no path given"}, 400)
                return
            path = os.path.abspath(os.path.expanduser(raw))
            if not os.path.isdir(path):
                self._send_json({"error": f"not a folder: {path}"}, 400)
                return
            # persist so the choice survives restarts, then swap it in live
            try:
                (PROJECT_DIR / "library.json").write_text(
                    json.dumps({"music_dirs": [path]}, indent=2))
            except OSError as e:
                self._send_json({"error": f"could not save library.json: {e}"}, 500)
                return
            LIBRARY.dirs = [path]
            tracks = LIBRARY.scan_full()
            print(f"📁 Linked folder: {path} ({len(tracks)} tracks found)")
            self._send_json({"ok": True, "dirs": [path], "count": len(tracks)})
            return

        if parsed.path == "/api/library/upload":
            # One file per request; the browser sends its folder-relative path
            # in ?name= and the raw audio bytes as the request body.
            rel = urllib.parse.parse_qs(parsed.query).get("name", [""])[0]
            # sanitize: keep subfolders, but never allow escaping UPLOAD_DIR
            parts = [p for p in rel.replace("\\", "/").split("/")
                     if p not in ("", ".", "..") and not p.startswith(("/", "~"))]
            if not parts:
                self._send_json({"error": "bad file name"}, 400)
                return
            dest = UPLOAD_DIR.joinpath(*parts)
            try:
                length = int(self.headers.get("Content-Length", 0))
                dest.parent.mkdir(parents=True, exist_ok=True)
                remaining = length
                with open(dest, "wb") as f:   # stream to disk, not memory
                    while remaining > 0:
                        chunk = self.rfile.read(min(64 * 1024, remaining))
                        if not chunk:
                            break
                        f.write(chunk)
                        remaining -= len(chunk)
            except OSError as e:
                self._send_json({"error": f"could not save file: {e}"}, 500)
                return
            # make sure the upload folder is the active library (idempotent)
            up = str(UPLOAD_DIR)
            if LIBRARY.dirs != [up]:
                LIBRARY.dirs = [up]
                try:
                    (PROJECT_DIR / "library.json").write_text(
                        json.dumps({"music_dirs": [up]}, indent=2))
                except OSError:
                    pass  # live scan still works even if saving fails
            self._send_json({"ok": True})
            return

        self._send_json({"error": "not found"}, 404)

    do_HEAD = do_GET


def _mime(path):
    """Minimal extension → Content-Type map for the file types we serve."""
    ext = Path(path).suffix.lower()
    return {
        ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".aac": "audio/aac",
        ".flac": "audio/flac", ".wav": "audio/wav", ".aiff": "audio/aiff",
        ".aif": "audio/aiff", ".html": "text/html", ".js": "text/javascript",
        ".css": "text/css", ".json": "application/json", ".png": "image/png",
        ".svg": "image/svg+xml",
    }.get(ext, "application/octet-stream")


class Server(http.server.ThreadingHTTPServer):
    """Threaded so audio streaming doesn't block API/UI requests."""
    daemon_threads = True
    allow_reuse_address = True


def main():
    """Scan once at startup (warms the tag cache), then serve until Ctrl-C."""
    print(f"🎵 Guess That Song server")
    print(f"   Music dirs: {', '.join(MUSIC_DIRS) or '(none found)'}")
    tracks = LIBRARY.scan_full()
    print(f"   Tracks found: {len(tracks)}")
    if not tracks:
        print("   ⚠️  No audio files found. Point the server at a music folder:")
        print("      python3 server.py /path/to/your/music")
    srv = Server(("127.0.0.1", PORT), Handler)
    print(f"   → http://localhost:{PORT}")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()