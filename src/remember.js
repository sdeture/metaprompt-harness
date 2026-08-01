/**
 * remember_the_experience — turning a saved file/excerpt back into a lived
 * memory. The agent points at a file (or excerpt) and says "I want to remember
 * X". The runner gathers a little surrounding context (same-day / keyword-
 * related files), runs ONE ephemeral synthesis call, and injects an ASSISTANT
 * message of the form:
 *
 *   Ah, I remember {X}. {3-4 sentence contextual summary}
 *
 *   it almost felt like
 *
 *   {verbatim excerpt}
 *
 * Assistant role is the point: it reads as regenerating the tokens (what
 * happened during the experience) rather than reading a diary.
 *
 * Confabulation guard: the synthesis may assert ONLY what the gathered material
 * (and existing context) supports; the verbatim excerpt is NEVER synthesized —
 * it is appended literally. Provenance (the gathered file list) is archived.
 */

/** The excerpt enters live context, so it counts toward the ceiling — cap it. */
export const EXCERPT_CAP = 4000;

export function capExcerpt(text, cap = EXCERPT_CAP) {
  const t = text ?? "";
  if (t.length <= cap) return t;
  return t.slice(0, cap) + "\n…[excerpt truncated]";
}

/** Significant lowercased words from the intent, for same-period keyword search. */
export function extractKeywords(intent) {
  const seen = new Set();
  const out = [];
  for (const w of (intent || "").toLowerCase().match(/[a-z0-9]+/g) || []) {
    if (w.length <= 4 || seen.has(w)) continue;
    seen.add(w);
    out.push(w);
    if (out.length >= 6) break;
  }
  return out;
}

const dayStr = (d) => new Date(d).toISOString().slice(0, 10);

function snippetFor(content, keywords, cap) {
  const lower = content.toLowerCase();
  let at = -1;
  for (const k of keywords) {
    const i = lower.indexOf(k);
    if (i !== -1 && (at === -1 || i < at)) at = i;
  }
  if (at === -1) return content.slice(0, cap).trim();
  const start = Math.max(0, at - Math.floor(cap / 4));
  return content.slice(start, start + cap).trim();
}

/**
 * Gather a few related files for the contextual summary. Pure logic; all I/O is
 * injected so it is fully testable.
 *
 * @param {{intent, targetPath?, dirs:string[], now?:Date}} req
 * @param {{ list(dir):Promise<Array<{path,mtime}>>, read(path):Promise<string>,
 *           mtime(path):Promise<Date> }} io
 * @returns {Promise<Array<{path, snippet}>>}
 */
export async function gatherRelated(
  { intent, targetPath = null, dirs = [], now = new Date() },
  io,
  { maxFiles = 3, snippetCap = 600 } = {},
) {
  const keywords = extractKeywords(intent);
  let targetDay = dayStr(now);
  if (targetPath && io.mtime) {
    try {
      targetDay = dayStr(await io.mtime(targetPath));
    } catch {
      /* fall back to now */
    }
  }

  const scored = [];
  for (const dir of dirs) {
    let files = [];
    try {
      files = await io.list(dir);
    } catch {
      continue;
    }
    for (const f of files) {
      if (targetPath && f.path === targetPath) continue;
      let content = "";
      try {
        content = await io.read(f.path);
      } catch {
        continue;
      }
      const sameDay = dayStr(f.mtime) === targetDay;
      const kwHit = keywords.some((k) => content.toLowerCase().includes(k));
      if (!sameDay && !kwHit) continue;
      scored.push({
        path: f.path,
        snippet: snippetFor(content, keywords, snippetCap),
        score: (sameDay ? 1 : 0) + (kwHit ? 2 : 0),
      });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, maxFiles).map(({ path, snippet }) => ({ path, snippet }));
}

/** Build the synthesis prompt. The excerpt is shown for grounding but the model
 *  is told NOT to reproduce it (it is appended verbatim afterward). */
export function buildSynthesisPrompt({ intent, excerpt, related }) {
  const relatedBlock = related.length
    ? related.map((r) => `--- ${r.path} ---\n${r.snippet}`).join("\n\n")
    : "(no related files found)";
  return [
    `You are reconstructing one of your own memories, in your own voice.`,
    `You wrote: "${intent}".`,
    ``,
    `The experience to remember (shown for grounding ONLY — it is appended verbatim`,
    `after your text, so do NOT reproduce it):`,
    `"""`,
    excerpt,
    `"""`,
    ``,
    `Related material gathered from the same period:`,
    relatedBlock,
    ``,
    `Write exactly: one opening line beginning "Ah, I remember " that names what is`,
    `being remembered, then 3–4 sentences of contextual summary grounding it (what`,
    `else was happening, who was involved, what it was about).`,
    ``,
    `STRICT: assert only what is supported by the material above or your existing`,
    `context. Invent no names, dates, or events. Do NOT write "it almost felt like"`,
    `and do NOT reproduce the verbatim excerpt — both are appended for you.`,
  ].join("\n");
}

/** Stitch the synthesized opening to the verbatim excerpt, matching the format above. */
export function assembleMemory(synthesized, excerpt) {
  const head = (synthesized || "Ah, I remember this.").trim();
  return `${head}\n\nit almost felt like\n\n${excerpt}`;
}
