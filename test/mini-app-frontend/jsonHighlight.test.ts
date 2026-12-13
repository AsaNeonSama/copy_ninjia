/**
 * Mini App JSON 词法高亮分词、精确行列语法定位与格式化单元测试。
 */

import { describe, expect, test } from "bun:test";
import {
  formatJsonPretty,
  tokenizeJsonForHighlight,
  validateJsonSyntax,
} from "../../packages/mini-app-frontend/libs/jsonHighlight";
import {
  scanJsonNumberEnd,
  scanJsonStringEnd,
} from "../../packages/mini-app-frontend/libs/jsonLexer";
import type { JsonSpanScanResult } from "../../packages/mini-app-frontend/libs/jsonLexer";
import type {
  JsonHighlightToken,
  JsonSyntaxValidationResult,
} from "../../packages/mini-app-frontend/types/miniApp";

describe("JSON 词法高亮分词、精确行列语法定位与美化", () => {
  test("tokenizeJsonForHighlight 覆盖全部语法类别且与原文本逐字符恒等", () => {
    const sample: string =
      '{\n  "name": "doro\\n\\u0041",\n  "port": -8080.5e+2,\n  "enabled": true,\n  "extra": [false, null]\n}\n';
    const tokens: readonly Readonly<JsonHighlightToken>[] =
      tokenizeJsonForHighlight(sample);
    expect(
      tokens.map((tok: Readonly<JsonHighlightToken>): string => tok.text).join("")
    ).toBe(sample);

    const byKind = (kind: JsonHighlightToken["kind"]): string[] =>
      tokens
        .filter((tok: Readonly<JsonHighlightToken>): boolean => tok.kind === kind)
        .map((tok: Readonly<JsonHighlightToken>): string => tok.text);

    expect(byKind("key")).toEqual(['"name"', '"port"', '"enabled"', '"extra"']);
    expect(byKind("string")).toEqual(['"doro\\n\\u0041"']);
    expect(byKind("number")).toEqual(["-8080.5e+2"]);
    expect(byKind("boolean")).toEqual(["true", "false"]);
    expect(byKind("null")).toEqual(["null"]);
    expect(byKind("brace")).toEqual(["{", "[", "]", "}"]);
    expect(byKind("punct")).toEqual([":", ",", ":", ",", ":", ",", ":", ","]);
    expect(byKind("invalid")).toEqual([]);

    // 非法转义、未闭合字符串、前导零数值与裸标识符归入 invalid 且不丢失换行结构。
    const broken: string = '{"bad": "\\q", "num": 012, "unclosed: 1\n  bareword}';
    const brokenTokens: readonly Readonly<JsonHighlightToken>[] =
      tokenizeJsonForHighlight(broken);
    expect(
      brokenTokens
        .map((tok: Readonly<JsonHighlightToken>): string => tok.text)
        .join("")
    ).toBe(broken);
    expect(
      brokenTokens
        .filter((tok: Readonly<JsonHighlightToken>): boolean => tok.kind === "invalid")
        .map((tok: Readonly<JsonHighlightToken>): string => tok.text)
    ).toEqual(['"\\q"', "012", '"unclosed: 1', "bareword"]);
  });

  test("validateJsonSyntax 精确计算跨引擎一致的 1 起始错误行列号，formatJsonPretty 按 2 空格格式化", () => {
    const emptyRes: Readonly<JsonSyntaxValidationResult> =
      validateJsonSyntax("   \n  ");
    expect(emptyRes.ok).toBeFalse();
    if (!emptyRes.ok) {
      expect(emptyRes.empty).toBeTrue();
      expect(emptyRes.line).toBe(1);
    }

    expect(validateJsonSyntax('{"ok": [1, true, null]}').ok).toBeTrue();

    // 第 3 行末尾多余逗号后在第 4 行闭合花括号处报错（第 4 行第 1 列）。
    const trailingComma: string = '{\n  "a": 1,\n  "b": 2,\n}';
    const commaRes: Readonly<JsonSyntaxValidationResult> =
      validateJsonSyntax(trailingComma);
    expect(commaRes.ok).toBeFalse();
    if (!commaRes.ok) {
      expect(commaRes.empty).toBeFalse();
      expect(commaRes.line).toBe(4);
      expect(commaRes.column).toBe(1);
    }

    // 第 2 行键名后缺失冒号。
    const missingColon: string = '{\n  "host" "127.0.0.1"\n}';
    const colonRes: Readonly<JsonSyntaxValidationResult> =
      validateJsonSyntax(missingColon);
    expect(colonRes.ok).toBeFalse();
    if (!colonRes.ok) {
      expect(colonRes.line).toBe(2);
      expect(colonRes.column).toBe(10);
    }

    // UTF-8 BOM 独立归入 invalid 且深度嵌套未闭合数组无调用栈溢出。
    const withBom: string = '\ufeff{"ok": true}';
    const bomTokens: readonly Readonly<JsonHighlightToken>[] =
      tokenizeJsonForHighlight(withBom);
    expect(bomTokens.map((t: Readonly<JsonHighlightToken>): string => t.text).join("")).toBe(
      withBom
    );
    expect(bomTokens[0]).toEqual({ kind: "invalid", text: "\ufeff" });
    const bomValidation: Readonly<JsonSyntaxValidationResult> =
      validateJsonSyntax(withBom);
    expect(bomValidation.ok).toBeFalse();
    if (!bomValidation.ok) {
      expect(bomValidation.line).toBe(1);
      expect(bomValidation.column).toBe(1);
    }

    const deepUnclosed: string = "[".repeat(25_000);
    const deepRes: Readonly<JsonSyntaxValidationResult> =
      validateJsonSyntax(deepUnclosed);
    expect(deepRes.ok).toBeFalse();
    if (!deepRes.ok) {
      expect(deepRes.line).toBe(1);
      expect(deepRes.column).toBe(25_001);
    }

    expect(formatJsonPretty('{"a":1,"b":[true,null]}')).toBe(
      '{\n  "a": 1,\n  "b": [\n    true,\n    null\n  ]\n}\n'
    );
  });

  test("scanJsonNumberEnd 零切片 RFC 8259 状态机与正则基线完全恒等，且静态标点/关键字/BOM 复用常量 Token", () => {
    const rfc8259Pattern: RegExp = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/u;
    const validSamples: readonly string[] = [
      "0",
      "-0",
      "1",
      "9",
      "42",
      "-9876543210",
      "0.0",
      "-0.0",
      "0.123456789",
      "123.456",
      "0e0",
      "0E0",
      "1e+0",
      "1e-0",
      "1E+123",
      "-12.34e-56",
      "0.0E+01",
    ];
    const invalidSamples: readonly string[] = [
      "",
      "-",
      "+",
      "+1",
      ".5",
      "-.5",
      "00",
      "01",
      "-01",
      "01.5",
      "1.",
      "1.e5",
      "1e",
      "1E",
      "1e+",
      "1e-",
      "1e-a",
      "1.2.3",
      "1e2e3",
      "1e2.3",
      "123abc",
      "-abc",
      "0x10",
      "1_000",
      "1😀",
    ];
    const boundaries: readonly string[] = ["", " ", ",", "]", "}", ":", '"', "\n", "\ufeff"];

    for (const sample of [...validSamples, ...invalidSamples]) {
      const expectedValid: boolean = rfc8259Pattern.test(sample);
      for (const suffix of boundaries) {
        const input: string = suffix.length === 0 ? `  ${sample}` : `  ${sample}${suffix}tail`;
        const scanned: Readonly<JsonSpanScanResult> = scanJsonNumberEnd(input, 2);
        expect(scanned.endIndex).toBe(2 + sample.length);
        expect(scanned.valid).toBe(expectedValid);
      }
    }

    // 校验所有静态标点、括号、关键字与 BOM Token 在重复出现时返回稳定字面量常量且非法前缀词不误判。
    const text: string =
      '{"a":[true,false,null,true,false,null],"b":[tru,true1,fals,falsex,nul,nullify,123\ufefftrue\ufeff-]}';
    const tokens: readonly Readonly<JsonHighlightToken>[] = tokenizeJsonForHighlight(text);
    expect(tokens.map((tok: Readonly<JsonHighlightToken>): string => tok.text).join("")).toBe(text);

    const trueTokens: readonly Readonly<JsonHighlightToken>[] = tokens.filter(
      (tok: Readonly<JsonHighlightToken>): boolean => tok.kind === "boolean" && tok.text === "true"
    );
    const falseTokens: readonly Readonly<JsonHighlightToken>[] = tokens.filter(
      (tok: Readonly<JsonHighlightToken>): boolean => tok.kind === "boolean" && tok.text === "false"
    );
    const nullTokens: readonly Readonly<JsonHighlightToken>[] = tokens.filter(
      (tok: Readonly<JsonHighlightToken>): boolean => tok.kind === "null"
    );
    const commaTokens: readonly Readonly<JsonHighlightToken>[] = tokens.filter(
      (tok: Readonly<JsonHighlightToken>): boolean => tok.kind === "punct" && tok.text === ","
    );
    const bomTokens: readonly Readonly<JsonHighlightToken>[] = tokens.filter(
      (tok: Readonly<JsonHighlightToken>): boolean => tok.kind === "invalid" && tok.text === "\ufeff"
    );
    expect(trueTokens).toHaveLength(3);
    expect(trueTokens[0]).toBe(trueTokens[1]);
    expect(trueTokens[1]).toBe(trueTokens[2]);
    expect(falseTokens).toHaveLength(2);
    expect(falseTokens[0]).toBe(falseTokens[1]);
    expect(nullTokens).toHaveLength(2);
    expect(nullTokens[0]).toBe(nullTokens[1]);
    expect(commaTokens.length).toBeGreaterThan(2);
    expect(commaTokens[0]).toBe(commaTokens[1]);
    expect(bomTokens).toHaveLength(2);
    expect(bomTokens[0]).toBe(bomTokens[1]);

    expect(
      tokens
        .filter((tok: Readonly<JsonHighlightToken>): boolean => tok.kind === "invalid")
        .map((tok: Readonly<JsonHighlightToken>): string => tok.text)
    ).toEqual(["tru", "true1", "fals", "falsex", "nul", "nullify", "\ufeff", "\ufeff", "-"]);
    expect(
      tokens
        .filter((tok: Readonly<JsonHighlightToken>): boolean => tok.kind === "number")
        .map((tok: Readonly<JsonHighlightToken>): string => tok.text)
    ).toEqual(["123"]);
  });

  test("scanJsonStringEnd 覆盖大小写十六进制 \\u 转义、非法 \\u、裸控制字符、末尾反斜杠与换行截断分支", () => {
    // 1. 合法十六进制大小写混合 \u 转义与全部 RFC 8259 单字符转义均判 valid。
    const hexEscaped: string = '"\\u00Ab\\uFe9c\\b\\f\\n\\r\\t\\/\\\\\\""';
    expect(scanJsonStringEnd(hexEscaped, 0)).toEqual({
      endIndex: hexEscaped.length,
      valid: true,
    });
    const hexTokens: readonly Readonly<JsonHighlightToken>[] =
      tokenizeJsonForHighlight(hexEscaped);
    expect(hexTokens).toEqual([{ kind: "string", text: hexEscaped }]);

    // 2. 非法 \u（非十六进制字符或长度不足）标记 invalid 并继续扫描至闭合引号。
    for (const badUnicode of ['"\\u123g"', '"\\u12"', '"\\u"']) {
      expect(scanJsonStringEnd(badUnicode, 0)).toEqual({
        endIndex: badUnicode.length,
        valid: false,
      });
    }

    // 3. 字符串内裸控制字符（< 0x20，如 \t / \x00 / \x1f）标记 invalid 且仍扫至闭合引号。
    const rawControl: string = '"hello\tworld\x1f"';
    expect(scanJsonStringEnd(rawControl, 0)).toEqual({
      endIndex: rawControl.length,
      valid: false,
    });

    // 4. 末尾孤立反斜杠与未闭合字符串到达 EOF 均返回 { endIndex: length, valid: false }。
    const trailingBackslash: string = '"abc\\';
    expect(scanJsonStringEnd(trailingBackslash, 0)).toEqual({
      endIndex: trailingBackslash.length,
      valid: false,
    });
    const eofUnclosed: string = '"unterminated_at_eof';
    expect(scanJsonStringEnd(eofUnclosed, 0)).toEqual({
      endIndex: eofUnclosed.length,
      valid: false,
    });

    // 5. 反斜杠紧跟 LF/CR 时在换行符前截断（保留反斜杠在当前行，换行符留作独立空白 Token）。
    for (const eol of ["\n", "\r"] as const) {
      const escapedNewline: string = `"line1\\${eol}line2"`;
      expect(scanJsonStringEnd(escapedNewline, 0)).toEqual({
        endIndex: 7,
        valid: false,
      });
      const tokens: readonly Readonly<JsonHighlightToken>[] =
        tokenizeJsonForHighlight(escapedNewline);
      expect(tokens.map((t: Readonly<JsonHighlightToken>): string => t.text).join("")).toBe(
        escapedNewline
      );
      expect(tokens[0]).toEqual({ kind: "invalid", text: '"line1\\' });
      expect(tokens[1]).toEqual({ kind: "whitespace", text: eol });
    }
  });

  test("validateJsonSyntax 精确覆盖 locateJsonSyntaxErrorOffset 全部容器、字面量与嵌套错误定位分支", () => {
    const cases: readonly (readonly [string, string, number, number])[] = [
      ["对象开括号后 EOF", "{  ", 1, 4],
      ["对象逗号后 EOF", '{\n  "a": 1,\n', 3, 1],
      ["空对象后多余内容", "{} extra", 1, 4],
      ["非法对象键名字符串", '{\n  "bad\\q": 1\n}', 2, 3],
      ["非法字符串值", '{\n  "a": "bad\\u12"\n}', 2, 8],
      ["非法数值", '{\n  "a": 012\n}', 2, 8],
      ["对象属性间缺逗号（含合法字符串值）", '{\n  "a": "ok"\n  "b": 2\n}', 3, 3],
      ["对象内值后 EOF 未闭合", '{\n  "a": 1', 2, 9],
      ["嵌套对象闭合后外层对象缺逗号", '{\n  "nested": {"x": 1}\n  "y": 2\n}', 3, 3],
      ["空数组后多余内容", "[] trailing", 1, 4],
      ["数组内 true/false/null 后尾逗号", "[\n  true,\n  false,\n  null,\n]", 5, 1],
      ["数组内缺逗号", "[\n  1\n  2\n]", 3, 3],
      ["嵌套数组闭合后外层数组缺逗号", "[\n  [1, 2]\n  3\n]", 3, 3],
      ["数组内值后 EOF 未闭合", "[\n  true", 2, 7],
      ["顶层合法值后多余令牌", "true false", 1, 6],
    ];

    for (const [label, source, expectedLine, expectedColumn] of cases) {
      const result: Readonly<JsonSyntaxValidationResult> = validateJsonSyntax(source);
      expect(`${label}: ${result.ok}`).toBe(`${label}: false`);
      if (!result.ok) {
        expect(`${label}: empty=${result.empty}`).toBe(`${label}: empty=false`);
        expect(`${label}: ${result.line}:${result.column}`).toBe(
          `${label}: ${expectedLine}:${expectedColumn}`
        );
      }
    }
  });
});
