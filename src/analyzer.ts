import {
  type Caption, type Glossary, type CatalogEntry, type SegmentAnalysis,
  type Language, type AnalysisReport, type IssueCode, type Finding, type Span,
  type Mention, type Quantity, type SegmentPair,
  type PromiseAnalysis, type PromiseClaim, type PromiseComparisonRow,
  contains, spanOf, fail, compareSpans, flatUnique,
} from './model.js';
import { TermMatcher, incompatiblePairs } from './glossary.js';
import { segment } from './text.js';
import { quantities, compareQuantities, equivalent } from './quantities.js';
import { align } from './alignment.js';
import { digest } from './signature.js';
import {
  extractPromises, compareClaims, treeMatchesBoundary, operatorLabel,
  toConditionChangeDetail, describeTree,
  type ClaimDiff,
} from './conditions.js';

interface FindingInput {
  code: IssueCode;
  severity: Finding['severity'];
  message: string;
  source?: Span[];
  target?: Span[];
  related?: string[];
  conditionChange?: Finding['conditionChange'];
}

class Findings {
  private readonly items = new Map<string, Finding>();

  add(input: FindingInput): string {
    const source = (input.source || []).map(spanOf).sort(compareSpans);
    const target = (input.target || []).map(spanOf).sort(compareSpans);
    const related = flatUnique(input.related || []).sort();
    const id = digest({ code: input.code, source, target, related }).slice(0, 24);
    this.items.set(id, {
      id,
      code: input.code,
      severity: input.severity,
      message: input.message,
      source,
      target,
      related,
      ...(input.conditionChange ? { conditionChange: input.conditionChange } : {}),
    });
    return id;
  }

  result(): Finding[] {
    return [...this.items.values()].sort((a, b) =>
      Number(b.severity === 'blocking') - Number(a.severity === 'blocking')
      || (a.source[0]?.start ?? Infinity) - (b.source[0]?.start ?? Infinity)
      || (a.target[0]?.start ?? Infinity) - (b.target[0]?.start ?? Infinity)
      || a.id.localeCompare(b.id));
  }
}

function scan(text: string, language: Language, matcher: TermMatcher): SegmentAnalysis {
  const sentences = segment(text, language);
  if (!sentences.length) {
    fail('NO_SENTENCES', '文案没有可分析的句段');
  }
  const terms = matcher.analyze(sentences, language);
  return {
    sentences,
    mentions: terms.matches,
    ambiguities: terms.ambiguities,
    quantities: sentences.flatMap(sentence => quantities(sentence, language)),
  };
}

function group<T extends Span>(items: T[], analysis: SegmentAnalysis, indices: number[]): T[] {
  return items.filter(item =>
    indices.some(index => contains(analysis.sentences[index], item)));
}

function mentionSet(mentions: Mention[]): Set<string> {
  return new Set(mentions.map(item => item.concept));
}

function getMentions(mentions: Mention[], concept: string): Span[] {
  return mentions.filter(mention => mention.concept === concept);
}

function checkAmbiguities(result: Findings, analysis: SegmentAnalysis, side: 'source' | 'target'): void {
  for (const item of analysis.ambiguities) {
    result.add({
      code: 'ambiguous-term',
      severity: 'blocking',
      message: `表达“${item.text}”对应多个术语，需要确定实际含义`,
      [side]: [item],
      related: item.concepts,
    });
  }
}

function checkCatalog(result: Findings, source: SegmentAnalysis, catalog: CatalogEntry): void {
  const concepts = mentionSet(source.mentions);
  for (const id of catalog.requiredConcepts) {
    if (!concepts.has(id)) {
      result.add({
        code: 'catalog-source-mismatch',
        severity: 'blocking',
        message: `原文未表达商品要求的术语 ${id}`,
        related: [id],
      });
    }
  }
  for (const mention of source.mentions) {
    if (!catalog.allowedConcepts.includes(mention.concept)) {
      result.add({
        code: 'catalog-source-mismatch',
        severity: 'blocking',
        message: `原文表达了不属于本商品的术语 ${mention.concept}`,
        source: [mention],
        related: [mention.concept],
      });
    }
  }
  const unused = new Set(source.quantities.map((_, index) => index));
  for (const value of catalog.quantities) {
    const match = source.quantities.findIndex((q, index) =>
      unused.has(index) && q.kind === value.kind && equivalent(q.normalized, value.value));
    if (match >= 0) {
      unused.delete(match);
    } else {
      result.add({
        code: 'catalog-source-mismatch',
        severity: 'blocking',
        message: `原文没有符合商品约束 ${value.slot} 的数量表达`,
        source: source.quantities.filter(q => q.kind === value.kind),
        related: [value.slot],
      });
    }
  }
}

function checkConflict(
  result: Findings,
  source: SegmentAnalysis,
  target: SegmentAnalysis,
  glossary: Glossary,
): void {
  for (const pair of incompatiblePairs(glossary, mentionSet(source.mentions))) {
    result.add({
      code: 'incompatible-term',
      severity: 'blocking',
      message: '原文同时表达不相容的术语 ' + pair.join(' / '),
      source: source.mentions.filter(m => pair.includes(m.concept)),
      related: pair,
    });
  }
  for (const pair of incompatiblePairs(glossary, mentionSet(target.mentions))) {
    result.add({
      code: 'incompatible-term',
      severity: 'blocking',
      message: '译文同时表达不相容的术语 ' + pair.join(' / '),
      target: target.mentions.filter(m => pair.includes(m.concept)),
      related: pair,
    });
  }
}

function checkConcepts(result: Findings, source: Mention[], target: Mention[], catalog: CatalogEntry,
                       glossary: Glossary): void {
  const left = mentionSet(source);
  const right = mentionSet(target);
  const names = new Map(glossary.concepts.map(c => [c.id, c.label]));
  const required = new Set([
    ...catalog.requiredConcepts,
    ...glossary.concepts.filter(c => c.required).map(c => c.id),
  ]);
  for (const id of left) {
    if (!right.has(id)) {
      result.add({
        code: 'missing-term',
        severity: required.has(id) ? 'blocking' : 'warning',
        message: `译文未保留原文术语“${names.get(id)}”`,
        source: getMentions(source, id),
        related: [id],
      });
    }
  }
  for (const id of right) {
    if (!left.has(id) || !catalog.allowedConcepts.includes(id)) {
      result.add({
        code: 'unexpected-term',
        severity: 'blocking',
        message: `译文增加了原对应文案或商品中没有的术语“${names.get(id)}”`,
        target: getMentions(target, id),
        related: [id],
      });
    }
  }
}

function checkQuantities(result: Findings, source: Quantity[], target: Quantity[]): void {
  const comparison = compareQuantities(source, target);
  for (const [left, right] of comparison.changed) {
    result.add({
      code: 'quantity-changed',
      severity: 'blocking',
      message: `“${left.text}”与“${right.text}”的规范数量不同`,
      source: [left],
      target: [right],
      related: [left.kind],
    });
  }
  for (const left of comparison.missing) {
    result.add({
      code: 'quantity-missing',
      severity: 'blocking',
      message: `译文缺少数量表达“${left.text}”`,
      source: [left],
      related: [left.kind],
    });
  }
  for (const right of comparison.unexpected) {
    result.add({
      code: 'quantity-unexpected',
      severity: 'blocking',
      message: `译文新增数量表达“${right.text}”`,
      target: [right],
      related: [right.kind],
    });
  }
}

function checkAlignment(
  result: Findings, pair: SegmentPair,
  source: SegmentAnalysis, target: SegmentAnalysis,
): void {
  const left = pair.source.map(i => source.sentences[i]);
  const right = pair.target.map(i => target.sentences[i]);
  if (!right.length) {
    result.add({ code: 'unaligned-source', severity: 'blocking',
      message: '原文句段未匹配到译文', source: left });
  } else if (!left.length) {
    result.add({ code: 'unaligned-target', severity: 'blocking',
      message: '译文句段未匹配到原文', target: right });
  } else if (pair.similarity < 0.55) {
    result.add({ code: 'weak-alignment', severity: 'warning',
      message: '句段缺少充分的术语和数量对应证据，需要人工确认',
      source: left, target: right });
  }
}

function checkCatalogPromises(
  result: Findings, sourcePromises: PromiseAnalysis,
  product: CatalogEntry, names: Map<string, string>,
): void {
  for (const rule of product.promises ?? []) {
    const label = names.get(rule.concept) ?? rule.concept;
    const claims = sourcePromises.claims.filter(claim => claim.concept === rule.concept);
    if (!claims.length) {
      if (rule.required !== false) {
        result.add({
          code: 'catalog-promise-mismatch', severity: 'blocking',
          message: `商品目录登记的条件承诺 ${rule.id}（${label}）未在原文中表达，无法核对其适用条件`,
          related: [rule.id, rule.concept],
        });
      }
      continue;
    }
    const claim = claims[0];
    if (rule.boundary && !treeMatchesBoundary(claim.condition, rule.boundary)) {
      const actual = describeTree(claim.condition);
      result.add({
        code: 'catalog-promise-mismatch', severity: 'blocking',
        message: `原文承诺“${label}”不符合目录条件承诺 ${rule.id} 的数量边界：登记要求 ${operatorLabel(rule.boundary.operator)} 规范值 ${rule.boundary.value} ${rule.boundary.kind}；原文实际为“${actual}”`,
        source: [claim.mention, ...(claim.condition ? [claim.condition.span] : [])],
        related: [rule.id, rule.concept, rule.boundary.kind],
      });
    }
    if (rule.logic && claim.condition
        && claim.condition.logic !== rule.logic
        && !(rule.logic === 'and' && claim.condition.logic === 'single')) {
      result.add({
        code: 'catalog-promise-mismatch', severity: 'blocking',
        message: `原文承诺“${label}”的组合逻辑不符合目录规则 ${rule.id}：登记要求 ${rule.logic === 'and' ? '同时满足（且）' : '任意满足（或）'}，原文为 ${claim.condition.logic === 'or' ? '任意满足（或）' : '同时满足（且）'}`,
        source: [claim.mention, claim.condition.span],
        related: [rule.id, rule.concept],
      });
    }
    for (const expected of rule.exclusions ?? []) {
      const satisfied = claim.exclusions.some(exclusion =>
        exclusion.specConcept === expected
        || exclusion.specText.includes(expected)
        || expected.includes(exclusion.specText)
        || exclusion.text.includes(expected));
      if (!satisfied) {
        result.add({
          code: 'catalog-promise-mismatch', severity: 'blocking',
          message: `原文承诺“${label}”缺少目录登记的规格例外“${expected}”；例外只应限制该承诺`,
          source: [claim.mention, ...claim.exclusions],
          related: [rule.id, rule.concept, expected],
        });
      }
    }
  }
}

function checkConditionAmbiguities(
  result: Findings, analysis: PromiseAnalysis, side: 'source' | 'target',
): void {
  for (const ambiguity of analysis.ambiguities) {
    const input: FindingInput = {
      code: 'condition-scope-unclear',
      severity: 'blocking',
      message: `条件作用范围不明确：${ambiguity.reason}；保留证据“${ambiguity.text}”。系统不自行假定最宽或最窄适用范围，请改写文案明确条件与承诺的绑定后重新复核`,
      related: ambiguity.candidates,
    };
    if (side === 'source') {
      input.source = [ambiguity];
    } else {
      input.target = [ambiguity];
    }
    result.add(input);
  }
}

function checkPromisePairs(
  result: Findings,
  pair: SegmentPair,
  pairIndex: number,
  sourcePromises: PromiseAnalysis,
  targetPromises: PromiseAnalysis,
  names: Map<string, string>,
  rows: PromiseComparisonRow[],
): void {
  const sourceClaims = sourcePromises.claims.filter(claim =>
    claim.promiseSentenceIndices.some(index => pair.source.includes(index)));
  const targetClaims = targetPromises.claims.filter(claim =>
    claim.promiseSentenceIndices.some(index => pair.target.includes(index)));
  const groupByConcept = (claims: PromiseClaim[]): Map<string, PromiseClaim[]> => {
    const map = new Map<string, PromiseClaim[]>();
    for (const claim of claims) {
      const list = map.get(claim.concept) ?? [];
      list.push(claim);
      map.set(claim.concept, list);
    }
    return map;
  };
  const sourceByConcept = groupByConcept(sourceClaims);
  const targetByConcept = groupByConcept(targetClaims);
  const concepts = [...new Set([...sourceByConcept.keys(), ...targetByConcept.keys()])].sort();
  for (const concept of concepts) {
    const left = sourceByConcept.get(concept) ?? [];
    const right = targetByConcept.get(concept) ?? [];
    const label = names.get(concept) ?? concept;
    const pairCount = Math.max(left.length, right.length);
    for (let offset = 0; offset < pairCount; offset++) {
      const sourceClaim = left[offset];
      const targetClaim = right[offset];
      if (!sourceClaim || !targetClaim) {
        // 承诺概念整体单侧缺失已由 missing-term / unexpected-term 报告。
        continue;
      }
      const diff: ClaimDiff = compareClaims(sourceClaim, targetClaim);
      const row: PromiseComparisonRow = {
        pairIndex,
        concept,
        label,
        sourceClaimId: sourceClaim.id,
        targetClaimId: targetClaim.id,
        conditionStatus: diff.conditionStatus,
        exclusionStatus: diff.exclusionStatus,
        changes: diff.changes,
        boundaryNote: diff.boundaryNote,
        findingIds: [],
      };
      const detail = toConditionChangeDetail(concept, label, diff);
      if (diff.conditionStatus === 'deleted') {
        const id = result.add({
          code: 'condition-missing', severity: 'blocking',
          message: `承诺“${label}”（${concept}）的适用条件在译文中被删除：原文条件为“${diff.sourceDescription}”，译文变成无条件承诺。${diff.boundaryNote}`,
          source: [sourceClaim.mention, ...(sourceClaim.condition ? [sourceClaim.condition.span] : [])],
          target: [targetClaim.mention],
          related: [concept], conditionChange: detail,
        });
        row.findingIds.push(id);
      } else if (diff.conditionStatus === 'changed') {
        const id = result.add({
          code: 'condition-changed', severity: 'blocking',
          message: `承诺“${label}”（${concept}）的条件在译文中发生变化：${diff.changes.join('；')}。${diff.boundaryNote}`,
          source: [sourceClaim.mention, ...(sourceClaim.condition ? [sourceClaim.condition.span] : [])],
          target: [targetClaim.mention, ...(targetClaim.condition ? [targetClaim.condition.span] : [])],
          related: [concept], conditionChange: detail,
        });
        row.findingIds.push(id);
      } else if (diff.conditionStatus === 'added') {
        const id = result.add({
          code: 'condition-added', severity: 'blocking',
          message: `译文为承诺“${label}”（${concept}）新增了原文没有的条件：“${diff.targetDescription}”。${diff.boundaryNote}`,
          source: [sourceClaim.mention],
          target: [targetClaim.mention, ...(targetClaim.condition ? [targetClaim.condition.span] : [])],
          related: [concept], conditionChange: detail,
        });
        row.findingIds.push(id);
      }
      for (const item of diff.exclusionItems) {
        if (item.status === 'missing') {
          const id = result.add({
            code: 'exception-missing', severity: 'blocking',
            message: `承诺“${label}”（${concept}）对应的规格例外“${item.text}”在译文中丢失；该例外只限制本承诺，不能套用到其他承诺`,
            source: item.span ? [item.span] : [],
            target: [targetClaim.mention],
            related: [concept],
          });
          row.findingIds.push(id);
        } else if (item.status === 'added') {
          const id = result.add({
            code: 'exception-added', severity: 'blocking',
            message: `译文为承诺“${label}”（${concept}）新增了原文没有的规格例外“${item.text}”`,
            source: [sourceClaim.mention],
            target: item.span ? [item.span] : [targetClaim.mention],
            related: [concept],
          });
          row.findingIds.push(id);
        } else {
          const id = result.add({
            code: 'exception-changed', severity: 'blocking',
            message: `承诺“${label}”（${concept}）的规格例外发生变化：原文“${item.text}” → 译文“${item.otherText ?? ''}”`,
            source: item.span ? [item.span] : [sourceClaim.mention],
            target: targetClaim.exclusions,
            related: [concept],
          });
          row.findingIds.push(id);
        }
      }
      rows.push(row);
    }
  }
}

export class Analyzer {
  private readonly matcher: TermMatcher;
  private readonly catalog: Map<string, CatalogEntry>;

  constructor(private readonly glossary: Glossary, catalog: CatalogEntry[]) {
    this.matcher = new TermMatcher(glossary);
    this.catalog = new Map(catalog.map(item => [item.id, item]));
  }

  analyze(caption: Caption): AnalysisReport {
    const product = this.catalog.get(caption.productId);
    if (!product) {
      fail('UNKNOWN_PRODUCT', '商品未登记: ' + caption.productId);
    }
    const source = scan(caption.sourceText, caption.sourceLanguage, this.matcher);
    const target = scan(caption.targetText, caption.targetLanguage, this.matcher);
    const alignment = align(source, target);
    const sourcePromises = extractPromises(source, caption.sourceLanguage, this.glossary, product);
    const targetPromises = extractPromises(target, caption.targetLanguage, this.glossary, product);
    const names = new Map(this.glossary.concepts.map(concept => [concept.id, concept.label]));
    const conditionComparisons: PromiseComparisonRow[] = [];
    const result = new Findings();
    checkAmbiguities(result, source, 'source');
    checkAmbiguities(result, target, 'target');
    checkCatalog(result, source, product);
    checkCatalogPromises(result, sourcePromises, product, names);
    checkConditionAmbiguities(result, sourcePromises, 'source');
    checkConditionAmbiguities(result, targetPromises, 'target');
    checkConflict(result, source, target, this.glossary);
    for (const [pairIndex, pair] of alignment.pairs.entries()) {
      checkAlignment(result, pair, source, target);
      checkConcepts(result, group(source.mentions, source, pair.source),
        group(target.mentions, target, pair.target), product, this.glossary);
      checkQuantities(result, group(source.quantities, source, pair.source),
        group(target.quantities, target, pair.target));
      checkPromisePairs(result, pair, pairIndex, sourcePromises, targetPromises, names, conditionComparisons);
    }
    const findings = result.result();
    const report = {
      glossaryVersion: this.glossary.version,
      source,
      target,
      alignment,
      findings,
      promises: { source: sourcePromises, target: targetPromises },
      conditionComparisons,
    };
    return {
      fingerprint: digest({ caption, glossary: this.glossary, product, report }),
      ...report,
    };
  }
}
