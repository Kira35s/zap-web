#!/usr/bin/env python3
"""Zap Web — the Zap IPTV player, served on localhost.

A small standard-library server: it talks to Xtream Codes / M3U providers,
caches their catalogs, reads the XMLTV guide, and turns streams into
fragmented MP4 with ffmpeg so any browser can play them.

    python3 server.py            # http://localhost:8974
    python3 server.py --lan      # also reachable from other devices
"""

import argparse
import gzip
import io
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import urllib.parse
import urllib.request
import uuid
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
WEB = HERE / "web"
HOME = Path.home()
CONFIG = Path(os.environ.get("XDG_CONFIG_HOME", HOME / ".config")) / "zap-web"
CACHE = Path(os.environ.get("XDG_CACHE_HOME", HOME / ".cache")) / "zap-web"
DESKTOP_SOURCES = Path(os.environ.get("XDG_CONFIG_HOME", HOME / ".config")) / "zap" / "sources.json"

CATALOG_AGE = 12 * 3600       # provider lists are refreshed twice a day
GUIDE_AGE = 12 * 3600
DETAILS_AGE = 7 * 24 * 3600
USER_AGENT = "Lavf/61.7.100"  # what providers expect from a player

MIME = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
        ".ico": "image/x-icon", ".json": "application/json", ".webmanifest": "application/manifest+json"}

VIDEO_EXT = re.compile(r"\.(mp4|mkv|avi|mov|m4v|wmv|flv|webm|mpg|mpeg)(\?|$)", re.I)
EPISODE = re.compile(r"\bS(\d{1,2})\s*E(\d{1,3})\b", re.I)
TEXT_SUBS = {"subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text"}


def log(*args):
    print(time.strftime("%H:%M:%S"), *args, file=sys.stderr, flush=True)


# ---------------------------------------------------------------- storage

def read_json(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def write_json(path, data):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, path)


def fresh(path, age):
    try:
        return time.time() - Path(path).stat().st_mtime < age
    except OSError:
        return False


def fetch(url, timeout=60):
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept-Encoding": "gzip"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        data = r.read()
        if r.headers.get("Content-Encoding") == "gzip" or data[:2] == b"\x1f\x8b":
            data = gzip.decompress(data)
        return data


# ---------------------------------------------------------------- sources

class Sources:
    def __init__(self):
        self.lock = threading.Lock()
        self.path = CONFIG / "sources.json"
        if not self.path.exists() and DESKTOP_SOURCES.exists():
            # First run: start from the desktop app's sources (read only).
            write_json(self.path, read_json(DESKTOP_SOURCES, []))
            log("sources imported from", DESKTOP_SOURCES)
        items = read_json(self.path, [])
        if isinstance(items, dict):  # the desktop app wraps them: {"sources": [...]}
            items = items.get("sources", [])
        self.items = [s for s in items if isinstance(s, dict) and s.get("id")]

    def all(self):
        with self.lock:
            return list(self.items)

    def get(self, sid):
        return next((s for s in self.all() if s.get("id") == sid), None)

    def save(self, source):
        with self.lock:
            old = next((s for s in self.items if s.get("id") == source.get("id")), None)
            if old and not source.get("password"):
                source["password"] = old.get("password", "")
            source.setdefault("id", uuid.uuid4().hex[:12])
            self.items = [s for s in self.items if s.get("id") != source["id"]] + [source]
            write_json(self.path, self.items)
        return source

    def remove(self, sid):
        with self.lock:
            self.items = [s for s in self.items if s.get("id") != sid]
            write_json(self.path, self.items)
        shutil.rmtree(CACHE / sid, ignore_errors=True)


def base_url(source):
    address = (source.get("server") or "").strip()
    if not address:
        return ""
    if "://" not in address:
        address = "http://" + address
    u = urllib.parse.urlsplit(address)
    path = "" if u.path.endswith(".php") else u.path
    return urllib.parse.urlunsplit((u.scheme, u.netloc, path, "", "")).rstrip("/")


def q(value):
    return urllib.parse.quote(str(value), safe="")


def xtream_api(source, action, extra=""):
    return (f"{base_url(source)}/player_api.php?username={q(source['username'])}"
            f"&password={q(source['password'])}&action={action}{extra}")


def xtream_stream(source, kind, sid, ext):
    return f"{base_url(source)}/{kind}/{q(source['username'])}/{q(source['password'])}/{sid}.{ext or 'mp4'}"


def guide_url(source, hint=""):
    if (source.get("epg") or "").strip():
        return source["epg"].strip()
    if source.get("type") == "xtream":
        return f"{base_url(source)}/xmltv.php?username={q(source['username'])}&password={q(source['password'])}"
    return hint


def text(v):
    if v is None:
        return ""
    if isinstance(v, float) and v.is_integer():
        v = int(v)
    return str(v).strip()


# ---------------------------------------------------------------- catalog

class Library:
    """Every source's channels, movies and series, merged."""

    def __init__(self, sources):
        self.sources = sources
        self.lock = threading.Lock()
        self.building = threading.Lock()
        self.catalog = None      # compact dict sent to the browser
        self.blob = None         # its gzipped JSON
        self.urls = {}           # entry key → stream URL
        self.entries = {}        # entry key → compact entry (for details)
        self.errors = []
        self.state = "idle"
        self.episode_path = CACHE / "episodes.json"
        self.episode_urls = read_json(self.episode_path, {})

    def remember(self, urls):
        with self.lock:
            changed = any(self.episode_urls.get(k) != v for k, v in urls.items())
            self.episode_urls.update(urls)
            self.urls.update(urls)
            if changed:
                write_json(self.episode_path, self.episode_urls)

    def get(self, refresh=False):
        with self.building:
            if self.catalog is None or refresh:
                self._build(refresh)
        return self.blob

    def _build(self, refresh):
        self.state = "loading"
        categories, live, movies, series, urls, errors = [], [], [], [], {}, []
        for source in self.sources.all():
            try:
                part = self._load_source(source, refresh)
            except Exception as e:  # noqa: BLE001 — a bad source must not hide the others
                traceback.print_exc()
                errors.append(f"{source.get('name') or 'Source'} : {e}")
                continue
            categories += part["categories"]
            live += part["live"]
            movies += part["movies"]
            series += part["series"]
            urls.update(part["urls"])
            errors += part["errors"]
        catalog = {"categories": categories, "live": live, "movies": movies, "series": series,
                   "errors": errors, "built": int(time.time())}
        blob = gzip.compress(json.dumps(catalog, ensure_ascii=False, separators=(",", ":")).encode(), 5)
        with self.lock:
            self.catalog, self.blob, self.urls, self.errors = catalog, blob, urls, errors
            self.entries = {e["k"]: e for e in live + movies + series}
        self.state = "ready"
        log(f"catalog: {len(live)} live, {len(movies)} movies, {len(series)} series")

    def _load_source(self, source, refresh):
        folder = CACHE / source["id"]
        path = folder / "catalog.json"
        if not refresh and fresh(path, CATALOG_AGE):
            part = read_json(path, None)
            if part and part.get("version") == 2:
                return part
        log("downloading catalog of", source.get("name"))
        if source.get("type") == "xtream":
            part = self._xtream(source)
        else:
            part = self._m3u(source)
        part["version"] = 2
        write_json(path, part)
        return part

    def _xtream(self, source):
        actions = ["get_live_categories", "get_live_streams", "get_vod_categories",
                   "get_vod_streams", "get_series_categories", "get_series"]
        with ThreadPoolExecutor(3) as pool:
            raw = dict(zip(actions, pool.map(lambda a: fetch(xtream_api(source, a), 180), actions)))
        files = {}
        for action, data in raw.items():
            try:
                files[action] = json.loads(data or b"null")
            except ValueError:
                files[action] = None
        if isinstance(files["get_live_streams"], dict):
            raise RuntimeError("le serveur a refusé l'identifiant ou le mot de passe")

        sid = source["id"]
        part = {"categories": [], "live": [], "movies": [], "series": [], "urls": {}, "errors": []}
        seen = set()

        def category(kind, raw_id, name):
            cid = f"{sid}|{kind}|{raw_id or '0'}"
            if cid not in seen:
                seen.add(cid)
                part["categories"].append({"id": cid, "kind": kind, "name": name or "Sans catégorie"})
            return cid

        for kind, cats, streams in (("l", "get_live_categories", "get_live_streams"),
                                    ("m", "get_vod_categories", "get_vod_streams"),
                                    ("s", "get_series_categories", "get_series")):
            names = {}
            for c in files[cats] or []:
                if isinstance(c, dict):
                    names[text(c.get("category_id"))] = text(c.get("category_name"))
                    category(kind, text(c.get("category_id")), text(c.get("category_name")))
            items = files[streams]
            if items is not None and not isinstance(items, list):
                part["errors"].append(f"La liste « {streams} » du fournisseur est illisible.")
                continue
            for o in items or []:
                if not isinstance(o, dict):
                    continue
                raw = text(o.get("category_id"))
                e = {"n": text(o.get("name")), "c": category(kind, raw, names.get(raw, ""))}
                rating = text(o.get("rating"))
                if rating and rating not in ("0", "0.0"):
                    e["r"] = rating
                if kind == "l":
                    e["i"] = text(o.get("stream_id"))
                    e["k"] = f"{sid}:l:{e['i']}"
                    e["l"] = text(o.get("stream_icon"))
                    if o.get("epg_channel_id"):
                        e["g"] = text(o.get("epg_channel_id"))
                    e["x"] = int(text(o.get("num")) or 0) if text(o.get("num")).isdigit() else 0
                    if o.get("tv_archive"):
                        e["a"] = 1
                    part["urls"][e["k"]] = xtream_stream(source, "live", e["i"], "ts")
                    part["live"].append(e)
                elif kind == "m":
                    e["i"] = text(o.get("stream_id"))
                    e["k"] = f"{sid}:m:{e['i']}"
                    e["l"] = text(o.get("stream_icon"))
                    e["y"] = text(o.get("year"))
                    e["t"] = int(text(o.get("added")) or 0) if text(o.get("added")).isdigit() else 0
                    part["urls"][e["k"]] = xtream_stream(source, "movie", e["i"], text(o.get("container_extension")))
                    part["movies"].append(e)
                else:
                    e["i"] = text(o.get("series_id"))
                    e["k"] = f"{sid}:s:{e['i']}"
                    e["l"] = text(o.get("cover"))
                    e["y"] = text(o.get("year")) or text(o.get("releaseDate"))[:4]
                    e["t"] = int(text(o.get("last_modified")) or 0) if text(o.get("last_modified")).isdigit() else 0
                    if o.get("plot"):
                        e["p"] = text(o.get("plot"))[:400]
                    part["series"].append(e)
        for e in part["movies"] + part["series"]:
            if not e["y"]:
                e.pop("y")
        return part

    def _m3u(self, source):
        sid = source["id"]
        data = fetch(source.get("playlist", ""), 180).decode("utf-8", "replace")
        part = {"categories": [], "live": [], "movies": [], "series": [], "urls": {}, "errors": [], "episodes": {}}
        seen, shows = set(), {}
        attr = re.compile(r'([\w-]+)="([^"]*)"')
        info = None
        if "#EXTM3U" not in data[:200]:
            raise RuntimeError("ce n'est pas une playlist M3U")
        for n, line in enumerate(data.splitlines()):
            line = line.strip()
            if line.startswith("#EXTINF"):
                attrs = dict(attr.findall(line))
                name = line.rsplit(",", 1)[-1].strip() if "," in line else ""
                info = {"name": attrs.get("tvg-name") or name, "title": name or attrs.get("tvg-name", ""),
                        "logo": attrs.get("tvg-logo", ""), "group": attrs.get("group-title", ""),
                        "epg": attrs.get("tvg-id", "")}
                continue
            if not line or line.startswith("#") or info is None:
                continue
            url, low = line, line.lower()
            episode = EPISODE.search(info["title"])
            if "/series/" in low or (VIDEO_EXT.search(url) and episode):
                kind = "s"
            elif "/movie/" in low or VIDEO_EXT.search(url):
                kind = "m"
            else:
                kind = "l"
            cid = f"{sid}|{kind}|{info['group'] or '0'}"
            if cid not in seen:
                seen.add(cid)
                part["categories"].append({"id": cid, "kind": kind, "name": info["group"] or "Sans catégorie"})
            key = f"{sid}:{'e' if kind == 's' else kind}:{n}"
            part["urls"][key] = url
            if kind == "s":
                show = EPISODE.split(info["title"])[0].strip(" -–|") or info["title"]
                skey = f"{sid}:s:{re.sub(r'[^a-z0-9]+', '-', show.lower())}"
                if skey not in shows:
                    shows[skey] = {"k": skey, "i": skey.split(":", 2)[2], "n": show, "l": info["logo"], "c": cid}
                    part["series"].append(shows[skey])
                part["episodes"].setdefault(skey, []).append({
                    "k": key, "n": info["title"], "l": info["logo"],
                    "s": int(episode.group(1)) if episode else 1, "e": int(episode.group(2)) if episode else 0})
            else:
                e = {"k": key, "i": str(n), "n": info["title"], "l": info["logo"], "c": cid}
                if kind == "l" and info["epg"]:
                    e["g"] = info["epg"]
                (part["live"] if kind == "l" else part["movies"]).append(e)
            info = None
        m = re.search(r'(?:x-tvg-url|url-tvg)="([^"]+)"', data[:2000])
        part["guide"] = m.group(1).split(",")[0] if m else ""
        return part

    def url(self, key):
        with self.lock:
            return self.urls.get(key) or self.episode_urls.get(key)

    def entry(self, key):
        with self.lock:
            return self.entries.get(key)

    # -------------------------------------------------- details

    def details(self, key):
        sid, kind, ident = key.split(":", 2)
        source = self.sources.get(sid)
        if not source:
            raise KeyError("source inconnue")
        entry = self.entry(key) or {}
        if source.get("type") != "xtream":
            if kind == "s":
                part = read_json(CACHE / sid / "catalog.json", {})
                episodes = sorted(part.get("episodes", {}).get(key, []), key=lambda e: (e["s"], e["e"]))
                self.remember({ep["k"]: part["urls"][ep["k"]] for ep in episodes if ep["k"] in part["urls"]})
                return {"episodes": episodes}
            return {}
        action, arg, folder = (("get_vod_info", "vod_id", "movies") if kind == "m"
                               else ("get_series_info", "series_id", "series"))
        path = CACHE / sid / folder / f"{ident}.json"
        if fresh(path, DETAILS_AGE):
            raw = read_json(path, None)
        else:
            raw = None
        if raw is None:
            raw = json.loads(fetch(xtream_api(source, action, f"&{arg}={q(ident)}"), 60) or b"null")
            write_json(path, raw)
        if not isinstance(raw, dict):
            return {}
        info = raw.get("info") if isinstance(raw.get("info"), dict) else {}
        d = parse_details(info)
        if kind == "s":
            episodes, urls = [], {}
            groups = raw.get("episodes") or {}
            seasons = (list(groups.items()) if isinstance(groups, dict)
                       else [(str(i + 1), s) for i, s in enumerate(groups)])
            for number, items in seasons:
                for o in items or []:
                    if not isinstance(o, dict) or not o.get("id"):
                        continue
                    i = o.get("info") if isinstance(o.get("info"), dict) else {}
                    ekey = f"{sid}:e:{text(o['id'])}"
                    title = text(o.get("title"))
                    name = entry.get("n", "")
                    if name and title.lower().startswith(name.lower()):
                        title = title[len(name):].strip(" -–|:") or title
                    title = re.sub(r"^S\d+\s*E\d+\s*[-–:|]?\s*", "", title, flags=re.I) or title
                    ep = {"k": ekey, "n": title, "s": int(text(o.get("season")) or number or 1)
                          if text(o.get("season") or number).isdigit() else 1,
                          "e": int(text(o.get("episode_num")) or 0) if text(o.get("episode_num")).isdigit() else 0,
                          "p": text(i.get("plot")), "l": text(i.get("movie_image")) or entry.get("l", ""),
                          "d": int(float(text(i.get("duration_secs")) or 0))}
                    urls[ekey] = xtream_stream(source, "series", text(o["id"]), text(o.get("container_extension")))
                    episodes.append(ep)
            self.remember(urls)
            episodes.sort(key=lambda e: (e["s"], e["e"]))
            d["episodes"] = episodes
        return d


def parse_details(info):
    def first(*names):
        for name in names:
            v = info.get(name)
            if isinstance(v, list):
                v = v[0] if v else ""
            v = text(v)
            if v and v not in ("N/A", "null"):
                return v
        return ""

    d = {"plot": first("plot", "description"), "director": first("director"), "genre": first("genre"),
         "released": first("releasedate", "releaseDate", "release_date"), "country": first("country"),
         "backdrop": first("backdrop_path", "backdrop"), "cover": first("cover_big", "movie_image", "cover"),
         "rating": first("rating"), "trailer": first("youtube_trailer")}
    cast = []
    for name in first("cast", "actors").split(","):
        if name.strip() and name.strip() not in cast:
            cast.append(name.strip())
    d["cast"] = cast[:12]
    if d["rating"] in ("0", "0.0"):
        d["rating"] = ""
    duration = 0
    try:
        duration = int(float(first("duration_secs") or 0))
    except ValueError:
        pass
    if duration <= 0:
        parts = first("duration").split(":")
        if len(parts) == 3 and all(p.isdigit() for p in parts):
            duration = int(parts[0]) * 3600 + int(parts[1]) * 60 + int(parts[2])
        elif first("episode_run_time").isdigit():
            duration = int(first("episode_run_time")) * 60
    d["runtime"] = duration
    return d


# ---------------------------------------------------------------- guide

class Guide:
    """XMLTV programmes from an hour ago to a day and a half ahead."""

    def __init__(self, sources, library):
        self.sources, self.library = sources, library
        self.lock = threading.Lock()
        self.programmes = {}  # channel id → [[start, stop, title, desc], …]
        self.state = "idle"
        self.thread = None

    def ensure(self, refresh=False):
        with self.lock:
            if self.thread and self.thread.is_alive():
                return
            if self.state == "ready" and not refresh:
                return
            self.thread = threading.Thread(target=self._load, args=(refresh,), daemon=True)
            self.thread.start()

    def _load(self, refresh):
        self.state = "loading"
        merged = {}
        for source in self.sources.all():
            path = CACHE / source["id"] / "guide.json"
            data = None
            if not refresh and fresh(path, GUIDE_AGE):
                data = read_json(path, None)
            if data is None:
                hint = read_json(CACHE / source["id"] / "catalog.json", {}).get("guide", "")
                url = guide_url(source, hint)
                if not url:
                    continue
                try:
                    log("downloading guide of", source.get("name"))
                    data = self._parse(url)
                    write_json(path, data)
                except Exception as e:  # noqa: BLE001
                    log("guide failed:", e)
                    data = read_json(path, {})
            for channel, items in data.items():
                merged.setdefault(channel, []).extend(items)
        for items in merged.values():
            items.sort()
        with self.lock:
            self.programmes = merged
        self.state = "ready"
        log(f"guide: {len(merged)} channels")

    @staticmethod
    def _parse(url):
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        now = time.time()
        low, high = now - 6 * 3600, now + 36 * 3600
        out = {}
        with urllib.request.urlopen(req, timeout=300) as r:
            head = r.read(2)
            stream = io.BufferedReader(_Prefixed(head, r))
            if head == b"\x1f\x8b":
                stream = gzip.GzipFile(fileobj=stream)
            for _, el in ET.iterparse(stream, events=("end",)):
                if el.tag != "programme":
                    if el.tag == "channel":
                        el.clear()
                    continue
                start, stop = xmltv_time(el.get("start")), xmltv_time(el.get("stop"))
                if start and stop and stop > low and start < high:
                    title = el.findtext("title") or ""
                    desc = (el.findtext("desc") or "")[:300]
                    out.setdefault(el.get("channel", ""), []).append([int(start), int(stop), title, desc])
                el.clear()
        return out

    def get(self, ids, start=None, end=None):
        start = start or time.time() - 3600
        end = end or time.time() + 12 * 3600
        with self.lock:
            return {i: [p for p in self.programmes.get(i, []) if p[1] > start and p[0] < end] for i in ids}


class _Prefixed(io.RawIOBase):
    def __init__(self, head, rest):
        self.head, self.rest = head, rest

    def readable(self):
        return True

    def readinto(self, b):
        if self.head:
            n = min(len(b), len(self.head))
            b[:n], self.head = self.head[:n], self.head[n:]
            return n
        data = self.rest.read(len(b))
        b[:len(data)] = data
        return len(data)


def xmltv_time(value):
    if not value:
        return None
    m = re.match(r"(\d{14})\s*([+-]\d{4})?", value.strip())
    if not m:
        return None
    dt = datetime.strptime(m.group(1), "%Y%m%d%H%M%S")
    offset = m.group(2) or "+0000"
    seconds = (int(offset[1:3]) * 3600 + int(offset[3:5]) * 60) * (1 if offset[0] == "+" else -1)
    return dt.replace(tzinfo=timezone.utc).timestamp() - seconds


# ---------------------------------------------------------------- playback

class Player:
    """One ffmpeg at a time: providers usually allow a single connection."""

    def __init__(self):
        self.lock = threading.Lock()
        self.current = None
        self.probes = {}
        self.sessions = {}  # session → codecs ffmpeg found in the input
        self.subs = Path(tempfile.mkdtemp(prefix="zap-web-"))

    def probe(self, url):
        if url in self.probes:
            return self.probes[url]
        self.stop()
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-user_agent", USER_AGENT, "-rw_timeout", "15000000",
             "-show_streams", "-show_format", "-of", "json", url],
            capture_output=True, timeout=40)
        data = json.loads(out.stdout or b"{}")
        result = {"duration": float(data.get("format", {}).get("duration") or 0),
                  "video": None, "audio": [], "subtitles": []}
        for s in data.get("streams", []):
            tags = s.get("tags", {})
            lang = tags.get("language", "")
            title = tags.get("title", "")
            if s.get("codec_type") == "video" and not result["video"] and s.get("disposition", {}).get("attached_pic") != 1:
                result["video"] = {"codec": s.get("codec_name"), "width": s.get("width"), "height": s.get("height"),
                                   "pix": s.get("pix_fmt", "")}
            elif s.get("codec_type") == "audio":
                result["audio"].append({"lang": lang, "title": title, "codec": s.get("codec_name"),
                                        "channels": s.get("channels")})
            elif s.get("codec_type") == "subtitle":
                result["subtitles"].append({"lang": lang, "title": title, "codec": s.get("codec_name"),
                                            "text": s.get("codec_name") in TEXT_SUBS,
                                            "forced": s.get("disposition", {}).get("forced") == 1})
        self.probes[url] = result
        return result

    def stop(self):
        with self.lock:
            if self.current:
                proc = self.current[0]
                if proc.poll() is None:
                    proc.terminate()
                    try:
                        proc.wait(3)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                self.current = None

    def start(self, url, live, start=0.0, audio=0, subtitle=-1, transcode=False, session="", hevc=False):
        self.stop()
        cmd = ["ffmpeg", "-hide_banner", "-loglevel", "info", "-nostats", "-nostdin", "-user_agent", USER_AGENT]
        if live:
            cmd += ["-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "4",
                    "-fflags", "+genpts+discardcorrupt"]
        elif start > 0:
            cmd += ["-ss", f"{start:.2f}"]
        cmd += ["-rw_timeout", "20000000", "-i", url, "-map", "0:v:0?", "-map", f"0:a:{audio}?", "-sn", "-dn"]
        if transcode:
            cmd += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-pix_fmt", "yuv420p",
                    "-vf", "scale='min(1920,iw)':-2", "-g", "50"]
        else:
            cmd += ["-c:v", "copy"] + (["-tag:v", "hvc1"] if hevc else [])
        cmd += ["-c:a", "aac", "-ac", "2", "-b:a", "192k", "-af", "aresample=async=1",
                "-f", "mp4", "-movflags", "frag_keyframe+empty_moov+default_base_moof", "-frag_duration", "1000000",
                "pipe:1"]
        vtt = None
        if subtitle >= 0 and session:
            vtt = self.subs / f"{re.sub(r'[^a-z0-9]', '', session)}.vtt"
            vtt.unlink(missing_ok=True)
            cmd += ["-map", f"0:s:{subtitle}", "-c:s", "webvtt", "-flush_packets", "1", "-f", "webvtt", str(vtt)]
        log("play", "live" if live else f"from {start:.0f}s", "transcode" if transcode else "copy",
            f"audio {audio}", f"subs {subtitle}")
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0)
        info = self.sessions[session or "-"] = {"video": None, "audio": None, "inputs": False}
        while len(self.sessions) > 50:
            self.sessions.pop(next(iter(self.sessions)))
        threading.Thread(target=_drain, args=(proc, info), daemon=True).start()
        with self.lock:
            self.current = (proc, vtt)
        return proc

    def subtitles(self, session):
        path = self.subs / f"{re.sub(r'[^a-z0-9]', '', session)}.vtt"
        try:
            return path.read_bytes()
        except OSError:
            return b"WEBVTT\n\n"


QUIET = ("Immediate exit requested", "Last message repeated", "Error writing trailer", "Error closing file",
         "Error muxing a packet", "Terminating thread", "Task finished with error", "Error submitting a packet")
STREAM_LINE = re.compile(r"Stream #0:\d+.*?: (Video|Audio): (\w+)")


def _drain(proc, info):
    for line in proc.stderr:
        msg = line.decode("utf-8", "replace").strip()
        if not info["inputs"]:
            m = STREAM_LINE.search(msg)
            if m and not info[m.group(1).lower()]:
                info[m.group(1).lower()] = m.group(2)
            if msg.startswith("Output #0") or msg.startswith("Stream mapping"):
                info["inputs"] = True
        if ("rror" in msg or "fail" in msg.lower()) and not any(q in msg for q in QUIET):
            log("ffmpeg:", msg[:300])


# ---------------------------------------------------------------- state

class State:
    """Favourites, resume points and recent channels (shared by every browser)."""

    def __init__(self):
        self.path = CONFIG / "state.json"
        self.lock = threading.Lock()
        self.data = read_json(self.path, {})
        self.data.setdefault("favorites", [])
        self.data.setdefault("resume", {})
        self.data.setdefault("recent", [])
        self.data.setdefault("settings", {})

    def get(self):
        with self.lock:
            return json.loads(json.dumps(self.data))

    def patch(self, change):
        with self.lock:
            for k in ("favorites", "resume", "recent", "settings"):
                if k in change:
                    self.data[k] = change[k]
            write_json(self.path, self.data)
            return self.data


# ---------------------------------------------------------------- http

class App:
    def __init__(self):
        self.sources = Sources()
        self.library = Library(self.sources)
        self.guide = Guide(self.sources, self.library)
        self.player = Player()
        self.state = State()


APP = None


class Handler(BaseHTTPRequestHandler):
    server_version = "ZapWeb/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    # ------------------------------------------ helpers

    def send(self, body, status=200, ctype="application/json", headers=None):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False).encode()
        elif isinstance(body, str):
            body = body.encode()
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def error(self, status, message):
        self.send({"error": message}, status)

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(n) or b"{}") if n else {}

    def args(self):
        return {k: v[-1] for k, v in urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query).items()}

    # ------------------------------------------ routes

    def do_GET(self):
        self.route("GET")

    def do_HEAD(self):
        self.route("GET")

    def do_POST(self):
        self.route("POST")

    def do_DELETE(self):
        self.route("DELETE")

    def route(self, method):
        path = urllib.parse.urlsplit(self.path).path
        try:
            if path == "/stream" and method == "GET":
                return self.stream()
            if path.startswith("/api/"):
                return self.api(method, path[5:])
            if method == "GET":
                return self.static(path)
            self.error(405, "méthode non permise")
        except (BrokenPipeError, ConnectionResetError):
            pass
        except KeyError as e:
            self.error(404, str(e))
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            try:
                self.error(502, str(e))
            except OSError:
                pass

    def static(self, path):
        if path in ("/", ""):
            path = "/index.html"
        file = (WEB / path.lstrip("/")).resolve()
        if WEB not in file.parents or not file.is_file():
            file = WEB / "index.html"  # single-page app
        data = file.read_bytes()
        self.send(data, ctype=MIME.get(file.suffix, "application/octet-stream"),
                  headers={"Cache-Control": "no-cache"})

    def api(self, method, path):
        a = self.args()
        lib, app = APP.library, APP
        if path == "catalog":
            blob = lib.get(refresh=a.get("refresh") == "1")
            app.guide.ensure(refresh=a.get("refresh") == "1")
            if "gzip" in (self.headers.get("Accept-Encoding") or ""):
                return self.send(blob, headers={"Content-Encoding": "gzip", "Cache-Control": "no-store"})
            return self.send(gzip.decompress(blob))
        if path == "status":
            return self.send({"catalog": lib.state, "guide": app.guide.state, "errors": lib.errors})
        if path == "details":
            return self.send(lib.details(a["key"]))
        if path == "guide":
            ids = [i for i in a.get("ids", "").split(",") if i]
            start = float(a["from"]) if a.get("from") else None
            end = float(a["to"]) if a.get("to") else None
            return self.send({"state": app.guide.state, "programmes": app.guide.get(ids, start, end)})
        if path == "probe":
            url = lib.url(a["key"])
            if not url:
                raise KeyError("flux introuvable")
            return self.send(app.player.probe(url))
        if path == "subtitles":
            return self.send(app.player.subtitles(a.get("session", "")), ctype="text/vtt; charset=utf-8",
                             headers={"Cache-Control": "no-store"})
        if path == "session":
            return self.send(app.player.sessions.get(a.get("session", ""), {}))
        if path == "stop" and method == "POST":
            app.player.stop()
            return self.send({"ok": True})
        if path == "state":
            if method == "POST":
                return self.send(app.state.patch(self.body()))
            return self.send(app.state.get())
        if path == "sources":
            if method == "POST":
                source = self.body()
                keep = {k: str(source.get(k, "")).strip() for k in
                        ("id", "name", "type", "server", "username", "password", "playlist", "epg")}
                if not keep["id"]:
                    keep.pop("id")
                saved = app.sources.save(keep)
                return self.send(public_source(saved))
            return self.send([public_source(s) for s in app.sources.all()])
        if path.startswith("sources/") and method == "DELETE":
            app.sources.remove(path.split("/", 1)[1])
            return self.send({"ok": True})
        raise KeyError("introuvable")

    def stream(self):
        a = self.args()
        key = a.get("key", "")
        url = APP.library.url(key)
        if not url:
            return self.error(404, "flux introuvable")
        live = ":l:" in key
        proc = APP.player.start(url, live, float(a.get("t") or 0), int(a.get("audio") or 0),
                                int(a.get("sub") if a.get("sub") not in (None, "") else -1),
                                a.get("transcode") == "1", a.get("session", ""), a.get("vc") == "hevc")
        first = proc.stdout.read(64 * 1024)
        if not first:
            proc.wait(2)
            return self.error(502, "le flux n'a pas démarré")
        self.send_response(200)
        self.send_header("Content-Type", "video/mp4")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        try:
            chunk = first
            while chunk:
                self.wfile.write(chunk)
                chunk = proc.stdout.read(256 * 1024)
        finally:
            if proc.poll() is None:
                proc.terminate()


def public_source(s):
    out = {k: s.get(k, "") for k in ("id", "name", "type", "server", "username", "playlist", "epg")}
    out["hasPassword"] = bool(s.get("password"))
    return out


def main():
    global APP
    parser = argparse.ArgumentParser(description="Zap Web")
    parser.add_argument("--port", type=int, default=int(os.environ.get("ZAP_PORT", 8974)))
    parser.add_argument("--lan", action="store_true", help="listen on every interface, not only localhost")
    opts = parser.parse_args()
    if not shutil.which("ffmpeg"):
        sys.exit("ffmpeg est requis.")
    CONFIG.mkdir(parents=True, exist_ok=True)
    CACHE.mkdir(parents=True, exist_ok=True)
    APP = App()
    host = "0.0.0.0" if opts.lan else "127.0.0.1"
    server = ThreadingHTTPServer((host, opts.port), Handler)
    server.daemon_threads = True
    signal.signal(signal.SIGTERM, lambda *_: (APP.player.stop(), os._exit(0)))
    threading.Thread(target=lambda: (APP.library.get(), APP.guide.ensure()), daemon=True).start()
    log(f"Zap Web → http://localhost:{opts.port}" + ("  (réseau local activé)" if opts.lan else ""))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        APP.player.stop()
        shutil.rmtree(APP.player.subs, ignore_errors=True)


if __name__ == "__main__":
    main()
