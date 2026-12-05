import {
  type Language, type Span, type Sentence, type SegmentAnalysis, type Mention,
  type Quantity, type Glossary, type CatalogEntry, type PromiseAnalysis,
  type PromiseClaim, type ConditionTree, type ConditionNode,
  type QuantityConditionAtom, type SpecExclusion, type ConditionScopeAmbiguity,
  type BoundaryOperator, type ConditionChangeDetail,
  compareSpans, contains, overlaps,
} from './model.js';
import { normalize } from './text.js';
import { numericPattern, parseNumericValue, matchUnitSuffix, findUnitNear, equivalent } from './quantities.js';
import { digest } from './signature.js';

/* ------------------------------------------------------------------ */
/* 多语言条件标记词表：只在数值附近的窗口内匹配，避免普通词语误触发。      */
/* ------------------------------------------------------------------ */

interface MarkerDef {
  op: BoundaryOperator;
  forms: string[];
}

const prefixMarkers: Record<Language, MarkerDef[]> = {
  zh: [
    { op: 'gte', forms: ['至少', '不少于', '不低于', '满', '达到', '达'] },
    { op: 'gt', forms: ['超过', '超出', '多于', '大于', '高于'] },
    { op: 'lt', forms: ['少于', '不足', '不满', '低于', '不到', '小于'] },
    { op: 'lte', forms: ['不超过', '至多', '最多', '不高于'] },
    { op: 'eq', forms: ['等于', '正好'] },
  ],
  en: [
    { op: 'gte', forms: ['at least', 'no fewer than', 'no less than', 'not less than', 'minimum', 'min', 'orders of', 'order of'] },
    { op: 'gt', forms: ['more than', 'greater than', 'exceeds', 'exceeding', 'over', 'above'] },
    { op: 'lt', forms: ['less than', 'fewer than', 'under', 'below'] },
    { op: 'lte', forms: ['no more than', 'at most', 'maximum', 'max', 'up to'] },
    { op: 'eq', forms: ['exactly', 'equal to'] },
  ],
  es: [
    { op: 'gte', forms: ['al menos', 'no menos de', 'mayor o igual', 'a partir de', 'mínimo', 'minimo', 'mín.', 'min.'] },
    { op: 'gt', forms: ['más de', 'mas de', 'superior a', 'mayor que', 'por encima de', 'más que', 'mas que'] },
    { op: 'lt', forms: ['menos de', 'inferior a', 'por debajo de', 'menor que'] },
    { op: 'lte', forms: ['no más de', 'no mas de', 'como máximo', 'como maximo', 'máximo', 'maximo', 'hasta'] },
    { op: 'eq', forms: ['exactamente', 'igual a'] },
  ],
};

const suffixMarkers: Record<Language, MarkerDef[]> = {
  zh: [
    { op: 'gte', forms: ['及以上', '或以上', '以上', '起'] },
    { op: 'gt', forms: ['以上'] },
    { op: 'lt', forms: ['以下'] },
    { op: 'lte', forms: ['及以下', '或以下', '以下', '为止'] },
  ],
  en: [
    { op: 'gte', forms: ['or more', 'or above', 'and up', 'or greater'] },
    { op: 'gt', forms: ['or more than'] },
    { op: 'lt', forms: ['or less', 'or fewer'] },
    { op: 'lte', forms: ['or less', 'or fewer'] },
  ],
  es: [
    { op: 'gte', forms: ['o más', 'o mas', 'y más', 'y mas', 'o superior'] },
    { op: 'lt', forms: ['o menos', 'o inferior'] },
    { op: 'lte', forms: ['o máximo', 'o maximo'] },
  ],
};

const benefitCues: Record<Language, RegExp> = {
  zh: /赠|送|免费|获|享|得|优惠|福利|礼遇/u,
  en: /\b(?:get|receive|receives|free|bonus|gift|reward|enjoy|eligible)\b/iu,
  es: /\b(?:regalo|gratis|recibe|recibir|obtén|obtiene|disfruta|beneficio|bono|caja)\b/iu,
};

const andConnectors: Record<Language, string[]> = {
  zh: ['并且', '而且', '同时', '以及', '且', '和', '与', '及'],
  en: ['and', 'as well as'],
  es: ['y', 'e'],
};

const orConnectors: Record<Language, string[]> = {
  zh: ['或者', '或是', '要么', '或'],
  en: ['or', 'either'],
  es: ['o', 'u'],
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isLatinLetter(value: string | undefined): boolean {
  return !!value && /[\p{L}\p{M}]/u.test(value);
}

interface MarkerHit {
  op: BoundaryOperator;
  form: string;
  start: number;
  end: number;
}

function markerHits(window: string, defs: MarkerDef[], language: Language): MarkerHit[] {
  const hits: MarkerHit[] = [];
  for (const def of defs) {
    for (const form of def.forms) {
      const re = new RegExp(escapeRegExp(form), language === 'zh' ? 'gu' : 'giu');
      for (const match of window.matchAll(re)) {
        const start = match.index!;
        const end = start + match[0].length;
        if (language !== 'zh') {
          // 拉丁词形必须是完整词，避免 min 命中 minimum、over 命中 overflow 之类。
          if (isLatinLetter(window[start - 1]) || isLatinLetter(window[end])) {
            continue;
          }
        }
        hits.push({ op: def.op, form: match[0], start, end });
      }
    }
  }
  return hits;
}

export function operatorLabel(operator: BoundaryOperator): string {
  switch (operator) {
    case 'gte': return '达到（≥）';
    case 'gt': return '超过（>）';
    case 'lte': return '不超过（≤）';
    case 'lt': return '少于（<）';
    case 'eq': return '等于（=）';
  }
}

export function logicLabel(logic: ConditionTree['logic']): string {
  if (logic === 'and') return '同时满足（且）';
  if (logic === 'or') return '任意满足（或）';
  return '单一门槛';
}

function unionSpan(spans: Span[]): Span | null {
  const valid = spans.filter(s => Number.isFinite(s.start) && Number.isFinite(s.end));
  if (!valid.length) {
    return null;
  }
  return {
    start: Math.min(...valid.map(s => s.start)),
    end: Math.max(...valid.map(s => s.end)),
  };
}

function excerptSentence(sentences: Sentence[], span: Span): string {
  const sentence = sentences.find(s => contains(s, span) || overlaps(s, span));
  if (!sentence) {
    return '';
  }
  const start = Math.max(span.start, sentence.start) - sentence.start;
  const end = Math.min(span.end, sentence.end) - sentence.start;
  return sentence.text.slice(start, end);
}

/* ------------------------------------------------------------------ */
/* 句内子句切分：逗号、分号、顿号、冒号都是条件/承诺/例外的边界。          */
/* ------------------------------------------------------------------ */

interface Clause {
  start: number;
  end: number;
  text: string;
  sentenceIndex: number;
  sentence: Sentence;
}

const clauseSeparator = /[，,；;、：:]/u;
const trailingPunctuation = /[。！？!?.”’"')\]\s]/u;

function splitClauses(sentence: Sentence): Clause[] {
  const text = sentence.text;
  const clauses: Clause[] = [];
  const push = (segStart: number, segEnd: number): void => {
    let a = segStart;
    let b = segEnd;
    while (a < b && /\s/u.test(text[a])) {
      a++;
    }
    while (b > a && /\s/u.test(text[b - 1])) {
      b--;
    }
    while (b > a && trailingPunctuation.test(text[b - 1])) {
      b--;
    }
    while (a < b && /\s/u.test(text[a])) {
      a++;
    }
    if (b > a) {
      clauses.push({
        start: sentence.start + a,
        end: sentence.start + b,
        text: text.slice(a, b),
        sentenceIndex: sentence.index,
        sentence,
      });
    }
  };
  let cursor = 0;
  for (let i = 0; i < text.length; i++) {
    if (clauseSeparator.test(text[i])) {
      push(cursor, i);
      cursor = i + 1;
    }
  }
  push(cursor, text.length);
  return clauses;
}

/* ------------------------------------------------------------------ */
/* 条件原子扫描                                                         */
/* ------------------------------------------------------------------ */

interface OperatorChoice {
  operator: BoundaryOperator;
  marker: string;
  markerSpan: Span;
  clear: boolean;
}

interface Candidate extends OperatorChoice {
  gap: number;
  length: number;
}

const prefixSymbol: Record<string, BoundaryOperator> = {
  '>=': 'gte', '≥': 'gte', '≧': 'gte',
  '<=': 'lte', '≤': 'lte',
  '>': 'gt', '＞': 'gt',
  '<': 'lt', '＜': 'lt',
  '=': 'eq',
};

function chooseOperator(
  clause: Clause,
  numRelStart: number,
  numRelEnd: number,
  qRelEnd: number,
  language: Language,
): OperatorChoice | null {
  const candidates: Candidate[] = [];
  const prefixWindow = clause.text.slice(0, numRelStart);
  const prefixMaxGap = language === 'zh' ? 6 : 30;
  for (const hit of markerHits(prefixWindow, prefixMarkers[language], language)) {
    const gap = numRelStart - hit.end;
    if (gap < 0 || gap > prefixMaxGap) {
      continue;
    }
    candidates.push({
      operator: hit.op, marker: hit.form,
      markerSpan: { start: clause.start + hit.start, end: clause.start + hit.end },
      clear: true, gap, length: hit.form.length,
    });
  }
  const symbolMatch = prefixWindow.match(/(>=|≥|≧|<=|≤|>|＞|<|＜|=)\s*$/u);
  if (symbolMatch && symbolMatch.index !== undefined) {
    const symbol = symbolMatch[1];
    const start = symbolMatch.index + symbolMatch[0].length - symbol.length;
    candidates.push({
      operator: prefixSymbol[symbol], marker: symbol,
      markerSpan: { start: clause.start + start, end: clause.start + start + symbol.length },
      clear: true, gap: 0, length: symbol.length,
    });
  }
  const suffixWindow = clause.text.slice(qRelEnd);
  for (const hit of markerHits(suffixWindow, suffixMarkers[language], language)) {
    const gap = hit.start;
    if (gap > 12) {
      continue;
    }
    candidates.push({
      operator: hit.op, marker: hit.form,
      markerSpan: { start: clause.start + qRelEnd + hit.start, end: clause.start + qRelEnd + hit.end },
      clear: true, gap, length: hit.form.length,
    });
  }
  const trailingPlus = clause.text.slice(numRelEnd, numRelEnd + 2).match(/^[+＋]/u);
  if (trailingPlus) {
    candidates.push({
      operator: 'gte', marker: trailingPlus[0],
      markerSpan: { start: clause.start + numRelEnd, end: clause.start + numRelEnd + 1 },
      clear: true, gap: 0, length: 1,
    });
  }
  if (!candidates.length) {
    return null;
  }
  candidates.sort((a, b) => a.gap - b.gap || b.length - a.length);
  const best = candidates[0];
  const conflict = candidates.some(c => c.operator !== best.operator && c.gap <= best.gap + 1);
  return { operator: best.operator, marker: best.marker, markerSpan: best.markerSpan, clear: !conflict };
}

function makeQuantity(
  clause: Clause,
  match: RegExpMatchArray,
  value: number,
  analysis: SegmentAnalysis,
  language: Language,
): { quantity: Quantity; atomSpanEnd: number } {
  const numRelStart = match.index!;
  const numRelEnd = numRelStart + match[0].length;
  const numAbsStart = clause.start + numRelStart;
  const numAbsEnd = clause.start + numRelEnd;
  const overlapping = analysis.quantities.find(q => overlaps({ start: numAbsStart, end: numAbsEnd }, q));
  if (overlapping) {
    return { quantity: overlapping, atomSpanEnd: overlapping.end - clause.start };
  }
  const afterNumber = clause.text.slice(numRelEnd);
  const unit = matchUnitSuffix(afterNumber, language);
  if (unit) {
    const endRel = numRelEnd + unit.length;
    return {
      atomSpanEnd: endRel,
      quantity: {
        start: numAbsStart, end: clause.start + endRel,
        text: clause.text.slice(numRelStart, endRel),
        kind: unit.kind, unit: unit.name, value, normalized: value * unit.factor,
      },
    };
  }
  // “10+ pieces” 这类门槛符号夹在数值与单位之间时，跳过符号再识别单位。
  const lead = afterNumber.match(/^[\s+＋≥≤><=＞＜]+/u);
  if (lead) {
    const unit2 = matchUnitSuffix(afterNumber.slice(lead[0].length), language);
    if (unit2) {
      const endRel = numRelEnd + lead[0].length + unit2.length;
      return {
        atomSpanEnd: endRel,
        quantity: {
          start: numAbsStart, end: clause.start + endRel,
          text: clause.text.slice(numRelStart, endRel),
          kind: unit2.kind, unit: unit2.name, value, normalized: value * unit2.factor,
        },
      };
    }
  }
  // 门槛词隔在数值与单位之间（如 “10 or more pieces”“10 piezas o más” 中单位紧贴时
  // 已由前面的路径处理），在短窗口内寻找单位以完成规范值换算。
  const near = findUnitNear(afterNumber, language);
  if (near) {
    const endRel = numRelEnd + near.index + near.length;
    return {
      atomSpanEnd: endRel,
      quantity: {
        start: numAbsStart, end: clause.start + endRel,
        text: clause.text.slice(numRelStart, endRel),
        kind: near.kind, unit: near.name, value, normalized: value * near.factor,
      },
    };
  }
  return {
    atomSpanEnd: numRelEnd,
    quantity: {
      start: numAbsStart, end: numAbsEnd,
      text: match[0], kind: 'count', unit: '', value, normalized: value,
    },
  };
}

interface ScannedClause {
  clause: Clause;
  atoms: QuantityConditionAtom[];
  exclusions: SpecExclusion[];
  promises: Mention[];
}

function scanClause(
  clause: Clause,
  language: Language,
  analysis: SegmentAnalysis,
  anchorIds: Set<string>,
): ScannedClause {
  const promises = analysis.mentions.filter(m =>
    anchorIds.has(m.concept) && overlaps({ start: clause.start, end: clause.end }, m));
  const atoms: QuantityConditionAtom[] = [];
  const search = new RegExp(numericPattern.source, numericPattern.flags);
  for (const match of clause.text.matchAll(search)) {
    const value = parseNumericValue(match[0], language);
    if (value === null) {
      continue;
    }
    const numRelStart = match.index!;
    const numRelEnd = numRelStart + match[0].length;
    const { quantity, atomSpanEnd } = makeQuantity(clause, match, value, analysis, language);
    const choice = chooseOperator(clause, numRelStart, numRelEnd, atomSpanEnd, language);
    if (choice) {
      atoms.push({
        start: quantity.start,
        end: quantity.end,
        kind: 'quantity',
        operator: choice.operator,
        quantity,
        text: clause.text.slice(
          Math.min(numRelStart, choice.markerSpan.start - clause.start),
          Math.max(atomSpanEnd, choice.markerSpan.end - clause.start),
        ),
        marker: choice.marker,
        markerSpan: choice.markerSpan,
        clear: choice.clear,
      });
      continue;
    }
    // 没有显式门槛标记时，若子句本身就是承诺/利益表达（如 “Order 10 pieces get a gift box”），
    // 按“达到该数量”的习惯条件处理并保留证据；普通数量句不会进入此分支。
    const hasCue = promises.length > 0 || benefitCues[language].test(clause.text);
    if (hasCue) {
      atoms.push({
        start: quantity.start, end: quantity.end, kind: 'quantity',
        operator: 'gte', quantity, text: quantity.text,
        marker: '', markerSpan: { start: quantity.start, end: quantity.end },
        clear: true, inferred: true,
      });
    }
  }
  return { clause, atoms, exclusions: scanExclusions(clause, language, analysis), promises };
}

/* ------------------------------------------------------------------ */
/* 规格例外扫描：例外永远带自己的证据区间，绑定阶段只挂到对应承诺。        */
/* ------------------------------------------------------------------ */

interface ExclusionPattern {
  re: RegExp;
  marker: string;
}

const exclusionPatterns: Record<Language, ExclusionPattern[]> = {
  zh: [
    { marker: '除……外', re: /除了?\s*(?<spec>[^，,；;、。！？!?（）()【】]{1,24}?)\s*(?:之外|以外|外)/u },
    { marker: '……除外', re: /(?<spec>[^，,；;、。！？!?（）()【】]{1,24}?)\s*除外/u },
    { marker: '不包括', re: /(?:不包括|不包含|不含|排除在外|排除|不适用(?:于)?)\s*(?<spec>[^，,；;、。！？!?（）()【】]{1,24})/u },
  ],
  en: [
    { marker: 'except', re: /\bexcept(?:ing)?(?:\s+for)?\s+(?<spec>[^,;.!?()]{1,40}?)(?:\s+only)?$/iu },
    { marker: 'excluding', re: /\bexcluding\s+(?<spec>[^,;.!?()]{1,40})/iu },
    { marker: 'exception of', re: /\bwith\s+the\s+exception\s+of\s+(?<spec>[^,;.!?()]{1,40})/iu },
    { marker: 'not applicable to', re: /\b(?:not\s+applicable|not\s+available)\s+to\s+(?<spec>[^,;.!?()]{1,40})/iu },
    { marker: 'does not include', re: /\bdoes\s+not\s+include\s+(?<spec>[^,;.!?()]{1,40})/iu },
  ],
  es: [
    { marker: 'excepto', re: /\bexcepto\s+(?<spec>[^,;.!?()]{1,40})/iu },
    { marker: 'salvo', re: /\bsalvo\s+(?<spec>[^,;.!?()]{1,40})/iu },
    { marker: 'excluyendo', re: /\bexcluyendo\s+(?<spec>[^,;.!?()]{1,40})/iu },
    { marker: 'excepción de', re: /\ba\s+excepci[oó]n\s+de\s+(?<spec>[^,;.!?()]{1,40})/iu },
    { marker: 'no incluye', re: /\bno\s+incluye\s+(?<spec>[^,;.!?()]{1,40})/iu },
    { marker: 'no aplica', re: /\bno\s+aplica\s+(?:a\s+)?(?<spec>[^,;.!?()]{1,40})/iu },
  ],
};

function groupSpan(clause: Clause, match: RegExpMatchArray, groupName: string): Span | null {
  const indices = (match as RegExpMatchArray & {
    indices?: { groups?: Record<string, [number, number] | undefined> };
  }).indices;
  const group = indices?.groups?.[groupName];
  if (group) {
    const [s, e] = group;
    return { start: clause.start + s, end: clause.start + e };
  }
  const spec = match.groups?.[groupName];
  if (spec === undefined) {
    return null;
  }
  const rel = match[0].indexOf(spec);
  const base = match.index ?? 0;
  return {
    start: clause.start + base + Math.max(rel, 0),
    end: clause.start + base + Math.max(rel, 0) + spec.length,
  };
}

/** 例外规格通常是名词短语；截掉被贪婪正则带入的后续条件/连接成分。 */
function trimSpec(text: string, language: Language): string {
  const cutPatterns: Record<Language, RegExp> = {
    zh: /[，,；;]|并且|而且|且|或者|或|满|达到|超过|至少|不少于|订单|条件/u,
    en: /\s+(?:with|for|under|over|at|from|by|when|if|and|or|than|more|less)\b.*$/iu,
    es: /\s+(?:con|para|por|cuando|si|y|o|más|mas|menos|de)\b.*$/iu,
  };
  const cut = text.search(cutPatterns[language]);
  return (cut >= 0 ? text.slice(0, cut) : text).trim();
}

function scanExclusions(clause: Clause, language: Language, analysis: SegmentAnalysis): SpecExclusion[] {
  const result: SpecExclusion[] = [];
  for (const pattern of exclusionPatterns[language]) {
    const re = new RegExp(pattern.re.source, pattern.re.flags.includes('g') ? pattern.re.flags : pattern.re.flags + 'gd');
    for (const match of clause.text.matchAll(re)) {
      let specSpan = groupSpan(clause, match, 'spec');
      if (!specSpan) {
        continue;
      }
      let specText = clause.text.slice(specSpan.start - clause.start, specSpan.end - clause.start).trim();
      specText = trimSpec(specText, language);
      if (!specText) {
        continue;
      }
      specSpan = { start: specSpan.start, end: specSpan.start + specText.length };
      const wholeStart = clause.start + (match.index ?? 0);
      const wholeEnd = wholeStart + match[0].length;
      const linked = analysis.mentions.find(m => overlaps(specSpan, m) || contains(specSpan, m));
      result.push({
        start: wholeStart,
        end: wholeEnd,
        kind: 'exclusion',
        text: clause.text.slice((match.index ?? 0), (match.index ?? 0) + match[0].length),
        marker: pattern.marker,
        specText,
        specSpan,
        specConcept: linked?.concept ?? null,
      });
    }
  }
  return result.sort(compareSpans);
}

/* ------------------------------------------------------------------ */
/* 条件树组装：区分且/或，保留连接词证据。                                */
/* ------------------------------------------------------------------ */

interface GapRelation {
  logic: 'and' | 'or' | null;
  spans: Span[];
  separated: boolean;
}

function findConnectors(gap: string, language: Language): { logic: 'and' | 'or'; start: number; end: number; form: string }[] {
  const found: { logic: 'and' | 'or'; start: number; end: number; form: string }[] = [];
  const collect = (forms: string[], logic: 'and' | 'or'): void => {
    for (const form of forms) {
      const re = new RegExp(escapeRegExp(form), language === 'zh' ? 'gu' : 'giu');
      for (const m of gap.matchAll(re)) {
        const start = m.index!;
        const end = start + m[0].length;
        if (language !== 'zh' && (isLatinLetter(gap[start - 1]) || isLatinLetter(gap[end]))) {
          continue;
        }
        found.push({ logic, start, end, form: m[0] });
      }
    }
  };
  collect(orConnectors[language], 'or');
  collect(andConnectors[language], 'and');
  return found.sort((a, b) => a.start - b.start);
}

function relationBetween(
  leftEndAbs: number, rightStartAbs: number, sentence: Sentence, language: Language,
): GapRelation {
  const gapStart = leftEndAbs - sentence.start;
  const gapEnd = rightStartAbs - sentence.start;
  const gap = sentence.text.slice(gapStart, gapEnd);
  const connectors = findConnectors(gap, language);
  const spans = connectors.map(c => ({ start: sentence.start + gapStart + c.start, end: sentence.start + gapStart + c.end }));
  const or = connectors.find(c => c.logic === 'or');
  const and = connectors.find(c => c.logic === 'and');
  const separated = /[，,；;、]/.test(gap);
  return {
    logic: or ? 'or' : and ? 'and' : null,
    spans,
    separated,
  };
}

function buildTree(
  atoms: QuantityConditionAtom[],
  relations: GapRelation[],
  sentences: Sentence[],
  extraConnectives: Span[],
): ConditionTree {
  const connectives = [...extraConnectives, ...relations.flatMap(r => r.spans)].sort(compareSpans);
  const span = unionSpan([
    ...atoms.flatMap(a => [a, a.markerSpan]),
    ...connectives,
  ])!;
  const text = excerptSentence(sentences, span);
  const allClear = atoms.every(a => a.clear) && relations.every(r => r.logic !== null || r.separated);
  if (atoms.length === 1) {
    return { logic: 'single', nodes: [atoms[0]], span, text, connectives, clarity: allClear ? 'clear' : 'unclear' };
  }
  const orGaps = relations.map((r, i) => r.logic === 'or' ? i : -1).filter(i => i >= 0);
  if (!orGaps.length) {
    return { logic: 'and', nodes: atoms, span, text, connectives, clarity: allClear ? 'clear' : 'unclear' };
  }
  // 按“或”切分组，组内为“且”；例如 A 且 B 或 C。
  const groups: QuantityConditionAtom[][] = [];
  let current: QuantityConditionAtom[] = [atoms[0]];
  for (let i = 0; i < relations.length; i++) {
    if (relations[i].logic === 'or') {
      groups.push(current);
      current = [atoms[i + 1]];
    } else {
      current.push(atoms[i + 1]);
    }
  }
  groups.push(current);
  const nodes: ConditionNode[] = groups.map(group => {
    if (group.length === 1) {
      return group[0];
    }
    const groupSpan = unionSpan(group.flatMap(a => [a, a.markerSpan]))!;
    return {
      logic: 'and' as const,
      nodes: group,
      span: groupSpan,
      text: excerptSentence(sentences, groupSpan),
      connectives: [],
      clarity: group.every(a => a.clear) ? 'clear' : 'unclear',
    };
  });
  return { logic: 'or', nodes, span, text, connectives, clarity: allClear ? 'clear' : 'unclear' };
}

/** 依据原子的绝对位置与所在句段，自动计算相邻原子间的连接关系并建树。 */
function buildTreeFromAtoms(
  atoms: QuantityConditionAtom[],
  sentence: Sentence,
  language: Language,
  sentences: Sentence[],
): ConditionTree {
  const relations: GapRelation[] = [];
  for (let i = 0; i < atoms.length - 1; i++) {
    relations.push(relationBetween(atoms[i].end, atoms[i + 1].start, sentence, language));
  }
  return buildTree(atoms, relations, sentences, []);
}

/* ------------------------------------------------------------------ */
/* 承诺抽取与作用域绑定                                                 */
/* ------------------------------------------------------------------ */

interface ConditionUnit {
  id: string;
  tree: ConditionTree;
  atoms: QuantityConditionAtom[];
  clauseIndexes: number[];
  sentenceIndices: number[];
}

export function extractPromises(
  analysis: SegmentAnalysis,
  language: Language,
  glossary: Glossary,
  catalog?: CatalogEntry,
): PromiseAnalysis {
  const anchorIds = new Set<string>(
    glossary.concepts
      .filter(c => c.category === 'packaging' || c.category === 'shipping')
      .map(c => c.id),
  );
  for (const rule of catalog?.promises ?? []) {
    anchorIds.add(rule.concept);
  }

  const clauses = analysis.sentences.flatMap(sentence => splitClauses(sentence));
  clauses.sort((a, b) => compareSpans(a, b));
  const scanned = clauses.map(clause => scanClause(clause, language, analysis, anchorIds));

  // 为每个锚点提及建立一个承诺 claim。
  const claims: PromiseClaim[] = analysis.mentions
    .filter(m => anchorIds.has(m.concept))
    .sort(compareSpans)
    .map((mention, index) => ({
      id: `claim-${index + 1}`,
      concept: mention.concept,
      mention,
      promiseSentenceIndices: [analysis.sentences.find(s => contains(s, mention))?.index ?? mentionStartSentence(analysis, mention)],
      conditionSentenceIndices: [],
      condition: null,
      exclusions: [],
      scope: 'bound' as const,
      scopeReason: null,
      evidence: [spanOfMention(mention)],
    }));
  const claimByMention = new Map<Mention, PromiseClaim>();
  for (const claim of claims) {
    const mention = analysis.mentions.find(m =>
      m.concept === claim.concept && m.start === claim.mention.start && m.end === claim.mention.end);
    if (mention) {
      claimByMention.set(mention, claim);
    }
  }

  const ambiguities: ConditionScopeAmbiguity[] = [];
  const addAmbiguity = (span: Span, text: string, reason: string, candidates: string[], sentenceIndices: number[]): void => {
    const id = 'amb-' + digest({ span, text, reason, candidates }).slice(0, 16);
    if (ambiguities.some(a => a.id === id)) {
      return;
    }
    ambiguities.push({ id, start: span.start, end: span.end, text, reason, candidates: [...new Set(candidates)].sort(), sentenceIndices });
  };

  // 组装条件单元：同一句内、相邻含原子的子句若由连接词或标点衔接则合并为一棵组合树。
  const units: ConditionUnit[] = [];
  scanned.forEach((item, clauseIndex) => {
    if (!item.atoms.length) {
      return;
    }
    const previous = units.at(-1);
    const previousClauseIndex = previous?.clauseIndexes.at(-1);
    const canMerge = previous !== undefined && previousClauseIndex !== undefined
      && clauses[previousClauseIndex].sentenceIndex === item.clause.sentenceIndex
      && clauseIndex === previousClauseIndex + 1;
    if (canMerge && previous) {
      const lastAtom = previous.atoms.at(-1)!;
      const relation = relationBetween(lastAtom.end, item.atoms[0].start, item.clause.sentence, language);
      if (relation.logic !== null || relation.separated) {
        previous.atoms.push(...item.atoms);
        previous.clauseIndexes.push(clauseIndex);
        previous.sentenceIndices = [...new Set([...previous.sentenceIndices, item.clause.sentenceIndex])];
        previous.tree = buildTreeFromAtoms(previous.atoms, item.clause.sentence, language, analysis.sentences);
        return;
      }
    }
    const unit: ConditionUnit = {
      id: `unit-${units.length + 1}`,
      atoms: [...item.atoms],
      tree: buildTreeFromAtoms(item.atoms, item.clause.sentence, language, analysis.sentences),
      clauseIndexes: [clauseIndex],
      sentenceIndices: [item.clause.sentenceIndex],
    };
    units.push(unit);
  });
  for (const unit of units) {
    if (unit.tree.clarity === 'unclear') {
      const candidateConcepts = [...new Set(unit.clauseIndexes.flatMap(i => scanned[i].promises.map(p => p.concept)))];
      addAmbiguity(unit.tree.span, unit.tree.text, '多个数量门槛之间的且/或关系缺少明确连接词，组合逻辑无法确定',
        candidateConcepts, unit.sentenceIndices);
    }
  }

  const claimsWithCondition = new Set<PromiseClaim>();
  const bindCondition = (claim: PromiseClaim, tree: ConditionTree): void => {
    if (claim.condition && claim.condition !== tree) {
      // 同一承诺被多个条件单元约束时，按同时满足合并并保留全部证据。
      const merged: ConditionTree = {
        logic: 'and',
        nodes: [claim.condition, tree],
        span: unionSpan([claim.condition.span, tree.span])!,
        text: [claim.condition.text, tree.text].filter(Boolean).join('；'),
        connectives: [],
        clarity: claim.condition.clarity === 'clear' && tree.clarity === 'clear' ? 'clear' : 'unclear',
      };
      claim.condition = merged;
    } else {
      claim.condition = tree;
    }
    claim.conditionSentenceIndices = [...new Set([...claim.conditionSentenceIndices, ...treeSentenceIndices(tree, analysis)])];
    claim.evidence = [...claim.evidence, tree.span];
    claimsWithCondition.add(claim);
  };

  const claimsInClause = (item: ScannedClause): PromiseClaim[] =>
    item.promises.map(m => claimByMention.get(m)).filter((c): c is PromiseClaim => !!c);

  // 第一轮：子句内绑定（条件与承诺在同一子句，证据最直接）。
  const unboundUnits: ConditionUnit[] = [];
  for (const unit of units) {
    const items = unit.clauseIndexes.map(i => scanned[i]);
    const sameClaims = [...new Map(items.flatMap(i => claimsInClause(i)).map(c => [c.id, c])).values()];
    if (sameClaims.length === 1) {
      bindCondition(sameClaims[0], unit.tree);
    } else if (sameClaims.length >= 2) {
      const coordination = coordinationBetweenClaims(sameClaims, language, analysis);
      if (coordination === 'and') {
        for (const claim of sameClaims) {
          bindCondition(claim, unit.tree);
        }
      } else {
        addAmbiguity(
          unit.tree.span, unit.tree.text,
          coordination === 'or'
            ? '条件与多个以“或”并列的承诺同现，无法确定门槛适用于哪一个承诺'
            : '同一条件范围内出现多个承诺且缺少明确并列关系，不能假定覆盖全部或仅覆盖其一',
          sameClaims.map(c => c.concept), unit.sentenceIndices,
        );
        for (const claim of sameClaims) {
          claim.scope = 'unclear';
          claim.scopeReason = '条件作用范围存在多个候选承诺';
        }
      }
    } else {
      unboundUnits.push(unit);
    }
  }

  // 第二轮：跨子句/跨句绑定，只在候选唯一时绑定；多个候选保留证据并要求复核。
  const clauseIndexOf = new Map<Clause, number>();
  clauses.forEach((c, i) => clauseIndexOf.set(c, i));
  for (const unit of unboundUnits) {
    const firstClause = clauses[unit.clauseIndexes[0]];
    const lastClause = clauses[unit.clauseIndexes.at(-1)!];
    const candidates = new Map<string, PromiseClaim>();
    const collectSentence = (sentenceIndex: number): void => {
      for (const item of scanned) {
        if (item.clause.sentenceIndex !== sentenceIndex) {
          continue;
        }
        for (const claim of claimsInClause(item)) {
          if (!claimsWithCondition.has(claim)) {
            candidates.set(claim.id, claim);
          }
        }
      }
    };
    collectSentence(firstClause.sentenceIndex);
    const prevSentence = analysis.sentences.find(s => s.index === firstClause.sentenceIndex - 1);
    const nextSentence = analysis.sentences.find(s => s.index === lastClause.sentenceIndex + 1);
    if (prevSentence) {
      collectSentence(prevSentence.index);
    }
    if (nextSentence) {
      collectSentence(nextSentence.index);
    }
    const list = [...candidates.values()];
    if (list.length === 1) {
      bindCondition(list[0], unit.tree);
    } else if (list.length >= 2) {
      addAmbiguity(unit.tree.span, unit.tree.text,
        '条件位于独立句段，附近存在多个承诺，条件可能只约束其中一个或全部',
        list.map(c => c.concept), unit.sentenceIndices);
      for (const claim of list) {
        claim.scope = 'unclear';
        claim.scopeReason = '跨句条件的作用对象不唯一';
      }
    } else {
      addAmbiguity(unit.tree.span, unit.tree.text,
        '条件没有关联到任何已登记的承诺概念，无法确定它约束哪项承诺',
        [], unit.sentenceIndices);
    }
  }

  // 例外绑定：优先同子句，其次同句相邻子句，最后紧邻上一句。
  const allExclusions = scanned.flatMap(item => item.exclusions).sort(compareSpans);
  for (const exclusion of allExclusions) {
    const hostClause = clauses.find(c => contains(c, exclusion) || overlaps(c, exclusion));
    if (!hostClause) {
      continue;
    }
    const hostIndex = clauseIndexOf.get(hostClause)!;
    const sameClauseClaims = scanned[hostIndex].promises
      .map(m => claimByMention.get(m)).filter((c): c is PromiseClaim => !!c);
    if (sameClauseClaims.length === 1) {
      sameClauseClaims[0].exclusions.push(exclusion);
      sameClauseClaims[0].evidence.push(exclusion);
      continue;
    }
    if (sameClauseClaims.length >= 2) {
      addAmbiguity(exclusion, exclusion.text, '规格例外与多个承诺同现，无法确定它限制哪一个承诺',
        sameClauseClaims.map(c => c.concept), [hostClause.sentenceIndex]);
      continue;
    }
    const nearby = new Map<string, PromiseClaim>();
    for (const item of scanned) {
      if (item.clause.sentenceIndex === hostClause.sentenceIndex && item.clause !== hostClause) {
        for (const claim of claimsInClause(item)) {
          nearby.set(claim.id, claim);
        }
      }
    }
    if (nearby.size === 0) {
      const prev = analysis.sentences.find(s => s.index === hostClause.sentenceIndex - 1);
      if (prev) {
        for (const item of scanned) {
          if (item.clause.sentenceIndex === prev.index) {
            for (const claim of claimsInClause(item)) {
              nearby.set(claim.id, claim);
            }
          }
        }
      }
    }
    const list = [...nearby.values()];
    if (list.length === 1) {
      list[0].exclusions.push(exclusion);
      list[0].evidence.push(exclusion);
    } else if (list.length >= 2) {
      addAmbiguity(exclusion, exclusion.text, '规格例外所在子句没有承诺，邻近存在多个承诺，例外归属不明确',
        list.map(c => c.concept), [hostClause.sentenceIndex]);
    } else {
      addAmbiguity(exclusion, exclusion.text, '规格例外没有关联到任何承诺，保留证据待人工复核',
        [], [hostClause.sentenceIndex]);
    }
  }

  for (const claim of claims) {
    claim.exclusions.sort(compareSpans);
    claim.evidence = [...new Set(claim.evidence.map(s => `${s.start}:${s.end}`))]
      .map(key => {
        const [start, end] = key.split(':').map(Number);
        return { start, end };
      }).sort(compareSpans);
  }
  ambiguities.sort((a, b) => compareSpans(a, b) || a.id.localeCompare(b.id));
  return { claims: claims.sort((a, b) => compareSpans(a.mention, b.mention)), ambiguities };
}

function spanOfMention(mention: Mention): Span {
  return { start: mention.start, end: mention.end };
}

function mentionStartSentence(analysis: SegmentAnalysis, mention: Mention): number {
  return analysis.sentences.find(s => overlaps(s, mention))?.index ?? 0;
}

function treeSentenceIndices(tree: ConditionTree, analysis: SegmentAnalysis): number[] {
  return analysis.sentences.filter(s => overlaps(s, tree.span)).map(s => s.index);
}

function coordinationBetweenClaims(
  claims: PromiseClaim[],
  language: Language,
  analysis: SegmentAnalysis,
): 'and' | 'or' | null {
  const sorted = [...claims].sort((a, b) => compareSpans(a.mention, b.mention));
  const results: ('and' | 'or')[] = [];
  for (let i = 0; i < sorted.length - 1; i++) {
    const left = sorted[i].mention;
    const right = sorted[i + 1].mention;
    const sentence = analysis.sentences.find(s => contains(s, left) || overlaps(s, left));
    if (!sentence) {
      continue;
    }
    const relation = relationBetween(left.end, right.start, sentence, language);
    if (relation.logic) {
      results.push(relation.logic);
    }
  }
  if (results.some(r => r === 'or')) {
    return 'or';
  }
  if (results.some(r => r === 'and')) {
    return 'and';
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* 条件描述与边界解释                                                   */
/* ------------------------------------------------------------------ */

export function describeAtom(atom: QuantityConditionAtom): string {
  const unitText = atom.quantity.text || `${atom.quantity.normalized}`;
  return `${operatorLabel(atom.operator)} ${unitText}（规范值 ${formatNumber(atom.quantity.normalized)} ${atom.quantity.kind}）`;
}

export function describeTree(tree: ConditionTree | null): string {
  if (!tree) {
    return '无条件门槛（承诺适用于全部订单/买家）';
  }
  if (tree.logic === 'single') {
    return describeNode(tree.nodes[0]);
  }
  const joiner = tree.logic === 'and' ? ' 且 ' : ' 或 ';
  return tree.nodes.map(describeNode).join(joiner);
}

function isQuantityAtom(node: ConditionNode): node is QuantityConditionAtom {
  return (node as QuantityConditionAtom).kind === 'quantity';
}

function describeNode(node: ConditionNode): string {
  if (isQuantityAtom(node)) {
    return describeAtom(node);
  }
  return `（${describeTree(node)}）`;
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
}

/** 整数计数口径下，满足该算子所需的最小规范数量。 */
function lowestGranted(operator: BoundaryOperator, value: number): number {
  switch (operator) {
    case 'gte': return value;
    case 'gt': return value + 1;
    case 'lte': return -Infinity;
    case 'lt': return -Infinity;
    case 'eq': return value;
  }
}

function highestGranted(operator: BoundaryOperator, value: number): number {
  switch (operator) {
    case 'lte': return value;
    case 'lt': return value - 1;
    case 'gte': return Infinity;
    case 'gt': return Infinity;
    case 'eq': return value;
  }
}

export function atomBoundaryNote(source: QuantityConditionAtom, target: QuantityConditionAtom): string {
  if (source.quantity.kind !== target.quantity.kind) {
    return `两侧数量类别不同（${source.quantity.kind} / ${target.quantity.kind}），无法直接比较边界`;
  }
  const vs = source.quantity.normalized;
  const vt = target.quantity.normalized;
  if (source.operator === target.operator && equivalent(vs, vt)) {
    return '门槛边界一致';
  }
  if (equivalent(vs, vt) && source.operator !== target.operator) {
    return `数值同为 ${formatNumber(vs)}，但原文是“${operatorLabel(source.operator)}”、译文是“${operatorLabel(target.operator)}”：数量恰好等于 ${formatNumber(vs)} 时一侧满足、另一侧不满足，该边界上买家待遇不同`;
  }
  if (source.quantity.kind === 'count' && Number.isInteger(vs) && Number.isInteger(vt)) {
    const ls = lowestGranted(source.operator, vs);
    const lt = lowestGranted(target.operator, vt);
    const hs = highestGranted(source.operator, vs);
    const ht = highestGranted(target.operator, vt);
    if (Number.isFinite(ls) && Number.isFinite(lt)) {
      if (lt > ls) {
        return `原文最低满足量为 ${ls}、译文为 ${lt}：规范数量在 ${ls}–${lt - 1} 之间的买家，原文可享承诺而译文不承诺（译文收紧，买家会被错误拒绝）`;
      }
      if (lt < ls) {
        return `原文最低满足量为 ${ls}、译文为 ${lt}：规范数量在 ${lt}–${ls - 1} 之间的买家，原文不承诺而译文给予（译文放宽，买家会得到错误待遇）`;
      }
    }
    if (Number.isFinite(hs) && Number.isFinite(ht)) {
      if (ht < hs) {
        return `原文上限为 ${hs}、译文上限为 ${ht}：规范数量在 ${ht + 1}–${hs} 之间的买家待遇不同`;
      }
      if (ht > hs) {
        return `原文上限为 ${hs}、译文上限为 ${ht}：规范数量在 ${hs + 1}–${ht} 之间的买家待遇不同`;
      }
    }
  }
  return `边界由“${describeAtom(source)}”变为“${describeAtom(target)}”，需按新边界核对买家待遇`;
}

/* ------------------------------------------------------------------ */
/* 承诺级跨语言比较：只在同一概念的承诺之间比较条件与例外，                */
/* 例外绝不会跨承诺套用。                                               */
/* ------------------------------------------------------------------ */

export interface ExclusionDiffItem {
  status: 'missing' | 'added' | 'changed';
  text: string;
  span: Span | null;
  otherText?: string;
}

export interface ClaimDiff {
  conditionStatus: 'equivalent' | 'deleted' | 'added' | 'changed';
  exclusionStatus: 'equivalent' | 'missing' | 'added' | 'changed' | 'none';
  changes: string[];
  sourceDescription: string | null;
  targetDescription: string | null;
  boundaryNote: string;
  exclusionItems: ExclusionDiffItem[];
}

function atomEquivalent(a: QuantityConditionAtom, b: QuantityConditionAtom): boolean {
  return a.quantity.kind === b.quantity.kind
    && a.operator === b.operator
    && equivalent(a.quantity.normalized, b.quantity.normalized);
}

function collectAtoms(tree: ConditionTree): QuantityConditionAtom[] {
  const result: QuantityConditionAtom[] = [];
  for (const node of tree.nodes) {
    if (isQuantityAtom(node)) {
      result.push(node);
    } else {
      result.push(...collectAtoms(node));
    }
  }
  return result;
}

function compareTrees(source: ConditionTree, target: ConditionTree): { changes: string[]; note: string } {
  const changes: string[] = [];
  const notes: string[] = [];
  const sAtoms = collectAtoms(source);
  const tAtoms = collectAtoms(target);
  const multi = sAtoms.length > 1 || tAtoms.length > 1;
  if (multi && source.logic !== 'single' && target.logic !== 'single' && source.logic !== target.logic) {
    changes.push(`组合逻辑被改变：原文为“${logicLabel(source.logic)}”，译文为“${logicLabel(target.logic)}”（同时满足与任意满足不等价）`);
  }
  const usedTarget = new Set<number>();
  const unmatchedSource: QuantityConditionAtom[] = [];
  for (const sa of sAtoms) {
    const matchIndex = tAtoms.findIndex((ta, i) =>
      !usedTarget.has(i) && ta.quantity.kind === sa.quantity.kind
      && equivalent(ta.quantity.normalized, sa.quantity.normalized));
    if (matchIndex < 0) {
      changes.push(`原文门槛“${describeAtom(sa)}”在译文中没有对应边界`);
      unmatchedSource.push(sa);
      continue;
    }
    usedTarget.add(matchIndex);
    const ta = tAtoms[matchIndex];
    if (!atomEquivalent(sa, ta)) {
      changes.push(`门槛方向改变：原文“${describeAtom(sa)}” → 译文“${describeAtom(ta)}”`);
      notes.push(atomBoundaryNote(sa, ta));
    }
  }
  const unmatchedTarget: QuantityConditionAtom[] = [];
  tAtoms.forEach((ta, i) => {
    if (!usedTarget.has(i)) {
      changes.push(`译文新增门槛“${describeAtom(ta)}”，原文没有该条件`);
      unmatchedTarget.push(ta);
    }
  });
  // 数值不同导致的“缺失+新增”也要给出买家待遇分歧的边界区间。
  const pairedTarget = new Set<number>();
  for (const sa of unmatchedSource) {
    let bestIndex = -1;
    let bestDistance = Infinity;
    unmatchedTarget.forEach((ta, i) => {
      if (pairedTarget.has(i) || ta.quantity.kind !== sa.quantity.kind) {
        return;
      }
      const distance = Math.abs(ta.quantity.normalized - sa.quantity.normalized);
      if (distance < bestDistance) {
        bestDistance = distance;
        bestIndex = i;
      }
    });
    if (bestIndex >= 0) {
      pairedTarget.add(bestIndex);
      notes.push(atomBoundaryNote(sa, unmatchedTarget[bestIndex]));
    }
  }
  return { changes, note: notes.join('；') };
}

function compareExclusions(source: SpecExclusion[], target: SpecExclusion[]): {
  status: ClaimDiff['exclusionStatus'];
  items: ExclusionDiffItem[];
} {
  const items: ExclusionDiffItem[] = [];
  const usedTarget = new Set<number>();
  for (const se of source) {
    let matchIndex = target.findIndex((te, i) =>
      !usedTarget.has(i) && (
        (se.specConcept !== null && te.specConcept === se.specConcept)
        || (se.specConcept === null && te.specConcept === null)
      ));
    if (matchIndex < 0) {
      // 退回顺序配对：跨语言自由文本规格无法逐词对齐，但承诺归属已由概念配对保证。
      matchIndex = target.findIndex((te, i) => !usedTarget.has(i));
    }
    if (matchIndex < 0) {
      items.push({ status: 'missing', text: se.text, span: se });
      continue;
    }
    usedTarget.add(matchIndex);
    const te = target[matchIndex];
    if (se.specConcept && te.specConcept && se.specConcept !== te.specConcept) {
      items.push({ status: 'changed', text: se.text, span: se, otherText: te.text });
    }
  }
  target.forEach((te, i) => {
    if (!usedTarget.has(i)) {
      items.push({ status: 'added', text: te.text, span: te });
    }
  });
  if (items.some(item => item.status === 'changed')) {
    return { status: 'changed', items };
  }
  if (items.some(item => item.status === 'missing')) {
    return { status: 'missing', items };
  }
  if (items.some(item => item.status === 'added')) {
    return { status: 'added', items };
  }
  return { status: source.length === 0 && target.length === 0 ? 'none' : 'equivalent', items };
}

export function compareClaims(source: PromiseClaim, target: PromiseClaim): ClaimDiff {
  const sourceDescription = source.condition ? describeTree(source.condition) : null;
  const targetDescription = target.condition ? describeTree(target.condition) : null;
  let conditionStatus: ClaimDiff['conditionStatus'] = 'equivalent';
  const changes: string[] = [];
  let boundaryNote = '';
  if (!source.condition && target.condition) {
    conditionStatus = 'added';
    changes.push(`译文为该承诺新增了原文没有的条件：${targetDescription}`);
    boundaryNote = `译文门槛为“${targetDescription}”；按原文本应无条件适用的买家，在未达该边界时会被错误拒绝`;
  } else if (source.condition && !target.condition) {
    conditionStatus = 'deleted';
    changes.push(`原文条件在译文中被删除：${sourceDescription}；译文把有门槛的承诺写成了人人可享`);
    const atom = collectAtoms(source.condition)[0];
    boundaryNote = atom
      ? `按原文“${describeAtom(atom)}”未达边界的买家本不应获得该承诺；条件删除后他们会被错误给予`
      : '条件删除后，原本受限的买家将被错误给予承诺';
  } else if (source.condition && target.condition) {
    const result = compareTrees(source.condition, target.condition);
    if (result.changes.length) {
      conditionStatus = 'changed';
      changes.push(...result.changes);
      boundaryNote = result.note || '条件边界或组合逻辑发生变化，需按新边界核对买家待遇';
    }
  }
  const exclusions = compareExclusions(source.exclusions, target.exclusions);
  for (const item of exclusions.items) {
    if (item.status === 'missing') {
      changes.push(`该承诺的规格例外“${item.text}”在译文中丢失；例外只约束本承诺，不能套用到其他承诺`);
    } else if (item.status === 'added') {
      changes.push(`译文为该承诺新增规格例外“${item.text}”，原文没有`);
    } else {
      changes.push(`规格例外发生变化：原文“${item.text}” → 译文“${item.otherText}”`);
    }
  }
  if (exclusions.status === 'equivalent' && source.exclusions.length) {
    changes.push(`规格例外保持对应：${source.exclusions.map(e => e.text).join('；')}`);
  }
  return {
    conditionStatus,
    exclusionStatus: exclusions.status,
    changes,
    sourceDescription,
    targetDescription,
    boundaryNote,
    exclusionItems: exclusions.items,
  };
}

export function toConditionChangeDetail(
  concept: string, label: string, diff: ClaimDiff,
): ConditionChangeDetail {
  return {
    concept,
    label,
    status: diff.conditionStatus === 'equivalent'
      ? (diff.exclusionStatus === 'missing' ? 'deleted'
        : diff.exclusionStatus === 'added' ? 'added'
          : 'changed')
      : diff.conditionStatus,
    changes: diff.changes,
    sourceDescription: diff.sourceDescription,
    targetDescription: diff.targetDescription,
    boundaryNote: diff.boundaryNote,
  };
}

/** 目录规则边界匹配：规则给定的边界是否能在承诺条件树中找到等价原子。 */
export function treeMatchesBoundary(tree: ConditionTree | null, boundary: {
  kind: Quantity['kind']; operator: BoundaryOperator; value: number;
}): boolean {
  if (!tree) {
    return false;
  }
  return collectAtoms(tree).some(atom =>
    atom.quantity.kind === boundary.kind
    && atom.operator === boundary.operator
    && equivalent(atom.quantity.normalized, boundary.value));
}

export function normalizeSpecText(text: string, language: Language): string {
  return normalize(text, language).replace(/[\s，,。.;；、（）()【】]/gu, '');
}

/* 语义化别名：条件抽取与承诺比较的常用入口命名。 */
export { extractPromises as extractConditions };
export { compareClaims as comparePromises };
