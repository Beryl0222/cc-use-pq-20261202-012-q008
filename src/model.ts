export type Language = 'zh' | 'en' | 'es';

export const languages: readonly Language[] = ['zh', 'en', 'es'];

export interface Span {
  start: number;
  end: number;
}

export interface Token extends Span {
  surface: string;
  key: string;
  kind: 'word' | 'han' | 'number' | 'punctuation';
}

export interface Sentence extends Span {
  index: number;
  text: string;
  tokens: Token[];
}

export interface Phrase {
  text: string;
  language: Language;
}

export interface Concept {
  id: string;
  label: string;
  phrases: Phrase[];
  category: 'material' | 'product' | 'property' | 'packaging' | 'shipping';
  required: boolean;
  incompatible: string[];
}

export interface Glossary {
  version: string;
  concepts: Concept[];
}

export interface CatalogEntry {
  id: string;
  title: string;
  requiredConcepts: string[];
  allowedConcepts: string[];
  quantities: ExpectedQuantity[];
  /** 登记在商品目录中的条件承诺规则；旧目录没有该字段时按无规则处理，保持兼容。 */
  promises?: CatalogPromiseRule[];
}

export type BoundaryOperator = 'gte' | 'gt' | 'lte' | 'lt' | 'eq';

export const boundaryOperators: readonly BoundaryOperator[] = ['gte', 'gt', 'lte', 'lt', 'eq'];

export interface BoundaryConstraint {
  kind: QuantityKind;
  operator: BoundaryOperator;
  /** 已按单位换算后的规范值，与 ExpectedQuantity.value 口径一致。 */
  value: number;
}

export interface CatalogPromiseRule {
  id: string;
  /** 承诺锚点概念，例如 gift-box / fast-shipping，必须已在术语表登记并属于 allowedConcepts。 */
  concept: string;
  /** 承诺必须携带的数量边界；缺省表示只登记承诺本身。 */
  boundary?: BoundaryConstraint;
  /** 多个门槛之间要求的组合逻辑。 */
  logic?: 'and' | 'or';
  /** 必须出现的规格例外，元素为术语编号或自由文本证据。 */
  exclusions?: string[];
  /** 是否要求原文必须表达该承诺，默认 true。 */
  required?: boolean;
}

/** 数量条件原子：operator 决定边界方向，quantity 保留原始单位与规范值。 */
export interface QuantityConditionAtom extends Span {
  kind: 'quantity';
  operator: BoundaryOperator;
  quantity: Quantity;
  text: string;
  /** 触发该条件的标记原文，如“满”“at least”“más de”。 */
  marker: string;
  markerSpan: Span;
  /** 标记与数值的关系无法可靠判定时为 false。 */
  clear: boolean;
  /** 无显式门槛标记、由承诺/利益语境推断出的“达到”门槛。 */
  inferred?: boolean;
}

/** 规格例外原子，例如“定制规格除外”；能关联术语时记录 specConcept。 */
export interface SpecExclusion extends Span {
  kind: 'exclusion';
  text: string;
  marker: string;
  specText: string;
  specSpan: Span;
  specConcept: string | null;
}

export type ConditionAtom = QuantityConditionAtom;

export interface ConditionTree {
  /** single=单个门槛；and=同时满足；or=任意满足。 */
  logic: 'single' | 'and' | 'or';
  nodes: ConditionNode[];
  span: Span;
  text: string;
  connectives: Span[];
  clarity: 'clear' | 'unclear';
}

export type ConditionNode = ConditionAtom | ConditionTree;

export interface PromiseClaim {
  id: string;
  concept: string;
  mention: Mention;
  /** 承诺锚点所在句段。 */
  promiseSentenceIndices: number[];
  /** 条件证据涉及的句段（可能跨句）。 */
  conditionSentenceIndices: number[];
  /** null 表示无条件承诺（人人可享）。 */
  condition: ConditionTree | null;
  exclusions: SpecExclusion[];
  /** bound=条件与承诺的绑定有充分证据；unclear=作用范围不能确定。 */
  scope: 'bound' | 'unclear';
  scopeReason: string | null;
  evidence: Span[];
}

export interface ConditionScopeAmbiguity extends Span {
  id: string;
  text: string;
  reason: string;
  candidates: string[];
  sentenceIndices: number[];
}

export interface PromiseAnalysis {
  claims: PromiseClaim[];
  ambiguities: ConditionScopeAmbiguity[];
}

export interface ConditionChangeDetail {
  concept: string;
  label: string;
  status: 'deleted' | 'changed' | 'added';
  changes: string[];
  sourceDescription: string | null;
  targetDescription: string | null;
  boundaryNote: string;
}

export interface PromiseComparisonRow {
  pairIndex: number;
  concept: string;
  label: string;
  sourceClaimId: string | null;
  targetClaimId: string | null;
  conditionStatus: 'equivalent' | 'deleted' | 'added' | 'changed';
  exclusionStatus: 'equivalent' | 'missing' | 'added' | 'changed' | 'none';
  changes: string[];
  boundaryNote: string;
  findingIds: string[];
}

export type QuantityKind = 'count' | 'length' | 'mass' | 'duration';

export interface ExpectedQuantity {
  slot: string;
  kind: QuantityKind;
  value: number;
}

export interface Quantity extends Span {
  kind: QuantityKind;
  unit: string;
  value: number;
  normalized: number;
  text: string;
}

export interface Mention extends Span {
  concept: string;
  text: string;
  tokenStart: number;
  tokenEnd: number;
}

export interface TermAnalysis {
  matches: Mention[];
  ambiguities: TermAmbiguity[];
}

export interface TermAmbiguity extends Span {
  text: string;
  concepts: string[];
}

export interface SegmentAnalysis {
  sentences: Sentence[];
  mentions: Mention[];
  ambiguities: TermAmbiguity[];
  quantities: Quantity[];
}

export interface SegmentPair {
  source: number[];
  target: number[];
  similarity: number;
  cost: number;
}

export interface Alignment {
  pairs: SegmentPair[];
  score: number;
}

export type IssueCode =
  | 'missing-term'
  | 'unexpected-term'
  | 'ambiguous-term'
  | 'incompatible-term'
  | 'quantity-missing'
  | 'quantity-unexpected'
  | 'quantity-changed'
  | 'unaligned-source'
  | 'unaligned-target'
  | 'weak-alignment'
  | 'catalog-source-mismatch'
  | 'catalog-promise-mismatch'
  | 'condition-missing'
  | 'condition-changed'
  | 'condition-added'
  | 'condition-scope-unclear'
  | 'exception-missing'
  | 'exception-changed'
  | 'exception-added';

export interface Finding {
  id: string;
  code: IssueCode;
  severity: 'warning' | 'blocking';
  message: string;
  source: Span[];
  target: Span[];
  related: string[];
  /** 条件承诺类问题的结构化差异，供报告与复核视图直接展示。 */
  conditionChange?: ConditionChangeDetail;
}

export interface Caption {
  productId: string;
  sourceLanguage: Language;
  sourceText: string;
  targetLanguage: Language;
  targetText: string;
}

export interface AnalysisReport {
  fingerprint: string;
  glossaryVersion: string;
  source: SegmentAnalysis;
  target: SegmentAnalysis;
  alignment: Alignment;
  findings: Finding[];
  promises: {
    source: PromiseAnalysis;
    target: PromiseAnalysis;
  };
  conditionComparisons: PromiseComparisonRow[];
}

export interface Decision {
  findingId: string;
  disposition: 'accepted' | 'resolved';
  reviewer: string;
  reason: string;
  at: string;
}

export interface DraftRevision {
  version: number;
  caption: Caption;
  report: AnalysisReport;
  createdAt: string;
  decisions: Decision[];
}

export interface Publication {
  documentId: string;
  version: number;
  productId: string;
  language: Language;
  text: string;
  reportFingerprint: string;
  publishedAt: string;
  reviewer: string;
}

export type DocumentStatus = 'editing' | 'review' | 'published';

export interface CaptionDocument {
  id: string;
  revision: DraftRevision;
  history: DraftRevision[];
  status: DocumentStatus;
  publications: Publication[];
  updatedAt: string;
}

export interface State {
  schemaVersion: 1;
  sequence: number;
  documents: CaptionDocument[];
}

export interface AuditEntry {
  sequence: number;
  action: string;
  documentId: string;
  version: number;
  time: string;
}

export class DomainError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'DomainError';
  }
}

export function fail(code: string, message: string): never {
  throw new DomainError(code, message);
}

export function isLanguage(value: unknown): value is Language {
  return languages.includes(value as Language);
}

export function asRecord(value: unknown, context: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail('INVALID_INPUT', context + ' 必须是对象');
  }
  return value as Record<string, unknown>;
}

export function asText(value: unknown, context: string, max = 20000): string {
  if (typeof value !== 'string') {
    fail('INVALID_INPUT', context + ' 必须是文本');
  }
  if (!value.trim() || value.length > max || value.includes('\u0000')) {
    fail('INVALID_INPUT', context + ' 为空、过长或含无效字符');
  }
  return value;
}

export function asId(value: unknown, context: string): string {
  const id = asText(value, context, 100);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id)) {
    fail('INVALID_INPUT', context + ' 包含不支持的字符');
  }
  return id;
}

export function asArray(value: unknown, context: string): unknown[] {
  if (!Array.isArray(value)) {
    fail('INVALID_INPUT', context + ' 必须是数组');
  }
  return value;
}

export function asBoolean(value: unknown, context: string): boolean {
  if (typeof value !== 'boolean') {
    fail('INVALID_INPUT', context + ' 必须是布尔值');
  }
  return value;
}

export function asPositive(value: unknown, context: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    fail('INVALID_INPUT', context + ' 必须是正有限数');
  }
  return value;
}

export function asLanguage(value: unknown, context: string): Language {
  if (!isLanguage(value)) {
    fail('INVALID_INPUT', context + ' 语言不受支持');
  }
  return value;
}

export function spanOf(value: Span): Span {
  return { start: value.start, end: value.end };
}

export function contains(outer: Span, inner: Span): boolean {
  return outer.start <= inner.start && inner.end <= outer.end;
}

export function overlaps(left: Span, right: Span): boolean {
  return left.start < right.end && right.start < left.end;
}

export function compareSpans(left: Span, right: Span): number {
  return left.start - right.start || left.end - right.end;
}

export function checkUnique<T>(items: T[], key: (item: T) => string, context: string): void {
  const seen = new Set<string>();
  for (const item of items) {
    const id = key(item);
    if (seen.has(id)) {
      fail('INVALID_INPUT', context + ' 重复: ' + id);
    }
    seen.add(id);
  }
}

export function flatUnique(values: string[]): string[] {
  return [...new Set(values)];
}
