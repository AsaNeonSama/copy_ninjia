import { join } from "node:path";

/**
 * 各语言 README 徽章与图注、各语言 05-dev-workflow 与覆盖率图必须
 * 描述同一次 `bun run test:coverage`。
 *
 * 这组数字分布在 README 徽章与图注、05-dev-workflow 文案、覆盖率图的 aria-label、
 * title 与数值格，由维护者按 `docs/cn/05-dev-workflow.md` 的「同步 README 指标」
 * 逐处更新；本模块拒绝漏改或互相矛盾的指标。
 *
 * 判定分两层，与 performanceRecord.ts 同一口径：
 * 1. 本文件（`bun run check:conventions`，无条件生效）：全部位置必须逐字携带同一组数字。
 * 2. `bun run check:coverage`（scripts/checkCoverageMetrics.ts）：现跑一次覆盖率，
 *    核对这组数字与真实读数一致；要跑整套测试，不进 `bun run check`，
 *    由发布流程和显式指令触发。
 */

/** 一次覆盖率运行的公开数字。 */
export interface CoverageMetrics {
  readonly tests: number;
  readonly files: number;
  readonly expectCalls: number;
  readonly functionPercent: number;
  readonly linePercent: number;
}

/** 同一组指标读数及携带它的位置列表。 */
interface CoverageMetricsSighting {
  readonly metrics: CoverageMetrics;
  readonly places: string[];
}

/** 携带完整指标组的位置：`test:coverage` 那句话，语言无关。 */
export const METRIC_SENTENCE_FILES: readonly string[] = [
  "README.md",
  "docs/en/README.md",
  "docs/ja/README.md",
  "docs/cn/05-dev-workflow.md",
  "docs/en/05-dev-workflow.md",
  "docs/ja/05-dev-workflow.md",
  "public/coverage_light.svg",
  "public/coverage_dark.svg",
];

/** 各数字各占一格画出来的位置：两张覆盖率图的数值单元。 */
const SVG_FILES: readonly string[] = [
  "public/coverage_light.svg",
  "public/coverage_dark.svg",
];

/** 只携带测试数与行覆盖率的位置：各语言 README 顶部的 shields 徽章。 */
const BADGE_FILES: readonly string[] = [
  "README.md",
  "docs/en/README.md",
  "docs/ja/README.md",
];

/** 指标文案一律以这个命令名开头；解析从它之后起算。 */
const COMMAND_MARKER: string = "test:coverage";

/** 数字（含千位分隔符与小数），后面可能紧跟一个百分号。 */
const NUMBER_PATTERN: RegExp = /(\d[\d,]*(?:\.\d+)?)(%)?/g;
/** 覆盖率图里画出数值的文本格，按 tests/files/expect/func/line 顺序出现。 */
const SVG_VALUE_PATTERN: RegExp = /class="val"[^>]*>([^<]+)</g;
const TESTS_BADGE_PATTERN: RegExp = /badge\/Tests-(\d+)_Passed/;
const COVERAGE_BADGE_PATTERN: RegExp = /badge\/Coverage-(\d+(?:\.\d+)?)%25/;

/**
 * 去掉千位分隔符并将数字字符串转为数值。
 *
 * @param raw 原始数字文本
 * @returns 解析出的数值
 */
function parseNumber(raw: string): number {
  return Number(raw.replace(/,/g, ""));
}

/**
 * 从一句指标文案里取出完整指标组：从 `test:coverage` 之后开始收，读满第二个
 * 百分数就停；两端之间各语言的写法落在同一段上。
 *
 * @param line 包含覆盖率指标的单行文本
 * @returns 解析出的覆盖率指标，格式不匹配时返回 null
 */
function metricsFromSentence(line: string): CoverageMetrics | null {
  const start: number = line.indexOf(COMMAND_MARKER);
  if (start < 0) return null;
  const sentence: string = line.slice(start + COMMAND_MARKER.length);
  const values: number[] = [];
  let percentCount: number = 0;
  NUMBER_PATTERN.lastIndex = 0;
  for (
    let match: RegExpExecArray | null = NUMBER_PATTERN.exec(sentence);
    match !== null;
    match = NUMBER_PATTERN.exec(sentence)
  ) {
    values.push(parseNumber(match[1]!));
    if (match[2] !== undefined) percentCount++;
    if (percentCount === 2) break;
  }
  if (percentCount !== 2 || values.length !== 5) return null;
  return {
    tests: values[0]!,
    files: values[1]!,
    expectCalls: values[2]!,
    functionPercent: values[3]!,
    linePercent: values[4]!,
  };
}

/**
 * 一行是否是指标文案：提到 test:coverage，且带至少两个百分数。
 *
 * @param line 待判断的单行文本
 * @returns 为覆盖率指标文案行时返回 true
 */
function isMetricSentence(line: string): boolean {
  if (!line.includes(COMMAND_MARKER)) return false;
  return (line.match(/\d(?:[\d,]*(?:\.\d+)?)%/g)?.length ?? 0) >= 2;
}

/**
 * 收集一个文件里全部指标文案的解析结果。
 *
 * @param path 相对仓库根的文件路径
 * @param source 文件文本内容
 * @param problems 收集格式违规信息的数组
 * @returns 文件内解析成功的覆盖率指标列表
 */
function sentenceMetrics(
  path: string,
  source: string,
  problems: string[]
): CoverageMetrics[] {
  const found: CoverageMetrics[] = [];
  for (const line of source.split("\n")) {
    if (!isMetricSentence(line)) continue;
    const metrics: CoverageMetrics | null = metricsFromSentence(line);
    if (metrics === null) {
      problems.push(
        `${path}: coverage sentence must carry exactly five numbers ` +
        "(tests, files, expect() calls, function %, line %)"
      );
      continue;
    }
    found.push(metrics);
  }
  if (found.length === 0) {
    problems.push(`${path}: no coverage metric sentence found`);
  }
  return found;
}

/**
 * 将覆盖率指标格式化为统一的对照键字符串。
 *
 * @param metrics 覆盖率指标对象
 * @returns 格式化后的指标键文本
 */
function formatMetrics(metrics: CoverageMetrics): string {
  return `${metrics.tests} tests / ${metrics.files} files / ` +
    `${metrics.expectCalls} expect() / ${metrics.functionPercent}% funcs / ` +
    `${metrics.linePercent}% lines`;
}

/**
 * 读出仓库当前声明的覆盖率指标；各位置不一致时返回 null 并记下问题。
 * `bun run check:coverage` 复用它。
 *
 * @param projectRoot 仓库根目录绝对路径
 * @param problems 收集不一致或缺失问题的数组
 * @param fileTexts 可选的预加载文件正文缓存（绝对路径 → 文本），避免重复读盘
 * @returns 全仓一致的覆盖率指标，存在冲突或缺失时返回 null
 */
export async function declaredCoverageMetrics(
  projectRoot: string,
  problems: string[],
  fileTexts?: ReadonlyMap<string, string>
): Promise<CoverageMetrics | null> {
  const initialProblemCount: number = problems.length;
  const seen: Map<string, CoverageMetricsSighting> = new Map();
  const loadedTexts: Map<string, string> = new Map();
  const readMetricFileText = async (relativePath: string): Promise<string> => {
    const cachedLocal: string | undefined = loadedTexts.get(relativePath);
    if (cachedLocal !== undefined) return cachedLocal;
    const absolutePath: string = join(projectRoot, relativePath);
    const text: string = fileTexts?.get(absolutePath) ?? await Bun.file(absolutePath).text();
    loadedTexts.set(relativePath, text);
    return text;
  };
  const record = (metrics: CoverageMetrics, where: string): void => {
    const key: string = formatMetrics(metrics);
    const entry: CoverageMetricsSighting | undefined = seen.get(key);
    if (entry === undefined) seen.set(key, { metrics, places: [where] });
    else entry.places.push(where);
  };

  for (const path of METRIC_SENTENCE_FILES) {
    const source: string = await readMetricFileText(path);
    for (const metrics of sentenceMetrics(path, source, problems)) {
      record(metrics, path);
    }
  }

  for (const path of SVG_FILES) {
    // 图里的数值格与同一张图的 aria-label/title 是两套独立文本，逐格核对。
    const source: string = await readMetricFileText(path);
    const cells: string[] = [];
    SVG_VALUE_PATTERN.lastIndex = 0;
    for (
      let match: RegExpExecArray | null = SVG_VALUE_PATTERN.exec(source);
      match !== null;
      match = SVG_VALUE_PATTERN.exec(source)
    ) cells.push(match[1]!.trim());
    if (cells.length !== 5) {
      problems.push(
        `${path}: must draw exactly five value cells ` +
        `(tests, files, expect() calls, function %, line %), found ${cells.length}`
      );
      continue;
    }
    const drawn: CoverageMetrics | null = metricsFromSentence(
      `${COMMAND_MARKER} ${cells.join(" ")}`
    );
    if (drawn === null) {
      problems.push(`${path}: value cells are not five parsable numbers ending in two percentages`);
      continue;
    }
    record(drawn, `${path} (cells)`);
  }

  for (const path of BADGE_FILES) {
    const source: string = await readMetricFileText(path);
    const tests: RegExpExecArray | null = TESTS_BADGE_PATTERN.exec(source);
    const line: RegExpExecArray | null = COVERAGE_BADGE_PATTERN.exec(source);
    if (tests === null || line === null) {
      problems.push(`${path}: Tests and Coverage badges must both be present`);
      continue;
    }
    // 徽章只带测试数与行覆盖率，其余字段取自同一文件的指标文案，补齐成完整指标组后记入同一张表。
    const sentence: CoverageMetrics | undefined = sentenceMetrics(path, source, [])[0];
    if (sentence === undefined) continue;
    record({
      tests: Number(tests[1]!),
      files: sentence.files,
      expectCalls: sentence.expectCalls,
      functionPercent: sentence.functionPercent,
      linePercent: Number(line[1]!),
    }, `${path} (badges)`);
  }

  if (seen.size <= 1) {
    if (problems.length > initialProblemCount) return null;
    const only: CoverageMetricsSighting | undefined = [...seen.values()][0];
    return only === undefined ? null : only.metrics;
  }
  const detail: string = [...seen]
    .map(([metrics, entry]: [string, CoverageMetricsSighting]): string => `  ${metrics} <- ${entry.places.join(", ")}`)
    .join("\n");
  problems.push(
    "coverage metrics disagree across the project; every location must be rewritten " +
    `from the same bun run test:coverage output:\n${detail}`
  );
  return null;
}

/**
 * 核对全部覆盖率指标位置描述同一次运行。
 *
 * @param projectRoot 仓库根目录绝对路径
 * @param fileTexts 可选的预加载文件正文缓存（绝对路径 → 文本）
 * @returns 覆盖率指标不一致或格式错误的问题列表
 */
export async function collectCoverageMetricProblems(
  projectRoot: string,
  fileTexts?: ReadonlyMap<string, string>
): Promise<readonly string[]> {
  const problems: string[] = [];
  await declaredCoverageMetrics(projectRoot, problems, fileTexts);
  return problems;
}
