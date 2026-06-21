#!/usr/bin/env python3
"""
yt_ingest.py — YouTube discovery + transcript ingestion for deep-research-yt.

Searches YouTube for a query, downloads English transcripts (human or
auto-generated) for the videos that have them, cleans them to plain text,
and prints a JSON manifest to stdout. Progress/logs go to stderr.

Usage:
    python3 yt_ingest.py "<search query>" [count] [outdir]

Defaults: count=6, outdir=/tmp/dr-yt

Manifest (stdout) is a JSON array of:
    { id, title, channel, duration, views, url,
      hasTranscript, transcriptFile, words, preview }

Only entries with hasTranscript=true carry a usable transcriptFile; the
workflow should feed those to its YouTube-extract stage.
"""
import json
import os
import re
import subprocess
import sys
import glob
import textwrap


def log(*a):
    print(*a, file=sys.stderr, flush=True)


def run(cmd, timeout=120):
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)


def search(query, n):
    """Return up to n video entries from YouTube search (flat, fast)."""
    cp = run([
        "yt-dlp", f"ytsearch{n}:{query}",
        "--flat-playlist", "-J", "--no-warnings",
    ], timeout=120)
    if cp.returncode != 0 or not cp.stdout.strip():
        log("search failed:", cp.stderr.strip()[:300])
        return []
    try:
        data = json.loads(cp.stdout)
    except json.JSONDecodeError:
        log("search returned non-JSON")
        return []
    out = []
    for e in data.get("entries", []) or []:
        if not e:
            continue
        vid = e.get("id")
        if not vid:
            continue
        out.append({
            "id": vid,
            "title": e.get("title") or "(untitled)",
            "channel": e.get("channel") or e.get("uploader") or "",
            "duration": e.get("duration_string") or _dur(e.get("duration")),
            "views": e.get("view_count"),
            "url": e.get("url") or f"https://www.youtube.com/watch?v={vid}",
        })
    return out


def _dur(secs):
    if not secs:
        return ""
    secs = int(secs)
    h, m, s = secs // 3600, (secs % 3600) // 60, secs % 60
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m}:{s:02d}"


def clean_srt(path):
    """Strip indices/timestamps/tags from an SRT, dedupe consecutive lines."""
    try:
        raw = open(path, encoding="utf-8", errors="ignore").read()
    except OSError:
        return ""
    out = []
    for line in raw.splitlines():
        line = line.strip()
        if not line or line.isdigit() or "-->" in line:
            continue
        line = re.sub(r"<[^>]+>", "", line).strip()
        if line and (not out or out[-1] != line):
            out.append(line)
    return " ".join(out)


def fetch_transcript(vid, url, outdir):
    """Download EN auto/human subs for one video, return cleaned text or ''."""
    # Remove any stale sub files for this id
    for f in glob.glob(os.path.join(outdir, f"{vid}*.srt")):
        try:
            os.remove(f)
        except OSError:
            pass
    cp = run([
        "yt-dlp", "--skip-download",
        "--write-subs", "--write-auto-subs",
        "--sub-langs", "en.*,en",
        "--convert-subs", "srt",
        "-o", os.path.join(outdir, "%(id)s.%(ext)s"),
        url, "--no-warnings",
    ], timeout=120)
    srts = sorted(glob.glob(os.path.join(outdir, f"{vid}*.srt")))
    if not srts:
        if cp.returncode != 0:
            log(f"  {vid}: no subs ({cp.stderr.strip().splitlines()[-1][:120] if cp.stderr.strip() else 'none available'})")
        else:
            log(f"  {vid}: no English captions")
        return ""
    text = clean_srt(srts[0])
    # Persist cleaned plain-text alongside, wrapped to ~200 chars/line so the
    # Read tool ingests long transcripts cleanly (sub-2000 lines even for hours).
    txt_path = os.path.join(outdir, f"{vid}.txt")
    wrapped = "\n".join(textwrap.wrap(text, width=200)) if text else ""
    with open(txt_path, "w", encoding="utf-8") as fh:
        fh.write(wrapped)
    return text


def main():
    if len(sys.argv) < 2:
        log("usage: yt_ingest.py \"<query>\" [count] [outdir]")
        sys.exit(2)
    query = sys.argv[1]
    n = int(sys.argv[2]) if len(sys.argv) > 2 else 6
    outdir = sys.argv[3] if len(sys.argv) > 3 else "/tmp/dr-yt"
    os.makedirs(outdir, exist_ok=True)

    log(f"[yt_ingest] searching: {query!r} (top {n})")
    vids = search(query, n)
    log(f"[yt_ingest] found {len(vids)} videos; fetching transcripts…")

    manifest = []
    for v in vids:
        text = fetch_transcript(v["id"], v["url"], outdir)
        has = bool(text and len(text.split()) >= 30)
        v.update({
            "hasTranscript": has,
            "transcriptFile": os.path.join(outdir, f"{v['id']}.txt") if has else None,
            "words": len(text.split()) if has else 0,
            "preview": (text[:240] + "…") if has else "",
        })
        manifest.append(v)
        if has:
            log(f"  ✓ {v['id']}: {v['words']} words — {v['title'][:60]}")

    n_ok = sum(1 for m in manifest if m["hasTranscript"])
    log(f"[yt_ingest] {n_ok}/{len(manifest)} videos have usable transcripts")
    print(json.dumps(manifest, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
