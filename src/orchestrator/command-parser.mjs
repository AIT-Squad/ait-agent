/**
 * command-parser — pure functions turning chat input into a CommandIntent.
 * Never touches a shell: tokens become argv items for the whitelist in
 * commands.mjs, which re-validates every one of them.
 *
 * Syntax:
 *   /ait <layer> create [<root-id>] [--parent <chunk-id>] [--action add|modify]
 *                       [--version <v>] "<意图>"
 *   /ait fsd decompose <[FSD]-parent:split> <[FSD]-child> "<意图>"
 *   /ait codegen [prepare] <[TDD]-id> [--version <v>] ["<说明>"]
 *   /ait abort                       (control: jump the queue, no history)
 *   /ait <any whitelisted command>      (state / search / deps / confirm …)
 *   /ait | /ait help
 * Anything not starting with "/ait" is plain chat text for the LLM.
 *
 * Quotes: "…", '…' and “…” group words; inside "…" backslash escapes \" and \\.
 */
import { CHUNK_ID_RE, CODEGEN_OWNER_RE, ROOT_ID_RE, VERSION_RE } from "../core/guard.mjs";

const MAX_TEXT = 1_500_000;
const MAX_TOKENS = 64;
const LAYERS = new Set(["prd", "fsd", "tdd"]);
const PAIRS = { '"': '"', "'": "'", "“": "”" };

/**
 * @returns {{ok: true, tokens: string[]} | {ok: false, error: string}}
 */
export function tokenize(input) {
  const tokens = [];
  let cur = "";
  let has = false;
  let quote = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === PAIRS[quote]) {
        quote = null;
      } else if (quote === '"' && ch === "\\" && (input[i + 1] === '"' || input[i + 1] === "\\")) {
        cur += input[++i];
      } else {
        cur += ch;
      }
      continue;
    }
    if (PAIRS[ch]) {
      quote = ch;
      has = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (has) tokens.push(cur);
      cur = "";
      has = false;
      continue;
    }
    cur += ch;
    has = true;
  }
  if (quote) return { ok: false, error: `引号未闭合（${quote}）` };
  if (has) tokens.push(cur);
  if (tokens.length > MAX_TOKENS) return { ok: false, error: `参数过多（上限 ${MAX_TOKENS}）` };
  return { ok: true, tokens };
}

/** @returns {{type: "text", text: string} | {type: "command", tokens: string[], raw: string} | {type: "error", code: string, message: string}} */
export function parseInput(text) {
  if (typeof text !== "string" || !text.trim()) return { type: "error", code: "BAD_ARGS", message: "empty message" };
  if (text.length > MAX_TEXT) return { type: "error", code: "BAD_ARGS", message: `消息过长（上限 ${MAX_TEXT} 字符）` };
  const raw = text.trim();
  if (!/^\/ait(\s|$)/.test(raw)) return { type: "text", text: raw };
  const t = tokenize(raw.slice(4));
  if (!t.ok) return { type: "error", code: "BAD_ARGS", message: t.error };
  return { type: "command", tokens: t.tokens, raw };
}

function bad(message) {
  return { type: "error", code: "BAD_ARGS", message };
}

/** Split tokens into known flags + positionals; unknown flags are errors. */
function splitFlags(tokens, allowed) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i];
    if (tk.startsWith("--")) {
      if (!allowed.includes(tk)) return { error: `不支持的参数 ${tk}` };
      if (tk in flags) return { error: `参数 ${tk} 重复` };
      const v = tokens[++i];
      if (v === undefined) return { error: `参数 ${tk} 缺少取值` };
      flags[tk] = v;
    } else {
      positionals.push(tk);
    }
  }
  return { flags, positionals };
}

/**
 * tokens (after "/ait") → CommandIntent:
 *   {type:"help"}
 *   {type:"discussion", layer, chunkId|null, parent|null, action|null, version|null, text}
 *   {type:"codegen", tdd, version|null, text}
 *   {type:"exec", args}
 *   {type:"error", code, message}
 */
export function toIntent(tokens) {
  if (!tokens.length || (tokens.length === 1 && ["help", "-h", "--help"].includes(tokens[0]))) return { type: "help" };
  const [a, b, ...rest] = tokens;

  if (a === "abort" && b === undefined) {
    // control command: jumps the queue, never enters history
    return { type: "control", command: "abort" };
  }

  if (LAYERS.has(a) && b === "create") {
    const s = splitFlags(rest, ["--parent", "--action", "--version"]);
    if (s.error) return bad(s.error);
    const { flags, positionals } = s;
    let chunkId = null;
    if (positionals.length && /^\[(PRD|FSD|TDD)\]-/.test(positionals[0])) {
      chunkId = positionals.shift();
      if (!ROOT_ID_RE.test(chunkId)) return bad(`chunk id ${chunkId} 非法（create 需要根 chunk id，如 [${a.toUpperCase()}]-name）`);
      if (!chunkId.startsWith(`[${a.toUpperCase()}]-`)) return bad(`${a} create 的目标必须是 [${a.toUpperCase()}]- 开头的 chunk`);
    }
    const parent = flags["--parent"] ?? null;
    if (parent !== null && !CHUNK_ID_RE.test(parent)) return bad(`--parent ${parent} 不是合法 chunk id`);
    const action = flags["--action"] ?? null;
    if (action !== null && action !== "add" && action !== "modify") return bad("--action 只能是 add 或 modify");
    const version = flags["--version"] ?? null;
    if (version !== null && !VERSION_RE.test(version)) return bad(`--version ${version} 非法`);
    return { type: "discussion", layer: a, chunkId, parent, action, version, text: positionals.join(" ") };
  }

  if (a === "fsd" && b === "decompose") {
    const s = splitFlags(rest, ["--action", "--version"]);
    if (s.error) return bad(s.error);
    const [parent, child, ...words] = s.positionals;
    if (!parent || !CHUNK_ID_RE.test(parent) || !parent.startsWith("[FSD]-")) return bad("用法：/ait fsd decompose <[FSD]-parent:split> <[FSD]-child> \"<意图>\"");
    if (!child || !ROOT_ID_RE.test(child) || !child.startsWith("[FSD]-")) return bad("缺少或非法的子 FSD 根 id（如 [FSD]-child）");
    const action = s.flags["--action"] ?? null;
    if (action !== null && action !== "add" && action !== "modify") return bad("--action 只能是 add 或 modify");
    const version = s.flags["--version"] ?? null;
    if (version !== null && !VERSION_RE.test(version)) return bad(`--version ${version} 非法`);
    return { type: "discussion", layer: "fsd", chunkId: child, parent, action, version, text: words.join(" ") };
  }

  if (a === "codegen" && (b === "prepare" || b === "start" || (b && /^\[(TDD|FSD)\]-/.test(b)))) {
    const s = splitFlags(b.startsWith("[") ? [b, ...rest] : rest, ["--version"]);
    if (s.error) return bad(s.error);
    const [tdd, ...words] = s.positionals;
    if (!tdd || !CODEGEN_OWNER_RE.test(tdd)) return bad("用法：/ait codegen prepare <[TDD]-id | [FSD]-id:TEST | [TDD]-id:TEST> [--version <v>]");
    const version = s.flags["--version"] ?? null;
    if (version !== null && !VERSION_RE.test(version)) return bad(`--version ${version} 非法`);
    return { type: "codegen", tdd, version, text: words.join(" ") };
  }

  return { type: "exec", args: tokens };
}
