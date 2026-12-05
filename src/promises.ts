/**
 * 条件承诺子系统入口别名。
 * 核心实现位于 ./conditions.js，这里提供按“承诺（promises）”语义命名的导入路径。
 */
export * from './conditions.js';
export { extractPromises as extractPromiseAnalysis } from './conditions.js';
export { compareClaims as comparePromiseClaims } from './conditions.js';
