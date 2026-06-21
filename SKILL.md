---
name: deep-research-yt
description: Deep, fact-checked research report that uses BOTH web search and YouTube videos as sources. Searches YouTube with yt-dlp, pulls video transcripts, and runs them through the same adversarial verification as web sources. Use when the user wants a research report that includes video/YouTube content, or explicitly mentions "deep-research-yt".
---

# deep-research-yt

A YouTube-aware version of deep research. It mines **web pages** *and* **YouTube
video transcripts** for falsifiable claims, runs every claim through 3-vote
adversarial verification, and synthesizes a cited report where sources include
video URLs.

## When to use
- The user wants a fact-checked research report **and** wants YouTube/video content
  included (reviews, documentaries, expert explainers, conference talks, news).
- Topics where video is a strong source: product reviews, tutorials, aviation/tech
  deep-dives, "what do experts on YouTube say about X".

For text-only research, the built-in `deep-research` skill is fine. Use this one
when video coverage matters.

## How it works
> Paths below are written relative to **this skill's own directory** (the folder
> containing this `SKILL.md`) — call it `$SKILL_DIR`. When you run the skill,
> resolve `$SKILL_DIR` to the actual install path (e.g. wherever this repo/skill is
> checked out or symlinked) and use absolute paths for both the helper and the
> `Workflow` `scriptPath`.

1. **Scope check.** If the question is vague (e.g. "research drones"), ask 2-3
   clarifying questions first (use-case, scope, recency) and fold the answers in.
2. **YouTube ingest (deterministic).** Run the helper to search YouTube and pull
   transcripts for videos that have them:
   ```bash
   python3 "$SKILL_DIR/scripts/yt_ingest.py" "<youtube search query>" 6 /tmp/dr-yt
   ```
   - Use a focused query derived from the research question (you may run it 1-2x
     with different angles, e.g. a "review" query and a "documentary/explainer" query).
   - It prints a JSON manifest to stdout (logs go to stderr). Each entry has
     `id, title, channel, duration, views, url, hasTranscript, transcriptFile, words, preview`.
   - **Keep only entries where `hasTranscript` is true** (those have a usable
     `transcriptFile`). Cap at ~6 videos to control cost.
3. **Run the workflow.** Launch the bundled Workflow script, passing the question
   and the kept videos as args:
   ```
   Workflow({
     scriptPath: "$SKILL_DIR/scripts/deep-research-yt.js",   // resolve $SKILL_DIR to the absolute install path
     args: {
       question: "<the refined research question>",
       videos: [ { id, title, channel, url, transcriptFile, words }, ... ]  // hasTranscript:true only
     }
   })
   ```
   The workflow does: Scope → web Search→Fetch→Extract  +  YouTube transcript Extract
   → merge → 3-vote adversarial Verify → Synthesize. It returns a structured report.
4. **Present the report.** Render `summary`, then `findings` (each with confidence
   + sources, marking 🎬 video sources distinctly from 🌐 web), then `caveats` and
   `openQuestions`. End with a Sources list grouped into Web and YouTube. Note the
   `stats` (web vs youtube source counts) so the user sees the video contribution.

## Notes & guardrails
- **No captions = no transcript.** Silent footage (e.g. plane-spotting montages)
  yields no transcript; `yt_ingest.py` drops those automatically. This skill is for
  *spoken* video content.
- **Video alone is weak evidence.** The workflow caps YouTube-only findings at
  medium confidence unless a web source corroborates — keep that framing when presenting.
- **Cost.** Each video = one extraction agent; each surviving claim = 3 verifier
  agents. ~6 videos + 5 web angles is a sensible default. Scale down for quick asks.
- Transcripts and the manifest live under `/tmp/dr-yt` (override with a 3rd arg to
  the helper). Safe to delete between runs.
- **Requirements:** `yt-dlp` and `ffmpeg` on PATH, plus `python3`. The Workflow tool
  must be available (this skill calls it). Install yt-dlp via `pip install -U yt-dlp`
  or `brew install yt-dlp`, and ffmpeg via `brew install ffmpeg`.
