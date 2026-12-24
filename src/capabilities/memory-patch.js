import { RequestError } from "../workbench/request.js";
import { validateMemory } from "./memory.js";

const scopePairs = [
  ["工作日", "周末"],
  ["室内", "室外"],
  ["线上", "线下"],
  ["国内", "国际"],
  ["本地", "云端"],
];

const unitCategories = [
  ["time_of_day", /(?:[01]?\d|2[0-3])[:：][0-5]\d|[零一二两三四五六七八九十\d]{1,2}点(?:半|[零一二三四五六七八九十\d]{1,2}分)?/gu],
  ["duration", /\d+(?:\.\d+)?\s*(?:毫秒|分钟|小时|秒|天|周|月|年|ms|min|hr|h)\b|\d+(?:\.\d+)?(?:毫秒|分钟|小时|秒|天|周|月|年)/giu],
  ["weight", /\d+(?:\.\d+)?\s*(?:千克|公斤|克|斤|kg|g)\b|\d+(?:\.\d+)?(?:千克|公斤|克|斤)/giu],
  ["length", /\d+(?:\.\d+)?\s*(?:毫米|厘米|千米|公里|米|mm|cm|km|m)\b|\d+(?:\.\d+)?(?:毫米|厘米|千米|公里|米)/giu],
  ["percent", /\d+(?:\.\d+)?%/gu],
  ["currency", /\d+(?:\.\d+)?\s*(?:美元|人民币|元|USD|CNY)/giu],
];

function detectUnitCategories(text) {
  const found = new Set();
  for (const [name, pattern] of unitCategories) {
    pattern.lastIndex = 0;
    if (pattern.test(text)) found.add(name);
  }
  return found;
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let index = 0;
  while ((index = haystack.indexOf(needle, index)) >= 0) {
    count++;
    index++; // Overlapping matches are ambiguous too.
  }
  return count;
}

function spansMultipleSubjects(oldText) {
  if (!oldText.includes("\n")) return false;
  const lines = oldText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 2) return false;
  // Reject patches spanning multiple distinct bullet/record lines with named entity prefixes.
  const subjects = new Set();
  for (const line of lines) {
    const match = line.match(/^(?:[-*•]\s*|\d+[.、]\s*)?([\p{Script=Han}A-Za-z0-9]{1,12}?)(?:[:：]|\s)/u);
    if (match?.[1]) subjects.add(match[1]);
  }
  return subjects.size >= 2;
}

function hasScopeConflict(oldText, newText) {
  for (const [left, right] of scopePairs) {
    const oldHasLeft = oldText.includes(left);
    const oldHasRight = oldText.includes(right);
    const newHasLeft = newText.includes(left);
    const newHasRight = newText.includes(right);
    if (oldHasLeft && !oldHasRight && !newHasLeft && newHasRight) return true;
    if (oldHasRight && !oldHasLeft && !newHasRight && newHasLeft) return true;
  }
  return false;
}

function hasUnitConflict(oldText, newText) {
  const oldUnits = detectUnitCategories(oldText);
  const newUnits = detectUnitCategories(newText);
  if (!oldUnits.size || !newUnits.size) return false;
  for (const category of oldUnits) {
    if (newUnits.has(category)) return false;
  }
  return true;
}

/**
 * Apply a strictly localized, unique-fragment diff to an existing memory note.
 * Always locks the resulting manual edit and keeps summary synchronized with content.
 */
export function applyMemoryPatch(existing, patch) {
  if (!existing || typeof existing.content !== "string") {
    throw new RequestError("notFound", 404);
  }
  const oldText = patch?.oldText;
  const newText = patch?.newText;
  if (typeof oldText !== "string" || typeof newText !== "string" ||
      !oldText.trim() || !newText.trim() || oldText === newText) {
    throw new RequestError("invalidMemory", 400);
  }
  if ((patch.kind != null && patch.kind !== existing.kind) ||
      (patch.title != null && patch.title !== existing.title)) throw new RequestError("invalidMemory", 400);
  if (spansMultipleSubjects(oldText)) {
    throw new RequestError("memoryPatchMultiSubject", 409);
  }
  if (hasScopeConflict(oldText, newText)) {
    throw new RequestError("memoryPatchScopeConflict", 409);
  }
  if (hasUnitConflict(oldText, newText)) {
    throw new RequestError("memoryPatchUnitConflict", 409);
  }
  const matches = countOccurrences(existing.content, oldText);
  if (matches === 0) throw new RequestError("memoryPatchNotFound", 409);
  if (matches > 1) throw new RequestError("memoryPatchAmbiguous", 409);

  const nextContent = existing.content.replace(oldText, () => newText);
  const priorSummary = existing.summary ?? "";
  let nextSummary;
  if (!priorSummary) {
    nextSummary = "";
  } else {
    const summaryMatches = countOccurrences(priorSummary, oldText);
    if (summaryMatches === 1) {
      nextSummary = priorSummary.replace(oldText, () => newText);
    } else if (summaryMatches > 1) {
      throw new RequestError("memoryPatchAmbiguous", 409);
    } else if (priorSummary === existing.content) {
      if (nextContent.length > 160) throw new RequestError("memoryPatchSummaryMismatch", 409);
      nextSummary = nextContent;
    } else {
      // If the summary still contains any literal numeric/time token replaced from oldText, reject stale summary.
      const tokens = oldText.match(/(?:[01]?\d|2[0-3])[:：][0-5]\d|\d+(?:\.\d+)?/gu) ?? [];
      if (tokens.some((token) => !newText.includes(token) && priorSummary.includes(token))) {
        throw new RequestError("memoryPatchSummaryMismatch", 409);
      }
      nextSummary = priorSummary;
    }
  }

  if (patch.summary != null && patch.summary !== nextSummary)
    throw new RequestError("memoryPatchSummaryMismatch", 409);
  return validateMemory({
    kind: patch?.kind ?? existing.kind,
    title: patch?.title ?? existing.title,
    summary: nextSummary,
    content: nextContent,
    locked: true,
  });
}
