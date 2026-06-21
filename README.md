# deep-research-yt

A **YouTube-aware deep research skill** for [Claude Code](https://claude.com/claude-code).

It does everything a normal deep-research pass does — fan out web searches, fetch
sources, extract falsifiable claims, adversarially fact-check them, and synthesize a
cited report — **and adds YouTube video transcripts as a first-class source.** A plain
web researcher can only ever read a YouTube link's title and description; this one reads
what's actually *said* in the video and fact-checks it like any other source.

## Why

Built-in deep research is text-only: it uses web search + page fetch. If a great answer
lives in a documentary, an expert explainer, a conference talk, or a product review on
YouTube, that knowledge never enters the report. `deep-research-yt` closes that gap.

## How it works

```
[pre-step, your shell]   yt-dlp: search YouTube + download transcripts
        │
        ▼
[Claude Code Workflow]
                 ┌─ Search → Fetch (web pages) ──────┐
   Scope ────────┤                                   ├─ merge → 3-vote adversarial Verify → Synthesize
                 └─ Read YouTube transcripts ────────┘
```

- **Scope** — decompose the question into ~5 complementary web search angles.
- **Search → Fetch** — parallel web searchers; dedup URLs; fetch top pages; extract 2–5
  falsifiable claims per source (each with a supporting quote + quality rating).
- **YouTube** *(parallel to Fetch)* — for each video that has a transcript, an agent reads
  it and extracts claims using the **same** schema as web sources.
- **Verify** — every claim (web *and* video) faces 3 independent skeptics told to refute
  it. 2 of 3 refutations kill the claim.
- **Synthesize** — merge duplicates, group into findings, assign confidence, write an
  executive summary + caveats + open questions, and cite web 🌐 and video 🎬 sources.

Video evidence is held to a slightly higher bar: a YouTube-only finding is capped at
**medium** confidence unless a web source corroborates it.

## Install

1. Copy this folder into your Claude Code skills directory:
   ```bash
   git clone https://github.com/nlok5923/deep-research-yt.git ~/.claude/skills/deep-research-yt
   ```
   (or symlink it there).
2. Make sure the dependencies are on your `PATH`:
   ```bash
   pip install -U yt-dlp        # or: brew install yt-dlp
   brew install ffmpeg
   ```
   `python3` and Claude Code's **Workflow** tool are also required.

## Usage

In Claude Code:

```
/deep-research-yt Is the A350 more fuel-efficient than the 787 — what do experts say?
```

Claude will: search YouTube and pull transcripts, run the combined web + video research,
and return a cited report noting which findings came from video vs. web.

You can also run the ingest helper standalone to see what it pulls:

```bash
python3 scripts/yt_ingest.py "boeing 747 still in production 2025" 6 /tmp/dr-yt
# → JSON manifest of videos + cleaned transcript files in /tmp/dr-yt
```

## Files

| File | Role |
|---|---|
| `SKILL.md` | Skill definition + orchestration instructions Claude follows. |
| `scripts/yt_ingest.py` | `yt-dlp` YouTube search + transcript download/clean → JSON manifest. |
| `scripts/deep-research-yt.js` | The Workflow harness (Scope → web + YouTube → Verify → Synthesize). |

## Notes & limits

- **No captions = no transcript.** Silent footage (e.g. music-only montages) is skipped
  automatically — this skill is for *spoken* video content.
- **Cost scales with breadth.** Each video is one extraction agent; each surviving claim
  is 3 verifier agents. ~6 videos + 5 web angles is a sensible default; scale down for
  quick asks.
- Transcripts and the manifest are written under `/tmp/dr-yt` (override with a 3rd arg
  to the helper). Safe to delete between runs.

## Credit

Adapted from the adversarial-verification architecture of Claude Code's built-in
`deep-research` harness, with a YouTube transcript branch added.

## License

MIT
