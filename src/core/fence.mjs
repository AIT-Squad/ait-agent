/**
 * fence.mjs — CommonMark-style fenced block extraction (line state machine).
 *
 * The old lazy regex stopped at the first inner ``` — a TDD draft carrying a
 * ```yaml target_file block was cut in half. Rules here:
 *   - opening line: ^(`{3,}|~{3,})[ \t]*<info>[ \t]*$ (up to 3 leading spaces)
 *   - closing line: same fence char, length >= the opener, only whitespace
 *     around it — so a 4-backtick outer fence may contain ``` blocks
 *   - fallback (loose): the same, but the closing line may carry trailing text
 *     (` ```` 以上是草稿 `) — real models do this, and a strictly-unclosed
 *     fence used to silently lose the whole draft
 *   - info compare is case/separator-insensitive (AIT-CHUNK / ait_chunk)
 *   - {untagged:true}: also accept a fence whose info is missing/other, as
 *     long as its body carries chunk markers (`<!-- @id:`) — only the caller
 *     opts into this, so plain ```python blocks are still ignored
 *   - an unclosed fence is invalid (never returned)
 *   - several matching fences → the longest body wins (legacy semantics)
 */

const OPEN_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`]*)[ \t]*$/;
const CLOSE_STRICT = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const CLOSE_LOOSE = /^ {0,3}(`{3,}|~{3,})/;
/** Body marker that makes an info-less fence trustworthy as a chunk draft. */
const CHUNK_HINT = /<!--\s*@id:/i;

const normInfo = (s) => String(s ?? "").toLowerCase().replace(/_/g, "-");

/**
 * Collect every closed fence block.
 * @returns {{info: string, body: string}[]}
 */
function blocks(text, closeRe) {
  const out = [];
  const lines = text.split(/\r?\n/);
  let open = null; // {char, len, info, start}
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!open) {
      const m = OPEN_RE.exec(line);
      if (m) open = { char: m[1][0], len: m[1].length, info: m[2], start: i + 1 };
      continue;
    }
    const close = closeRe.exec(line);
    if (close && close[1][0] === open.char && close[1].length >= open.len) {
      out.push({ info: open.info, body: lines.slice(open.start, i).join("\n") });
      open = null;
    }
  }
  return out;
}

const longest = (bodies) => {
  const kept = bodies.map((b) => b.trim()).filter(Boolean);
  if (!kept.length) return null;
  return kept.reduce((a, b) => (b.length > a.length ? b : a));
};

/**
 * @param {string} text
 * @param {string} info fence info string, e.g. "ait-chunk" or "code"
 * @param {{untagged?: boolean}} [opts]
 * @returns {string|null} trimmed body of the longest closed matching fence
 */
export function extractFence(text, info, opts = {}) {
  if (typeof text !== "string" || !text) return null;
  const want = normInfo(info);
  // 1) strict closing line, 2) closing line with trailing prose (real-model drift)
  for (const closeRe of [CLOSE_STRICT, CLOSE_LOOSE]) {
    const hit = longest(
      blocks(text, closeRe)
        .filter((b) => normInfo(b.info) === want)
        .map((b) => b.body),
    );
    if (hit) return hit;
  }
  if (!opts.untagged) return null;
  // 3) no info (or a different one) but the body is clearly chunk markdown
  for (const closeRe of [CLOSE_STRICT, CLOSE_LOOSE]) {
    const hit = longest(
      blocks(text, closeRe)
        .filter((b) => CHUNK_HINT.test(b.body))
        .map((b) => b.body),
    );
    if (hit) return hit;
  }
  return null;
}
