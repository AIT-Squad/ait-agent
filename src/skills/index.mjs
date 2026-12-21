/**
 * skills/index.mjs — plan1 第九版本：agent 内的最小 skill 注册表。
 *
 * skill 是「按任务意图注入讨论上下文的文本能力包」，不是 LLM 宿主的自动发现插件：
 * pi 适配器仍保持 noSkills:true（安全边界），由 session-service 在构造讨论上下文时
 * 按 intent 选出 skill 文本并作为 `[AIT skill · <name>]` 块注入（见 prompts.mjs）。
 * 这里只做一张静态表与两个纯函数，不引入加载器 / 插件机制。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));

/** skill 名 → 正文文件（相对本目录）。 */
export const SKILLS = Object.freeze({
  "ait-fsd-decompose": "fsd-decompose.md",
});

const cache = new Map();

/** 读取 skill 正文（首次读后缓存；缺失返回 null，注入侧跳过）。 */
export function skillText(name) {
  const file = SKILLS[name];
  if (!file) return null;
  if (cache.has(name)) return cache.get(name);
  let text = null;
  try {
    text = fs.readFileSync(path.join(DIR, file), "utf8");
  } catch {
    text = null;
  }
  cache.set(name, text);
  return text;
}

/**
 * 按讨论意图选出本轮要注入的 skill（唯一判定，不区分命令来自手输还是主图表单装配）。
 * @param {{operation?: string}|null|undefined} intent session-service 的 task.intent
 * @returns {string[]}
 */
export function resolveSkills(intent) {
  if (!intent || typeof intent !== "object") return [];
  return intent.operation === "decompose" ? ["ait-fsd-decompose"] : [];
}
