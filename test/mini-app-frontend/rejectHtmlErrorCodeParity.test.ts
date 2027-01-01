/**
 * `packages/mini-app-api-server/resource/reject.html` 错误码集合与前端 `AccessDeniedPage`、
 * 前端鉴权错误码常量及服务端门禁/鉴权中间件错误码集合的自动一致性测试：
 * - 静态解析 `reject.html` 内联脚本的 `NOTICE_CODE_ALIASES` 与三语 `LOCALES.*.notices` 键集，防止语种漂移或隐性漏码；
 * - 核验覆盖集合精确等于前端一/二层门禁预期子集，并显式锁定不纳入 `reject.html` 的四项排除码（任一侧新增/删除即报错）；
 * - 扫描服务端门禁与鉴权中间件源码实际发出的错误码，确保无未登记或未被 `reject.html` / 前端覆盖的漂移码；
 * - 逐码对照真实渲染的 `AccessDeniedPage` 与 `reject.html` 在三语下的策略标题与策略原因文案。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { MINI_APP_REJECT_HTML_PATH } from "../../packages/consts/paths";
import {
  MINI_APP_ACCESS_DENIED_ERROR_CODES,
  MINI_APP_LANGUAGES,
  MINI_APP_SESSION_REAUTH_ERROR_CODES,
} from "../../packages/mini-app-frontend/consts/miniApp";
import {
  MINI_APP_INVALID_ENCRYPTED_PAYLOAD_CODE,
  MINI_APP_INVALID_HANDSHAKE_CODE,
  MINI_APP_WEBCRYPTO_UNSUPPORTED_CODE,
} from "../../packages/mini-app-frontend/consts/miniAppCrypto";
import { getMiniAppTranslations } from "../../packages/mini-app-frontend/i18n";
import { AccessDeniedPage } from "../../packages/mini-app-frontend/pages/AccessDeniedPage";
import { resetMiniAppStoreForTest, useMiniAppStore } from "../../packages/mini-app-frontend/store/app";
import type { MiniAppLanguage } from "../../packages/mini-app-frontend/types/miniApp";
import type { MiniAppTranslations } from "../../packages/mini-app-frontend/types/miniAppI18n";

/** 刻意排除在 `reject.html` 之外的四项错误码：无脚本 WebCrypto 握手错误与兜底通用拒绝码。 */
const REJECT_HTML_OMITTED_CODES: readonly string[] = [
  MINI_APP_WEBCRYPTO_UNSUPPORTED_CODE,
  MINI_APP_INVALID_HANDSHAKE_CODE,
  MINI_APP_INVALID_ENCRYPTED_PAYLOAD_CODE,
  "ACCESS_DENIED",
];

/** 从 `reject.html` 内联脚本 AST 提取的错误码映射结构。 */
interface RejectHtmlNoticeSchema {
  readonly aliases: Readonly<Record<string, string>>;
  readonly noticeKeysByLang: Readonly<Record<string, readonly string[]>>;
}

/** 读取对象字面量属性名字符串。 */
function readPropertyKeyName(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return null;
}

/** 从 `reject.html` 内联脚本文本中提取 `NOTICE_CODE_ALIASES` 与各语种 `LOCALES[lang].notices` 的精确键集合。 */
function parseRejectHtmlNoticeSchema(scriptBody: string): RejectHtmlNoticeSchema {
  const source: ts.SourceFile = ts.createSourceFile(
    "reject-inline.js",
    scriptBody,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS
  );
  const aliases: Record<string, string> = {};
  const noticeKeysByLang: Record<string, string[]> = {};

  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      if (node.name.text === "NOTICE_CODE_ALIASES" && ts.isObjectLiteralExpression(node.initializer)) {
        for (const prop of node.initializer.properties) {
          if (!ts.isPropertyAssignment(prop)) continue;
          const key: string | null = readPropertyKeyName(prop.name);
          if (key !== null && ts.isStringLiteral(prop.initializer)) {
            aliases[key] = prop.initializer.text;
          }
        }
      } else if (node.name.text === "LOCALES" && ts.isObjectLiteralExpression(node.initializer)) {
        for (const langProp of node.initializer.properties) {
          if (!ts.isPropertyAssignment(langProp) || !ts.isObjectLiteralExpression(langProp.initializer)) {
            continue;
          }
          const lang: string | null = readPropertyKeyName(langProp.name);
          if (lang === null) continue;
          for (const field of langProp.initializer.properties) {
            if (
              ts.isPropertyAssignment(field) &&
              readPropertyKeyName(field.name) === "notices" &&
              ts.isObjectLiteralExpression(field.initializer)
            ) {
              const keys: string[] = [];
              for (const noticeProp of field.initializer.properties) {
                if (!ts.isPropertyAssignment(noticeProp) && !ts.isMethodDeclaration(noticeProp)) {
                  continue;
                }
                const noticeKey: string | null = readPropertyKeyName(noticeProp.name);
                if (noticeKey !== null) {
                  keys.push(noticeKey);
                }
              }
              noticeKeysByLang[lang] = keys;
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { aliases, noticeKeysByLang };
}

/** 从服务端门禁与鉴权中间件源码提取实际发出的错误码集合。 */
async function collectBackendGateAndAuthCodes(): Promise<ReadonlySet<string>> {
  const codes: Set<string> = new Set<string>();
  const gateFiles: readonly string[] = [
    "../../packages/mini-app-api-server/auth/pageGate.ts",
    "../../packages/mini-app-api-server/auth/lockout.ts",
    "../../packages/mini-app-api-server/middleware/headerGuard.ts",
    "../../packages/mini-app-api-server/middleware/initData.ts",
    "../../packages/mini-app-api-server/middleware/sessionToken.ts",
  ];
  for (const relPath of gateFiles) {
    const text: string = await Bun.file(new URL(relPath, import.meta.url)).text();
    for (const match of text.matchAll(/\b(?:code|error):\s*"([A-Z][A-Z0-9_]+)"/gu)) {
      const code: string | undefined = match[1];
      if (code !== undefined) codes.add(code);
    }
  }
  const authTypesText: string = await Bun.file(
    new URL("../../packages/types/miniApp/auth.ts", import.meta.url)
  ).text();
  const reasonBlock: RegExpExecArray | null =
    /type\s+MiniAppAuthFailureReason\s*=([\s\S]*?);/u.exec(authTypesText);
  expect(reasonBlock).not.toBeNull();
  for (const match of (reasonBlock?.[1] ?? "").matchAll(/"([a-z0-9_]+)"/gu)) {
    const reason: string | undefined = match[1];
    if (reason !== undefined) codes.add(reason.toUpperCase());
  }
  return codes;
}

/** 对 HTML 实体反转义以核对 `renderToStaticMarkup` 输出文本。 */
function decodeHtmlEntities(html: string): string {
  return html
    .replaceAll("&quot;", '"')
    .replaceAll("&#x27;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

afterEach((): void => {
  resetMiniAppStoreForTest();
});

describe("reject.html 与 AccessDeniedPage 及前后端门禁错误码一致性", () => {
  test("reject.html 声明的错误码子集在三语间完全一致，与前后端门禁集合精准对齐且显式排除非独立拒绝页错误码", async () => {
    const rejectHtml: string = await Bun.file(MINI_APP_REJECT_HTML_PATH).text();
    const scriptBody: string = rejectHtml.match(/<script>([\s\S]*?)<\/script>/u)?.[1] ?? "";
    expect(scriptBody.length).toBeGreaterThan(0);

    const schema: RejectHtmlNoticeSchema = parseRejectHtmlNoticeSchema(scriptBody);
    const declaredLangs: readonly string[] = Object.keys(schema.noticeKeysByLang).sort();
    expect(declaredLangs).toEqual([...MINI_APP_LANGUAGES].sort());

    const zhKeys: readonly string[] = [...(schema.noticeKeysByLang.zh ?? [])].sort();
    const jaKeys: readonly string[] = [...(schema.noticeKeysByLang.ja ?? [])].sort();
    const enKeys: readonly string[] = [...(schema.noticeKeysByLang.en ?? [])].sort();
    expect(zhKeys.length).toBeGreaterThan(0);
    expect(jaKeys).toEqual(zhKeys);
    expect(enKeys).toEqual(zhKeys);

    // 所有别名目标必须存在于三语 notices 中。
    const aliasTargets: Set<string> = new Set<string>(Object.values(schema.aliases));
    for (const target of aliasTargets) {
      expect(zhKeys).toContain(target);
    }

    // 展开别名后得到 reject.html 实际处理的完整错误码集合。
    const rejectCoveredCodes: Set<string> = new Set<string>(Object.keys(schema.aliases));
    for (const key of zhKeys) {
      if (!aliasTargets.has(key)) {
        rejectCoveredCodes.add(key);
      }
    }

    const omittedSet: ReadonlySet<string> = new Set<string>(REJECT_HTML_OMITTED_CODES);
    const expectedFromFrontendConsts: Set<string> = new Set<string>();
    for (const code of MINI_APP_ACCESS_DENIED_ERROR_CODES) {
      if (!omittedSet.has(code)) expectedFromFrontendConsts.add(code);
    }
    for (const code of MINI_APP_SESSION_REAUTH_ERROR_CODES) {
      if (!omittedSet.has(code)) expectedFromFrontendConsts.add(code);
    }

    expect([...rejectCoveredCodes].sort()).toEqual([...expectedFromFrontendConsts].sort());
    for (const omittedCode of REJECT_HTML_OMITTED_CODES) {
      expect(rejectCoveredCodes.has(omittedCode)).toBeFalse();
    }

    // 服务端门禁与鉴权中间件发出的每一项错误码都必须同时被 reject.html 与前端错误码集合覆盖。
    const backendGateCodes: ReadonlySet<string> = await collectBackendGateAndAuthCodes();
    expect([...backendGateCodes].sort()).toEqual([...rejectCoveredCodes].sort());

    const frontendAllAuthCodes: Set<string> = new Set<string>([
      ...MINI_APP_ACCESS_DENIED_ERROR_CODES,
      ...MINI_APP_SESSION_REAUTH_ERROR_CODES,
    ]);
    for (const backendCode of backendGateCodes) {
      expect(frontendAllAuthCodes.has(backendCode)).toBeTrue();
    }
  });

  test("AccessDeniedPage 与 reject.html 在三语下对全部覆盖错误码、锁定剩余分钟与 ACCESS_DENIED 兜底文案逐字一致", async () => {
    const rejectHtml: string = await Bun.file(MINI_APP_REJECT_HTML_PATH).text();
    const scriptBody: string = rejectHtml.match(/<script>([\s\S]*?)<\/script>/u)?.[1] ?? "";
    const runner: (env: Record<string, unknown>) => Promise<void> | undefined = new Function(
      "env",
      `const { window, document, navigator, location, fetch } = env;\nreturn ${scriptBody.trim()}`
    ) as (env: Record<string, unknown>) => Promise<void> | undefined;

    const schema: RejectHtmlNoticeSchema = parseRejectHtmlNoticeSchema(scriptBody);
    const aliasTargets: Set<string> = new Set<string>(Object.values(schema.aliases));
    const coveredCodes: readonly string[] = [
      ...Object.keys(schema.aliases),
      ...(schema.noticeKeysByLang.zh ?? []).filter(
        (key: string): boolean => !aliasTargets.has(key)
      ),
    ];

    const cases: readonly (readonly [string, number, number | undefined])[] = [
      ...coveredCodes.map(
        (code: string): readonly [string, number, number | undefined] => [
          code,
          code === "FORBIDDEN_USER" ||
          code === "CROSS_SITE_FORBIDDEN" ||
          code === "DIRECT_NAVIGATION_FORBIDDEN" ||
          code === "PASSWORD_LOCKED"
            ? 403
            : 401,
          undefined,
        ]
      ),
      ["PASSWORD_LOCKED", 403, 27],
      ["ACCESS_DENIED", 403, undefined],
    ];

    const localeRows: readonly (readonly [MiniAppLanguage, string])[] = [
      ["zh", "zh-CN"],
      ["ja", "ja-JP"],
      ["en", "en-US"],
    ];

    const originalNavigatorDescriptor: PropertyDescriptor | undefined =
      Reflect.getOwnPropertyDescriptor(globalThis, "navigator");

    try {
      for (const [lang, browserTag] of localeRows) {
        const dict: Readonly<MiniAppTranslations> = getMiniAppTranslations(lang);
        Object.defineProperty(globalThis, "navigator", {
          configurable: true,
          value: { languages: [browserTag], language: browserTag },
        });

        for (const [code, status, remainingMinutes] of cases) {
          useMiniAppStore.setState({
            deniedDiag: {
              status,
              code,
              error: dict.gate.deniedDescription,
              requestId: "req-reject-parity",
              timestamp: "2026-12-30 03:30:00 UTC",
              clientIp: "198.51.100.12",
              host: "mini.example.test",
              path: "/",
              ...(remainingMinutes !== undefined ? { remainingMinutes } : {}),
            },
          });
          const pageHtml: string = renderToStaticMarkup(createElement(AccessDeniedPage));
          const reasonBlockMatch: RegExpExecArray | null =
            /<div class="cf-reason-content"><strong>([\s\S]*?)<\/strong>\s*([\s\S]*?)<\/div>/u.exec(
              pageHtml
            );
          expect(reasonBlockMatch).not.toBeNull();
          const pageLabel: string = decodeHtmlEntities(reasonBlockMatch?.[1] ?? "");
          const pageReason: string = decodeHtmlEntities(reasonBlockMatch?.[2] ?? "");

          const nodes = new Map<
            string,
            { textContent: string; hidden: boolean; removeAttribute: (a: string) => void }
          >();
          const getNode = (id: string) => {
            let existing = nodes.get(id);
            if (existing === undefined) {
              existing = {
                textContent: "",
                hidden: id === "cf-error-page",
                removeAttribute: (attr: string): void => {
                  if (attr === "hidden") existing!.hidden = false;
                },
              };
              nodes.set(id, existing);
            }
            return existing;
          };
          const mockLoc: Record<string, unknown> = {
            search: "",
            hash: "",
            host: "mini.example.test",
            pathname: "/",
            reload: (): void => {},
          };
          const storageMock: Record<string, unknown> = {
            getItem: (): null => null,
            setItem: (): void => {},
            removeItem: (): void => {},
          };
          await runner({
            window: {
              Telegram: { WebApp: { initData: "" } },
              localStorage: storageMock,
              sessionStorage: storageMock,
              location: mockLoc,
            },
            document: {
              readyState: "complete",
              title: "",
              documentElement: { lang: "" },
              body: {
                dataset: {
                  status: String(status),
                  code,
                  error: dict.gate.deniedDescription,
                  requestId: "req-reject-parity",
                  timestamp: "2026-12-30 03:30:00 UTC",
                  clientIp: "198.51.100.12",
                  host: "mini.example.test",
                  path: "/",
                  ...(remainingMinutes !== undefined
                    ? { remainingMinutes: String(remainingMinutes) }
                    : {}),
                },
              },
              getElementById: getNode,
            },
            navigator: { languages: [browserTag], language: browserTag },
            location: mockLoc,
            fetch: async (): Promise<Response> => new Response(null, { status: 500 }),
          });

          expect(getNode("cf-policy-label").textContent).toBe(pageLabel);
          expect(getNode("cf-policy-reason").textContent).toBe(pageReason);
          expect(getNode("cf-code-pill-text").textContent).toBe(`HTTP ${status} · ${code}`);
        }
      }
    } finally {
      if (originalNavigatorDescriptor !== undefined) {
        Object.defineProperty(globalThis, "navigator", originalNavigatorDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, "navigator");
      }
    }
  });
});
