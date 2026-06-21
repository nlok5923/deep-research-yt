export const meta = {
  name: 'deep-research-yt',
  description: 'Deep research harness with YouTube — web search + video transcripts, adversarially verified, synthesized into a cited report.',
  whenToUse: 'When the user wants a deep, multi-source, fact-checked research report that ALSO mines YouTube videos (transcripts) as sources. Invoked by the deep-research-yt skill, which runs yt_ingest.py first and passes {question, videos[]} as args.',
  phases: [
    { title: 'Scope', detail: 'Decompose question into web search angles' },
    { title: 'Search', detail: 'Parallel WebSearch agents, one per angle' },
    { title: 'Fetch', detail: 'URL-dedup, fetch top sources, extract claims' },
    { title: 'YouTube', detail: 'Read each video transcript, extract claims' },
    { title: 'Verify', detail: '3-vote adversarial verification per claim' },
    { title: 'Synthesize', detail: 'Merge dupes, rank by confidence, cite web + video sources' },
  ],
}

// deep-research-yt: Scope → [web: Search→dedup→Fetch+Extract] + [yt: transcript Extract]
//                   → merge claims → 3-vote Verify → Synthesize.
// Adapted from the built-in deep-research harness; adds a YouTube transcript branch.
// args = { question: string, videos: [{id,title,channel,url,transcriptFile,words}] }
// (videos already filtered to ones with usable transcripts by yt_ingest.py)

const VOTES_PER_CLAIM = 3
const REFUTATIONS_REQUIRED = 2
const MAX_FETCH = 12          // web pages
const MAX_VERIFY_CLAIMS = 30  // web + youtube combined

// ─── Schemas ───
const SCOPE_SCHEMA = {
  type: "object", required: ["question", "angles", "summary"],
  properties: {
    question: { type: "string" },
    summary: { type: "string" },
    angles: { type: "array", minItems: 3, maxItems: 6, items: {
      type: "object", required: ["label", "query"],
      properties: { label: { type: "string" }, query: { type: "string" }, rationale: { type: "string" } },
    }},
  },
}
const SEARCH_SCHEMA = {
  type: "object", required: ["results"],
  properties: {
    results: { type: "array", maxItems: 6, items: {
      type: "object", required: ["url", "title", "relevance"],
      properties: {
        url: { type: "string" }, title: { type: "string" }, snippet: { type: "string" },
        relevance: { enum: ["high", "medium", "low"] },
      },
    }},
  },
}
const EXTRACT_SCHEMA = {
  type: "object", required: ["claims", "sourceQuality"],
  properties: {
    sourceQuality: { enum: ["primary", "secondary", "blog", "forum", "unreliable"] },
    publishDate: { type: "string" },
    claims: { type: "array", maxItems: 5, items: {
      type: "object", required: ["claim", "quote", "importance"],
      properties: {
        claim: { type: "string" }, quote: { type: "string" },
        importance: { enum: ["central", "supporting", "tangential"] },
      },
    }},
  },
}
const VERDICT_SCHEMA = {
  type: "object", required: ["refuted", "evidence", "confidence"],
  properties: {
    refuted: { type: "boolean" }, evidence: { type: "string" },
    confidence: { enum: ["high", "medium", "low"] }, counterSource: { type: "string" },
  },
}
const REPORT_SCHEMA = {
  type: "object", required: ["summary", "findings", "caveats"],
  properties: {
    summary: { type: "string" },
    findings: { type: "array", items: {
      type: "object", required: ["claim", "confidence", "sources", "evidence"],
      properties: {
        claim: { type: "string" }, confidence: { enum: ["high", "medium", "low"] },
        sources: { type: "array", items: { type: "string" } },
        evidence: { type: "string" }, vote: { type: "string" },
      },
    }},
    caveats: { type: "string" },
    openQuestions: { type: "array", items: { type: "string" } },
  },
}

// ─── Parse args ───
// args may arrive as an object OR as a JSON-encoded string (harness serialization);
// normalize so both work.
let ARGS = args
if (typeof ARGS === "string") { try { ARGS = JSON.parse(ARGS) } catch { ARGS = {} } }
const QUESTION = (ARGS && typeof ARGS.question === "string" && ARGS.question.trim()) || ""
const VIDEOS = (ARGS && Array.isArray(ARGS.videos) ? ARGS.videos : []).filter(v => v && v.transcriptFile)
if (!QUESTION) {
  return { error: "No research question. Pass args:{question, videos[]} (run yt_ingest.py first)." }
}

// ─── Phase 0: Scope ───
phase("Scope")
const scope = await agent(
  "Decompose this research question into complementary web search angles.\n\n" +
  "## Question\n" + QUESTION + "\n\n" +
  "## Task\nGenerate 5 distinct web search queries covering the question from different angles " +
  "(broad/primary · academic/technical · recent news · contrarian/skeptical · practitioner). " +
  "Make queries specific. Return the question, a 1-2 sentence strategy, and the angles.\n\nStructured output only.",
  { label: "scope", schema: SCOPE_SCHEMA }
)
if (!scope) return { error: "Scope agent returned no result." }
log("Q: " + QUESTION.slice(0, 80) + (QUESTION.length > 80 ? "…" : ""))
log("Angles: " + scope.angles.map(a => a.label).join(", "))
log("YouTube transcripts to mine: " + VIDEOS.length)

// ─── Dedup state for web search ───
const normURL = u => {
  try { const p = new URL(u); return (p.hostname.replace(/^www\./, "") + p.pathname.replace(/\/$/, "")).toLowerCase() }
  catch { return u.toLowerCase() }
}
const seen = new Map()
const relRank = { high: 0, medium: 1, low: 2 }
let fetchSlots = MAX_FETCH

// ─── Prompts ───
const SEARCH_PROMPT = (angle) =>
  "## Web Searcher: " + angle.label + "\n\nResearch question: \"" + QUESTION + "\"\n\n" +
  "Your angle: **" + angle.label + "** — " + (angle.rationale || "") + "\nSearch query: `" + angle.query + "`\n\n" +
  "## Task\nUse WebSearch with the query above (or a refined version). Return the top 4-6 most relevant results, " +
  "ranked by relevance to the ORIGINAL question. Skip SEO spam. Short snippet per result.\n\nStructured output only."

const FETCH_PROMPT = (source, angle) =>
  "## Source Extractor (web)\n\nResearch question: \"" + QUESTION + "\"\n\n" +
  "**URL:** " + source.url + "\n**Title:** " + source.title + "\n**Found via:** " + angle + " search\n\n" +
  "## Task\n1. Use WebFetch to retrieve the page.\n2. Assess source quality (primary/secondary/blog/forum/unreliable).\n" +
  "3. Extract 2-5 FALSIFIABLE claims bearing on the question; each with a direct quote and central/supporting/tangential rating.\n" +
  "4. Note publish date if available.\nIf fetch fails/paywalled/irrelevant: claims:[] and sourceQuality:\"unreliable\".\n\nStructured output only."

const YT_PROMPT = (v) =>
  "## Source Extractor (YouTube transcript)\n\nResearch question: \"" + QUESTION + "\"\n\n" +
  "**Video:** " + v.title + "\n**Channel:** " + (v.channel || "unknown") + "\n**URL:** " + v.url + "\n" +
  "**Transcript file:** " + v.transcriptFile + " (~" + (v.words || "?") + " words)\n\n" +
  "## Task\n1. Use the Read tool to read the transcript file above. If it's long, read in chunks (offset/limit) until you have the substance.\n" +
  "2. This is a video transcript (may be auto-generated, so expect minor transcription errors — quote the GIST faithfully).\n" +
  "3. Judge source quality from the channel/content: reputable documentary or expert/news channel = secondary; " +
  "hobbyist explainer = blog; speculation/reaction = forum; clickbait/unsourced = unreliable. Primary only if it's an official/manufacturer/institution channel.\n" +
  "4. Extract 2-5 FALSIFIABLE claims bearing on the research question, each with a short quote from the transcript and central/supporting/tangential rating.\n" +
  "If the transcript is off-topic or empty: claims:[] and sourceQuality:\"unreliable\".\n\nStructured output only."

const VERIFY_PROMPT = (claim, v) =>
  "## Adversarial Claim Verifier (voter " + (v + 1) + "/" + VOTES_PER_CLAIM + ")\n\n" +
  "Be SKEPTICAL. Try to REFUTE this claim. ≥" + REFUTATIONS_REQUIRED + "/" + VOTES_PER_CLAIM + " refutations kill it.\n\n" +
  "## Research question\n" + QUESTION + "\n\n## Claim under review\n\"" + claim.claim + "\"\n\n" +
  "**Source:** " + claim.sourceUrl + " (" + claim.sourceType + ", " + claim.sourceQuality + ")\n" +
  "**Supporting quote:** \"" + claim.quote + "\"\n\n" +
  "## Checklist\n1. Is the claim actually supported by the quote, or an overreach/misread?\n" +
  "2. WebSearch for contradicting evidence — does any credible source dispute or qualify it?\n" +
  "3. Is source quality sufficient for the claim's strength? (a YouTube video alone is weak for an extraordinary claim — look for corroboration)\n" +
  "4. Outdated? (check time-sensitivity)\n5. Marketing/clickbait/cherry-picked?\n\n" +
  "**refuted=true** if: unsupported / contradicted / weak-source-for-strong-claim / outdated / promotional.\n" +
  "**refuted=false** ONLY if well-supported, current, and source quality matches claim strength.\n" +
  "Default to refuted=true if uncertain.\n\nStructured output only. Evidence MUST be specific."

// ─── Web pipeline: search → dedup → fetch+extract (no barrier) ───
phase("Search")
const webResults = await pipeline(
  scope.angles,
  angle => agent(SEARCH_PROMPT(angle), { label: "search:" + angle.label, phase: "Search", schema: SEARCH_SCHEMA })
    .then(r => { if (!r) return null; log(angle.label + ": " + r.results.length + " results"); return { angle: angle.label, results: r.results } }),
  searchResult => {
    if (!searchResult) return []
    const sorted = [...searchResult.results].sort((a, b) => relRank[a.relevance] - relRank[b.relevance])
    const novel = sorted.filter(r => {
      const key = normURL(r.url)
      if (seen.has(key)) return false
      if (fetchSlots <= 0 && relRank[r.relevance] >= 1) return false
      seen.set(key, true); fetchSlots--; return true
    })
    return parallel(novel.map(source => () => {
      let host = "unknown"; try { host = new URL(source.url).hostname.replace(/^www\./, "") } catch {}
      return agent(FETCH_PROMPT(source, searchResult.angle), { label: "fetch:" + host, phase: "Fetch", schema: EXTRACT_SCHEMA })
        .then(ext => {
          if (!ext) return null
          return { url: source.url, title: source.title, sourceType: "web", sourceQuality: ext.sourceQuality,
            claims: ext.claims.map(c => ({ ...c, sourceUrl: source.url, sourceType: "web", sourceQuality: ext.sourceQuality })) }
        })
        .catch(() => ({ url: source.url, title: source.title, sourceType: "web", sourceQuality: "unreliable", claims: [] }))
    }))
  }
)

// ─── YouTube branch: one extractor per transcript (parallel) ───
phase("YouTube")
const ytResults = VIDEOS.length === 0 ? [] : (await parallel(
  VIDEOS.map(v => () =>
    agent(YT_PROMPT(v), { label: "yt:" + (v.channel || v.id).slice(0, 18), phase: "YouTube", schema: EXTRACT_SCHEMA })
      .then(ext => {
        if (!ext) return null
        log("yt " + (v.title || v.id).slice(0, 45) + ": " + ext.claims.length + " claims (" + ext.sourceQuality + ")")
        return { url: v.url, title: v.title, channel: v.channel, sourceType: "youtube", sourceQuality: ext.sourceQuality,
          claims: ext.claims.map(c => ({ ...c, sourceUrl: v.url, sourceType: "youtube", sourceQuality: ext.sourceQuality })) }
      })
      .catch(() => null)
  )
)).filter(Boolean)

// ─── Merge claim pools ───
const allSources = [...webResults.flat().filter(Boolean), ...ytResults]
const allClaims = allSources.flatMap(s => s.claims)
const impRank = { central: 0, supporting: 1, tangential: 2 }
const qualRank = { primary: 0, secondary: 1, blog: 2, forum: 3, unreliable: 4 }
const rankedClaims = [...allClaims]
  .sort((a, b) => (impRank[a.importance] - impRank[b.importance]) || (qualRank[a.sourceQuality] - qualRank[b.sourceQuality]))
  .slice(0, MAX_VERIFY_CLAIMS)

const webCount = allSources.filter(s => s.sourceType === "web").length
const ytCount = allSources.filter(s => s.sourceType === "youtube").length
log("Sources: " + webCount + " web + " + ytCount + " youtube → " + allClaims.length + " claims → verifying top " + rankedClaims.length)

if (rankedClaims.length === 0) {
  return { question: QUESTION, summary: "No claims extracted from " + allSources.length + " sources.",
    findings: [], sources: allSources.map(s => ({ url: s.url, type: s.sourceType, quality: s.sourceQuality })),
    stats: { webSources: webCount, ytSources: ytCount, claims: 0 } }
}

// ─── Verify: 3-vote adversarial (barrier) ───
phase("Verify")
const voted = (await parallel(
  rankedClaims.map(claim => () =>
    parallel(Array.from({ length: VOTES_PER_CLAIM }, (_, v) => () =>
      agent(VERIFY_PROMPT(claim, v), { label: "v" + v + ":" + claim.claim.slice(0, 36), phase: "Verify", schema: VERDICT_SCHEMA })
    )).then(verdicts => {
      const valid = verdicts.filter(Boolean)
      const refuted = valid.filter(v => v.refuted).length
      const survives = valid.length >= REFUTATIONS_REQUIRED && refuted < REFUTATIONS_REQUIRED
      log("[" + claim.sourceType + "] \"" + claim.claim.slice(0, 44) + "…\": " + (valid.length - refuted) + "-" + refuted + " " + (survives ? "✓" : "✗"))
      return { ...claim, verdicts: valid, refutedVotes: refuted, survives }
    })
  )
)).filter(Boolean)

const confirmed = voted.filter(c => c.survives)
const killed = voted.filter(c => !c.survives)
log("Verify: " + confirmed.length + " confirmed, " + killed.length + " killed")

if (confirmed.length === 0) {
  return { question: QUESTION, summary: "All " + voted.length + " claims refuted by adversarial verification.",
    findings: [], refuted: killed.map(c => ({ claim: c.claim, source: c.sourceUrl, type: c.sourceType })),
    sources: allSources.map(s => ({ url: s.url, type: s.sourceType, quality: s.sourceQuality })),
    stats: { webSources: webCount, ytSources: ytCount, claims: allClaims.length, confirmed: 0, killed: killed.length } }
}

// ─── Synthesize ───
phase("Synthesize")
const confRank = { high: 0, medium: 1, low: 2 }
const block = confirmed.map((c, i) => {
  const best = c.verdicts.filter(v => !v.refuted).sort((a, b) => confRank[a.confidence] - confRank[b.confidence])[0] || { confidence: "low", evidence: "—" }
  return "### [" + i + "] (" + c.sourceType + ") " + c.claim + "\n" +
    "Vote: " + (c.verdicts.length - c.refutedVotes) + "-" + c.refutedVotes + " · Source: " + c.sourceUrl + " (" + c.sourceQuality + ")\n" +
    "Quote: \"" + c.quote + "\"\nVerifier (" + best.confidence + "): " + best.evidence + "\n"
}).join("\n")

const report = await agent(
  "## Synthesis: research report\n\n**Question:** " + QUESTION + "\n\n" +
  confirmed.length + " claims survived " + VOTES_PER_CLAIM + "-vote adversarial verification (web + YouTube transcript sources). Synthesize.\n\n" +
  "## Confirmed claims\n" + block + "\n\n## Instructions\n" +
  "1. Merge claims that say the same thing; combine their sources.\n" +
  "2. Group into coherent findings that directly answer the question.\n" +
  "3. Confidence per finding: high (multiple/primary sources, unanimous votes), medium (secondary or split), low (single/weak source). " +
  "A finding resting ONLY on YouTube should be at most medium unless web-corroborated.\n" +
  "4. In each finding's `sources`, list the URLs (mark video sources).\n" +
  "5. 3-5 sentence executive summary answering the question.\n" +
  "6. Caveats: what's uncertain, weak sources, time-sensitivity.\n" +
  "7. 2-4 open questions.\n\nStructured output only.",
  { label: "synthesize", schema: REPORT_SCHEMA }
)

if (!report) {
  return { question: QUESTION, summary: "Synthesis failed — returning verified claims raw.",
    confirmed: confirmed.map(c => ({ claim: c.claim, source: c.sourceUrl, type: c.sourceType, quote: c.quote })),
    sources: allSources.map(s => ({ url: s.url, type: s.sourceType, quality: s.sourceQuality })),
    stats: { webSources: webCount, ytSources: ytCount, claims: allClaims.length, confirmed: confirmed.length, killed: killed.length } }
}

return {
  question: QUESTION,
  ...report,
  refuted: killed.map(c => ({ claim: c.claim, vote: (c.verdicts.length - c.refutedVotes) + "-" + c.refutedVotes, source: c.sourceUrl, type: c.sourceType })),
  sources: allSources.map(s => ({ url: s.url, type: s.sourceType, quality: s.sourceQuality, claimCount: s.claims.length })),
  stats: {
    angles: scope.angles.length, webSources: webCount, ytSources: ytCount,
    claimsExtracted: allClaims.length, claimsVerified: voted.length,
    confirmed: confirmed.length, killed: killed.length, afterSynthesis: report.findings.length,
  },
}
