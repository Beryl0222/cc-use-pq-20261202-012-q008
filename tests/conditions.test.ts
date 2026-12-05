import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readFileSync } from 'node:fs';
import { parseGlossary, parseCatalog, TermMatcher } from '../src/glossary.js';
import { Analyzer } from '../src/analyzer.js';
import { Store } from '../src/store.js';
import { Workflow } from '../src/workflow.js';
import { reviewView, filterFindings } from '../src/review-view.js';
import { segment, excerpt } from '../src/text.js';
import { quantities } from '../src/quantities.js';
import { extractPromises, compareClaims } from '../src/conditions.js';
import type { Caption, CatalogEntry, Language, SegmentAnalysis } from '../src/model.js';

function sample(name: string): any {
  return JSON.parse(readFileSync('samples/' + name + '.json', 'utf8'));
}

const glossary = parseGlossary(sample('glossary'));
const matcher = new TermMatcher(glossary);

const conditionCatalog: CatalogEntry[] = parseCatalog([
  {
    id: 'cond-test',
    title: '条件承诺测试商品',
    requiredConcepts: [],
    allowedConcepts: ['gift-box', 'fast-shipping', 'custom-spec'],
    quantities: [],
  },
], glossary);
const analyzer = new Analyzer(glossary, conditionCatalog);

const promoCatalog = parseCatalog(sample('promo-catalog'), glossary);
const promoAnalyzer = new Analyzer(glossary, promoCatalog);

const conditionCodes = new Set([
  'condition-missing', 'condition-changed', 'condition-added',
  'condition-scope-unclear', 'exception-missing', 'exception-changed', 'exception-added',
  'catalog-promise-mismatch',
]);

function sideAnalysis(text: string, language: Language): SegmentAnalysis {
  const sentences = segment(text, language);
  const terms = matcher.analyze(sentences, language);
  return {
    sentences,
    mentions: terms.matches,
    ambiguities: terms.ambiguities,
    quantities: sentences.flatMap(sentence => quantities(sentence, language)),
  };
}

function extract(text: string, language: Language = 'zh') {
  return extractPromises(sideAnalysis(text, language), language, glossary, conditionCatalog[0]);
}

function analyzePair(
  sourceText: string,
  targetText: string,
  sourceLanguage: Language = 'zh',
  targetLanguage: Language = 'en',
  engine: Analyzer = analyzer,
  productId = 'cond-test',
) {
  const caption: Caption = { productId, sourceLanguage, targetLanguage, sourceText, targetText };
  return engine.analyze(caption);
}

function conditionFindings(report: ReturnType<Analyzer['analyze']>) {
  return report.findings.filter(f => conditionCodes.has(f.code));
}

function rowFor(report: ReturnType<Analyzer['analyze']>, concept: string) {
  const rows = report.conditionComparisons.filter(r => r.concept === concept);
  assert.equal(rows.length, 1, `应有且仅有一条 ${concept} 比较行，实际 ${rows.length}`);
  return rows[0];
}

/* 1. 同义条件表达：中/英/西习惯说法跨语言等价 */

test('中文门槛的多种同义表达都解析为 gte 同一边界', () => {
  for (const text of ['订单满10件赠礼盒。', '订单达到10件赠礼盒。', '订单至少10件赠礼盒。', '10件起赠礼盒。']) {
    const analysis = extract(text, 'zh');
    const claim = analysis.claims.find(c => c.concept === 'gift-box')!;
    assert.ok(claim, text);
    assert.equal(claim.scope, 'bound', text);
    const atom = claim.condition!.nodes[0] as any;
    assert.equal(atom.operator, 'gte', text);
    assert.equal(atom.quantity.normalized, 10, text);
    assert.equal(analysis.ambiguities.length, 0, text);
  }
});

test('英文 at least / minimum / or more 同义门槛与中文等价', () => {
  const source = '订单满10件赠礼盒。';
  const targets = [
    'Get a gift box with orders of at least 10 pieces.',
    'Get a gift box with a minimum of 10 pieces.',
    'Get a gift box for 10 pieces or more.',
    'Gift box for orders of 10+ pieces.',
  ];
  for (const targetText of targets) {
    const report = analyzePair(source, targetText);
    const issues = conditionFindings(report).filter(f => f.code !== 'quantity-missing' && f.code !== 'quantity-changed');
    assert.deepEqual(issues.map(f => f.code), [], targetText);
    assert.equal(rowFor(report, 'gift-box').conditionStatus, 'equivalent', targetText);
  }
});

test('西班牙文 al menos / o más / a partir de 同义门槛与中文等价', () => {
  const source = '订单满10件赠礼盒。';
  const targets = [
    'Caja de regalo con al menos 10 piezas.',
    'Caja de regalo para 10 piezas o más.',
    'Caja de regalo a partir de 10 piezas.',
  ];
  for (const targetText of targets) {
    const report = analyzePair(source, targetText, 'zh', 'es');
    const issues = conditionFindings(report);
    assert.deepEqual(issues.map(f => f.code), [], targetText);
    assert.equal(rowFor(report, 'gift-box').conditionStatus, 'equivalent', targetText);
    const target = extract(targetText, 'es');
    const atom = target.claims[0].condition!.nodes[0] as any;
    assert.equal(atom.operator, 'gte', targetText);
    assert.equal(atom.quantity.normalized, 10, targetText);
  }
});

/* 2. 单位等值的门槛：双/打/件换算后同一边界 */

test('单位等值门槛不因书写单位不同而判为变化', () => {
  const pairs: [string, string, Language, number][] = [
    ['订单满12双赠礼盒。', 'Gift box for orders of at least 24 pieces.', 'en', 24],
    ['订单满24件赠礼盒。', 'Gift box for orders of at least 2 dozen.', 'en', 24],
    ['订单满1打赠礼盒。', 'Caja de regalo con al menos 12 piezas.', 'es', 12],
    ['订单满2打赠礼盒。', 'Gift box for orders of 24 pieces or more.', 'en', 24],
  ];
  for (const [sourceText, targetText, lang, normalized] of pairs) {
    const source = extract(sourceText, 'zh');
    const sourceAtom = source.claims[0].condition!.nodes[0] as any;
    assert.equal(sourceAtom.quantity.normalized, normalized, sourceText);
    const target = extract(targetText, lang);
    const targetAtom = target.claims[0].condition!.nodes[0] as any;
    assert.equal(targetAtom.quantity.normalized, normalized, targetText);
    assert.equal(targetAtom.operator, 'gte', targetText);
    const report = analyzePair(sourceText, targetText, 'zh', lang);
    assert.equal(rowFor(report, 'gift-box').conditionStatus, 'equivalent', `${sourceText} -> ${targetText}`);
    assert.deepEqual(conditionFindings(report), [], `${sourceText} -> ${targetText}`);
  }
});

/* 3. 达到与超过边界不同：相同数值也不能等价 */

test('gte 与 gt 在相同数值处的边界差异被报告并说明买家待遇', () => {
  const report = analyzePair('订单满10件赠礼盒。', 'Get a gift box for orders of more than 10 pieces.');
  const changed = report.findings.find(f => f.code === 'condition-changed')!;
  assert.ok(changed, '应产生 condition-changed');
  assert.equal(changed.severity, 'blocking');
  assert.ok(changed.conditionChange);
  assert.match(changed.conditionChange!.boundaryNote, /恰好.*10|等于 10/);
  assert.match(changed.message, /超过/);
  const row = rowFor(report, 'gift-box');
  assert.equal(row.conditionStatus, 'changed');
  assert.ok(row.boundaryNote.includes('10'));
  const sourceClaim = report.promises.source.claims[0];
  const targetClaim = report.promises.target.claims[0];
  assert.equal((sourceClaim.condition!.nodes[0] as any).operator, 'gte');
  assert.equal((targetClaim.condition!.nodes[0] as any).operator, 'gt');
  // 证据区间可回溯到原文与译文的真实文字。
  const sourceConditionSpan = changed.source.find(span => excerpt('订单满10件赠礼盒。', span) === '满10件')!;
  assert.ok(sourceConditionSpan);
  assert.ok(changed.target.some(span =>
    excerpt('Get a gift box for orders of more than 10 pieces.', span).includes('more than 10')));
});

test('反向把“超过10”译成“至少10”同样阻断并指出边界', () => {
  const report = analyzePair('订单超过10件赠礼盒。', 'Get a gift box with at least 10 pieces.');
  const changed = report.findings.find(f => f.code === 'condition-changed')!;
  assert.ok(changed);
  assert.match(changed.conditionChange!.boundaryNote, /恰好/);
});

/* 4. 组合条件：且（同时满足）与或（任意满足）必须区分 */

test('且与或的组合逻辑跨语言保持一致时等价，翻转逻辑即阻断', () => {
  const sourceText = '订单满10件且满2双赠礼盒。';
  const andTarget = 'Gift box for orders of at least 10 pieces and at least 2 pairs.';
  const andReport = analyzePair(sourceText, andTarget);
  assert.equal(rowFor(andReport, 'gift-box').conditionStatus, 'equivalent');
  assert.deepEqual(conditionFindings(andReport), []);
  assert.equal(extract(sourceText, 'zh').claims[0].condition!.logic, 'and');
  assert.equal(extract(andTarget, 'en').claims[0].condition!.logic, 'and');

  const orTarget = 'Gift box for orders of at least 10 pieces or at least 2 pairs.';
  const orReport = analyzePair(sourceText, orTarget);
  const changed = orReport.findings.find(f => f.code === 'condition-changed')!;
  assert.ok(changed);
  assert.match(changed.message, /组合逻辑/);
  assert.match(changed.conditionChange!.changes.join(' '), /任意满足|或/);
  assert.equal(rowFor(orReport, 'gift-box').conditionStatus, 'changed');
  assert.equal(extract(orTarget, 'en').claims[0].condition!.logic, 'or');
  assert.equal(extract('订单满10件或满2双赠礼盒。', 'zh').claims[0].condition!.logic, 'or');
});

/* 5. 例外只作用于它对应的承诺，不得跨承诺套用 */

test('规格例外的归属按承诺概念分别比较，移动例外会同时报告丢失与新增', () => {
  const sourceText = '订单满10件赠礼盒。满20件享快速发货，定制规格除外。';
  const source = extract(sourceText, 'zh');
  const gift = source.claims.find(c => c.concept === 'gift-box')!;
  const shipping = source.claims.find(c => c.concept === 'fast-shipping')!;
  assert.equal(gift.exclusions.length, 0);
  assert.equal(shipping.exclusions.length, 1);
  assert.equal(shipping.exclusions[0].specConcept, 'custom-spec');
  assert.equal(shipping.exclusions[0].specText, '定制规格');

  const movedTarget = 'Orders of at least 10 pieces get a gift box, excluding custom specs. Fast shipping for orders of 20 pieces or more.';
  const report = analyzePair(sourceText, movedTarget);
  const missing = report.findings.find(f => f.code === 'exception-missing')!;
  const added = report.findings.find(f => f.code === 'exception-added')!;
  assert.ok(missing && added);
  assert.deepEqual(missing.related, ['fast-shipping']);
  assert.deepEqual(added.related, ['gift-box']);
  assert.match(missing.message, /快速发货/);
  const sourceTextFull = sourceText;
  assert.ok(missing.source.some(span => excerpt(sourceTextFull, span) === '定制规格除外'));
  assert.ok(added.target.some(span =>
    excerpt(movedTarget, span).toLowerCase().includes('excluding custom specs')));
  assert.equal(rowFor(report, 'fast-shipping').exclusionStatus, 'missing');
  assert.equal(rowFor(report, 'gift-box').exclusionStatus, 'added');
  // 关键不变量：源端快速发货的例外永远不会被拿去和译文礼盒承诺比较。
  assert.ok(!report.findings.some(f => f.code === 'exception-missing' && f.related.includes('gift-box')));
  assert.ok(!report.findings.some(f => f.code === 'exception-added' && f.related.includes('fast-shipping')));

  // 例外正确留在快速发货承诺上时，不产生例外问题。
  const faithfulTarget = 'Orders of at least 10 pieces get a gift box. Fast shipping for orders of 20 pieces or more, excluding custom specs.';
  const faithful = analyzePair(sourceText, faithfulTarget);
  assert.deepEqual(faithful.findings.filter(f => f.code.startsWith('exception')), []);
  assert.equal(rowFor(faithful, 'fast-shipping').exclusionStatus, 'equivalent');
  assert.equal(rowFor(faithful, 'gift-box').exclusionStatus, 'none');
});

test('同一条件不得被套到两个各自有门槛的承诺上', () => {
  const sourceText = '订单满10件赠礼盒。满20件享快速发货。';
  // 译文把礼盒的 10 门槛合并覆盖了两个承诺，快速发货的 20 边界被改变。
  const mergedTarget = 'Get a gift box and fast shipping for orders of 10 or more pieces.';
  const report = analyzePair(sourceText, mergedTarget);
  const shippingRow = rowFor(report, 'fast-shipping');
  assert.equal(shippingRow.conditionStatus, 'changed');
  const finding = report.findings.find(f => f.code === 'condition-changed' && f.related.includes('fast-shipping'))!;
  assert.ok(finding);
  assert.match(finding.message, /快速发货/);
  assert.match(shippingRow.boundaryNote, /10[–-]19|最低满足量为 20、译文为 10/);
  assert.equal(rowFor(report, 'gift-box').conditionStatus, 'equivalent');
});

/* 6. 条件跨句：条件句与承诺句分离时仍能正确绑定 */

test('条件在独立句段、承诺在另一句时跨句绑定并与单句译文等价', () => {
  const sourceText = '订单满10件。赠精美礼盒。';
  const targetText = 'Get a gift box with orders of at least 10 pieces.';
  const source = extract(sourceText, 'zh');
  const claim = source.claims.find(c => c.concept === 'gift-box')!;
  assert.equal(claim.scope, 'bound');
  assert.equal(claim.condition!.logic, 'single');
  assert.equal((claim.condition!.nodes[0] as any).operator, 'gte');
  assert.deepEqual(claim.promiseSentenceIndices, [1]);
  assert.ok(claim.conditionSentenceIndices.includes(0));
  assert.equal(source.ambiguities.length, 0);

  const report = analyzePair(sourceText, targetText);
  assert.deepEqual(conditionFindings(report), []);
  assert.equal(rowFor(report, 'gift-box').conditionStatus, 'equivalent');
});

/* 7. 条件作用不明：保留证据、阻断发布、修订后才能重新办理 */

function setupWorkflow(t: { after: (fn: () => void) => void }) {
  const path = mkdtempSync(join(tmpdir(), 'market-lingo-cond-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const store = new Store(join(path, 'state.json'));
  const workflow = new Workflow(store, analyzer, () => '2026-12-05T08:00:00.000Z');
  return { store, workflow, path };
}

test('条件作用不明产生阻断问题且不能由人工接受绕过，修订明确后可发布', t => {
  const { workflow } = setupWorkflow(t);
  const unclear: Caption = {
    productId: 'cond-test',
    sourceLanguage: 'zh',
    targetLanguage: 'en',
    sourceText: '满10件。礼盒，快速发货。',
    targetText: 'Gift box, fast shipping.',
  };
  const doc = workflow.create('scope-unclear', unclear);
  const fp = doc.revision.report.fingerprint;
  const ambiguity = doc.revision.report.findings.find(f => f.code === 'condition-scope-unclear')!;
  assert.ok(ambiguity, '应报告条件作用不明');
  assert.equal(ambiguity.severity, 'blocking');
  assert.deepEqual(ambiguity.related.sort(), ['fast-shipping', 'gift-box']);
  assert.ok(ambiguity.source.some(span => excerpt(unclear.sourceText, span) === '满10件'));

  workflow.requestReview('scope-unclear', 1, fp);
  assert.throws(
    () => workflow.acceptWarning('scope-unclear', {
      version: 1, fingerprint: fp, findingId: ambiguity.id,
      reviewer: '复核人', reason: '试图接受',
    }),
    (error: unknown) => (error as any).code === 'BLOCKING_FINDING',
  );
  assert.throws(
    () => workflow.publish('scope-unclear', { version: 1, fingerprint: fp, reviewer: '复核人' }),
    (error: unknown) => (error as any).code === 'UNRESOLVED_FINDINGS',
  );

  // 修订为每个承诺写明各自条件，作用范围明确。
  const clear: Caption = {
    productId: 'cond-test',
    sourceLanguage: 'zh',
    targetLanguage: 'en',
    sourceText: '订单满10件赠礼盒。快速发货。',
    targetText: 'Get a gift box with orders of at least 10 pieces. Fast shipping is available.',
  };
  const revised = workflow.revise('scope-unclear', 1, clear);
  assert.equal(revised.revision.version, 2);
  const fp2 = revised.revision.report.fingerprint;
  assert.equal(revised.revision.report.findings.filter(f => conditionCodes.has(f.code)).length, 0);
  workflow.requestReview('scope-unclear', 2, fp2);
  const publication = workflow.publish('scope-unclear', { version: 2, fingerprint: fp2, reviewer: '复核人' });
  assert.equal(publication.version, 2);
  // 旧版不明证据仍保留在历史中。
  const restored = workflow.get('scope-unclear');
  assert.ok(restored.history[0].report.findings.some(f => f.code === 'condition-scope-unclear'));
});

test('实际条件变化的文案在复核流程中被拒绝，忠实修订后才能发布', t => {
  const { workflow } = setupWorkflow(t);
  const changed: Caption = {
    productId: 'cond-test',
    sourceLanguage: 'zh',
    targetLanguage: 'en',
    sourceText: '订单满10件赠礼盒。',
    targetText: 'Get a gift box for every order.',
  };
  const created = workflow.create('cond-deleted', changed);
  const fp = created.revision.report.fingerprint;
  const deleted = created.revision.report.findings.find(f => f.code === 'condition-missing')!;
  assert.ok(deleted);
  workflow.requestReview('cond-deleted', 1, fp);
  assert.throws(
    () => workflow.publish('cond-deleted', { version: 1, fingerprint: fp, reviewer: '复核人' }),
    /未解决/,
  );
  const fixed: Caption = {
    ...changed,
    targetText: 'Get a gift box with orders of at least 10 pieces.',
  };
  const revised = workflow.revise('cond-deleted', 1, fixed);
  const fp2 = revised.revision.report.fingerprint;
  assert.equal(revised.revision.report.findings.some(f => f.code === 'condition-missing'), false);
  workflow.requestReview('cond-deleted', 2, fp2);
  const pub = workflow.publish('cond-deleted', { version: 2, fingerprint: fp2, reviewer: '复核人' });
  assert.equal(pub.version, 2);
});

/* 8. 商品目录可登记条件承诺；无 promises 的旧目录记录保持兼容 */

test('目录条件承诺规则参与商品约束核对，旧目录无该字段仍正常', () => {
  const parsed = parseCatalog(sample('promo-catalog'), glossary);
  const rules = parsed[0].promises!;
  assert.equal(rules.length, 2);
  assert.equal(rules[0].id, 'gift-threshold');
  assert.deepEqual(rules[0].boundary, { kind: 'count', operator: 'gte', value: 10 });
  assert.equal(rules[1].exclusions?.[0], 'custom-spec');

  const good = promoAnalyzer.analyze(parseCaptionSafe('promo-good'));
  assert.equal(good.findings.filter(f => f.severity === 'blocking').length, 0,
    good.findings.map(f => f.code + ':' + f.message).join('\n'));
  assert.deepEqual(conditionFindings(good), []);

  const bad = promoAnalyzer.analyze(parseCaptionSafe('promo-bad'));
  assert.ok(bad.findings.some(f => f.code === 'condition-missing' && f.related.includes('gift-box')));
  assert.ok(bad.findings.some(f => f.code === 'condition-changed' && f.related.includes('fast-shipping')));
  // 源文案本身符合目录登记，因此不应出现目录承诺不符。
  assert.equal(bad.findings.some(f => f.code === 'catalog-promise-mismatch'), false);

  // 原始样例目录没有 promises 字段：解析后为空数组，既有校对行为不变。
  const legacy = parseCatalog(sample('catalog'), glossary);
  assert.ok(legacy.every(entry => Array.isArray(entry.promises) && entry.promises.length === 0));
  const legacyReport = new Analyzer(glossary, legacy).analyze(parseCaptionSafe('correct'));
  assert.equal(legacyReport.findings.filter(f => f.severity === 'blocking').length, 0);
  assert.deepEqual(conditionFindings(legacyReport), []);
});

test('目录承诺规则拒绝无效概念引用和不属于可表达术语的锚点', () => {
  assert.throws(
    () => parseCatalog([{ id: 'x', title: 'x', requiredConcepts: [], allowedConcepts: ['gift-box'], quantities: [],
      promises: [{ id: 'p1', concept: 'ghost' }] }], glossary),
    /未登记的术语/,
  );
  assert.throws(
    () => parseCatalog([{ id: 'x', title: 'x', requiredConcepts: [], allowedConcepts: [], quantities: [],
      promises: [{ id: 'p1', concept: 'gift-box' }] }], glossary),
    /可表达术语/,
  );
  assert.throws(
    () => parseCatalog([{ id: 'x', title: 'x', requiredConcepts: [], allowedConcepts: ['gift-box'], quantities: [],
      promises: [{ id: 'p1', concept: 'gift-box', boundary: { kind: 'count', operator: '===', value: 1 } }] }], glossary),
    /算子/,
  );
});

/* 9. 复核视图与过滤暴露承诺矩阵和结构化边界说明 */

test('reviewView 输出承诺条件、比较矩阵并可按新问题码过滤', t => {
  const { workflow } = setupWorkflow(t);
  const caption: Caption = {
    productId: 'cond-test',
    sourceLanguage: 'zh',
    targetLanguage: 'en',
    sourceText: '订单满10件赠礼盒。',
    targetText: 'Get a gift box for orders of more than 10 pieces.',
  };
  const doc = workflow.create('view', caption);
  const view = reviewView(doc);
  assert.ok(view.promises.source.some((c: any) => c.concept === 'gift-box' && c.conditionText.includes('达到')));
  assert.ok(view.promises.target.some((c: any) => c.concept === 'gift-box' && c.conditionText.includes('超过')));
  const comparison = view.promises.comparisons.find((r: any) => r.concept === 'gift-box');
  assert.ok(comparison);
  assert.equal(comparison.conditionStatus, 'changed');
  assert.ok(comparison.findingIds.length >= 1);
  const filtered = filterFindings(doc, { code: 'condition-changed', unresolvedOnly: true });
  assert.equal(filtered.length, 1);
  assert.match(filtered[0].conditionChange!.boundaryNote, /10/);
  // 证据高亮拼接仍覆盖原句。
  const targetRows = view.pairs.flatMap(pair => pair.target);
  for (const row of targetRows) {
    assert.equal(row.highlights.map(h => h.text).join(''), row.sentence);
  }
});

/* 10. 纯比较函数对无条件/有条件承诺的判定 */

test('compareClaims 区分无条件化、新增条件与例外归属', () => {
  const source = extract('订单满10件赠礼盒。', 'zh').claims[0];
  const unconditionalTarget = extract('Get a gift box.', 'en').claims[0];
  const deleted = compareClaims(source, unconditionalTarget);
  assert.equal(deleted.conditionStatus, 'deleted');
  assert.match(deleted.boundaryNote, /错误给予/);

  const addedSource = extract('赠礼盒。', 'zh').claims[0];
  const conditionalTarget = extract('Get a gift box with at least 10 pieces.', 'en').claims[0];
  const added = compareClaims(addedSource, conditionalTarget);
  assert.equal(added.conditionStatus, 'added');
  assert.match(added.boundaryNote, /错误拒绝/);

  const bothUnconditional = compareClaims(addedSource, extract('Get a gift box.', 'en').claims[0]);
  assert.equal(bothUnconditional.conditionStatus, 'equivalent');
});

function parseCaptionSafe(name: string): Caption {
  return JSON.parse(readFileSync('samples/' + name + '.json', 'utf8')) as Caption;
}
