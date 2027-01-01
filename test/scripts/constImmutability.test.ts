/** 常量目录对象元素常量表编译期不可变性断言门禁测试。 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type ts from "typescript";
import { collectConstImmutabilityAssertionProblems } from "../../scripts/conventions/constImmutability";
import { exportedConstDeclarations } from "../../scripts/conventions/constsProgram";
import { createTypeCheckProgram } from "../../scripts/conventions/sourceAnalysis";

const PROJECT_ROOT: string = join(import.meta.dir, "..", "..");
const MEMORY_PROMPTS: string = join(PROJECT_ROOT, "packages", "consts", "aiChat", "prompts", "memory.ts");
const TRANSCRIPT_PROMPTS: string = join(PROJECT_ROOT, "packages", "consts", "aiChat", "prompts", "transcript.ts");
const FIXTURE_DIR: string = mkdtempSync(join(tmpdir(), "const-immutability-"));
const FUNCTIONS_FIXTURE: string = join(FIXTURE_DIR, "functions.ts");
const REGEXP_FIXTURE: string = join(FIXTURE_DIR, "regexp.ts");
const SHADOW_A_FIXTURE: string = join(FIXTURE_DIR, "shadowA.ts");
const SHADOW_B_FIXTURE: string = join(FIXTURE_DIR, "shadowB.ts");
const MUTABLE_FIXTURE: string = join(FIXTURE_DIR, "mutable.ts");
const ASSERTION_FIXTURE: string = join(FIXTURE_DIR, "assertion.ts");

await Bun.write(FUNCTIONS_FIXTURE, [
  "export const HANDLERS: Readonly<Record<string, () => void>> = { tick: (): void => {} };",
  "",
].join("\n"));
await Bun.write(REGEXP_FIXTURE, [
  "export const MUTABLE_PATTERN: RegExp = /a/;",
  "export const MUTABLE_PATTERN_LIST: readonly RegExp[] = [/a/];",
  "export const MUTABLE_PATTERN_TABLE: Readonly<{ pattern: RegExp }> = { pattern: /a/ };",
  "export const READONLY_PATTERN: Readonly<RegExp> = /b/;",
  "export const READONLY_PATTERN_LIST: readonly Readonly<RegExp>[] = [/b/];",
  "",
].join("\n"));
await Bun.write(SHADOW_A_FIXTURE, [
  "export const SAME_NAME_TABLE: Readonly<{ readonly inner: Readonly<{ readonly label: string }> }> = { inner: { label: \"a\" } };",
  "",
].join("\n"));
await Bun.write(SHADOW_B_FIXTURE, [
  "export const SAME_NAME_TABLE: Readonly<{ readonly inner: Readonly<{ readonly label: string }> }> = { inner: { label: \"b\" } };",
  "",
].join("\n"));
await Bun.write(MUTABLE_FIXTURE, [
  "export const MUTABLE_TABLE: { inner: { label: string } } = { inner: { label: \"m\" } };",
  "",
].join("\n"));

afterAll((): void => {
  rmSync(FIXTURE_DIR, { recursive: true, force: true });
});

async function problemsFor(files: readonly string[], assertionSource: string): Promise<readonly string[]> {
  await Bun.write(ASSERTION_FIXTURE, assertionSource);
  const program: ts.Program = createTypeCheckProgram(
    PROJECT_ROOT,
    [...files, ASSERTION_FIXTURE]
  );
  const assertionSourceFile: ts.SourceFile = program.getSourceFile(ASSERTION_FIXTURE)!;
  return collectConstImmutabilityAssertionProblems({
    projectRoot: PROJECT_ROOT,
    checker: program.getTypeChecker(),
    declarations: exportedConstDeclarations(program, files),
    assertionSourceFile,
  });
}

describe("带对象元素的常量表必须有不可变性断言", () => {
  test("断言文件没访问过的对象元素常量逐个报出", async () => {
    const problems: readonly string[] = await problemsFor([MEMORY_PROMPTS], "");
    expect(problems.some((problem: string): boolean => problem.includes("REPLY_CONTEXT_SECTION_TEXT holds object elements"))).toBeTrue();
  });

  test("紧跟 @ts-expect-error 注释且经 TypeChecker 解析到声明本身的访问才算已断言", async () => {
    const importLine: string = `import { REPLY_CONTEXT_SECTION_TEXT } from "${MEMORY_PROMPTS.replace(/\.ts$/, "")}";\n`;
    const flagged = async (assertionSource: string): Promise<boolean> =>
      (await problemsFor([MEMORY_PROMPTS], assertionSource)).some((problem: string): boolean => problem.includes("REPLY_CONTEXT_SECTION_TEXT"));
    expect(await flagged(importLine)).toBeTrue();
    expect(await flagged(`${importLine}void REPLY_CONTEXT_SECTION_TEXT.referenceMemory.header;\n`)).toBeTrue();
    expect(await flagged(`${importLine}// @ts-expect-error REPLY_CONTEXT_SECTION_TEXT.referenceMemory 只读\nconst x = 1;\nvoid x;\n`)).toBeTrue();
    expect(await flagged(`${importLine}// @ts-expect-error 只读\nREPLY_CONTEXT_SECTION_TEXT.referenceMemory.header = "x";\n`)).toBeFalse();
    expect(await flagged(`${importLine}  // @ts-expect-error 只读；多行说明\n  // 接着写第二行。\n  REPLY_CONTEXT_SECTION_TEXT.referenceMemory.header = "x";\n`)).toBeFalse();
  });

  test("不同模块的同名导出常量不会互相遮蔽，各自必须独立断言", async () => {
    const assertionOnlyA: string = [
      `import { SAME_NAME_TABLE } from "${SHADOW_A_FIXTURE.replace(/\.ts$/, "")}";`,
      "// @ts-expect-error 只读",
      "SAME_NAME_TABLE.inner.label = \"x\";",
      "",
    ].join("\n");
    const problems: readonly string[] = await problemsFor([SHADOW_A_FIXTURE, SHADOW_B_FIXTURE], assertionOnlyA);
    expect(problems.some((problem: string): boolean => problem.includes("shadowA.ts"))).toBeFalse();
    expect(problems.some((problem: string): boolean => problem.includes("shadowB.ts"))).toBeTrue();

    const assertionBothViaNamespace: string = [
      `import * as A from "${SHADOW_A_FIXTURE.replace(/\.ts$/, "")}";`,
      `import { SAME_NAME_TABLE as B_TABLE } from "${SHADOW_B_FIXTURE.replace(/\.ts$/, "")}";`,
      "// @ts-expect-error 只读",
      "A.SAME_NAME_TABLE.inner.label = \"x\";",
      "// @ts-expect-error 只读",
      "B_TABLE.inner.label = \"y\";",
      "",
    ].join("\n");
    expect(await problemsFor([SHADOW_A_FIXTURE, SHADOW_B_FIXTURE], assertionBothViaNamespace)).toEqual([]);
  });

  test("通过 as、satisfies 或尖括号类型断言伪装只读不能绕过不可变检查，括号与非空断言仍正常解析", async () => {
    const mutableImport: string = `import { MUTABLE_TABLE } from "${MUTABLE_FIXTURE.replace(/\.ts$/, "")}";\n`;
    const castAssertions: readonly string[] = [
      `${mutableImport}// @ts-expect-error 试图通过 as Readonly 绕过\n(MUTABLE_TABLE as Readonly<{ readonly inner: Readonly<{ readonly label: string }> }>).inner = { label: "x" };\n`,
      `${mutableImport}// @ts-expect-error 试图通过 as Readonly 改写嵌套属性\n(MUTABLE_TABLE as Readonly<{ readonly inner: Readonly<{ readonly label: string }> }>).inner.label = "x";\n`,
      `${mutableImport}// @ts-expect-error 试图通过 satisfies Readonly 绕过\n(MUTABLE_TABLE satisfies Readonly<{ readonly inner: Readonly<{ readonly label: string }> }>).inner = { label: "x" };\n`,
      `${mutableImport}// @ts-expect-error 试图通过尖括号类型断言绕过\n(<Readonly<{ readonly inner: Readonly<{ readonly label: string }> }>>MUTABLE_TABLE).inner = { label: "x" };\n`,
    ];
    for (const assertionSource of castAssertions) {
      const problems: readonly string[] = await problemsFor([MUTABLE_FIXTURE], assertionSource);
      expect(
        problems.some((problem: string): boolean => problem.includes("MUTABLE_TABLE holds object elements"))
      ).toBeTrue();
    }

    const wrappedDirectAccess: string = [
      `import { SAME_NAME_TABLE } from "${SHADOW_A_FIXTURE.replace(/\.ts$/, "")}";`,
      "// @ts-expect-error 只读",
      "((SAME_NAME_TABLE)!).inner.label = \"x\";",
      "",
    ].join("\n");
    expect(await problemsFor([SHADOW_A_FIXTURE], wrappedDirectAccess)).toEqual([]);
  });

  test("只读正则元素与只含函数值的表不要求对象断言，可变正则常量与容器元素直接报错", async () => {
    expect((await problemsFor([TRANSCRIPT_PROMPTS], "")).some((problem: string): boolean => problem.includes("SELF_ACTION_TAG_PATTERNS"))).toBeFalse();
    expect(await problemsFor([FUNCTIONS_FIXTURE], "")).toEqual([]);
    const regexpProblems: readonly string[] = await problemsFor([REGEXP_FIXTURE], "");
    expect(regexpProblems.some((problem: string): boolean => problem.includes("MUTABLE_PATTERN exposes a mutable RegExp"))).toBeTrue();
    expect(regexpProblems.some((problem: string): boolean => problem.includes("MUTABLE_PATTERN_LIST exposes a mutable RegExp"))).toBeTrue();
    expect(regexpProblems.some((problem: string): boolean => problem.includes("MUTABLE_PATTERN_TABLE exposes a mutable RegExp"))).toBeTrue();
    expect(regexpProblems.some((problem: string): boolean => problem.includes("READONLY_PATTERN"))).toBeFalse();
  });
});
