import { describe, expect, test } from "bun:test";
import {
  adDetectAgentConfigCache,
  agentDeploymentConfigCache,
  botConfigCache,
} from "../../packages/cache/perThread/config";
import { loggerSecretsMemo } from "../../packages/cache/perThread/logger";
import { parseAgentDeploymentConfig } from "../../packages/config/agent";
import { parseAdDetectAgentConfig } from "../../packages/config/agentCapability";
import { createLogRedactionReplacer, safeStringify } from "../../packages/infra/logger/redaction";
import { serializeLogArgs, serializeLogArgsWithBytes } from "../../packages/infra/logger/serialization";
import type { SerializedLogArgsResult } from "../../packages/infra/logger/serialization";
import { redactSecretsInText } from "../../packages/libs/redaction";
import {
  LOGGER_CIRCULAR_ERROR_VALUE,
  LOGGER_MAX_ERROR_NODES,
  LOGGER_MAX_REDACTED_SECRETS,
  LOGGER_MAX_SERIALIZED_BYTES,
  LOGGER_MAX_SERIALIZED_ITEMS,
  LOGGER_NESTED_ERROR_DEPTH_EXCEEDED_VALUE,
  LOGGER_NESTED_ERROR_MAX_DEPTH,
  LOGGER_SERIALIZATION_LIMIT_VALUE,
  LOGGER_UNSERIALIZABLE_VALUE,
} from "../../packages/consts/logger";
import { REDACTED_SECRET } from "../../packages/consts/redaction";
import type { AdDetectAgentConfig, AgentDeploymentConfig, BotConfig } from "../../packages/types/config";
import type { LoggerSecretsSnapshot } from "../../packages/types/logger";

test("多个参数与重复引用的 AggregateError 共用展开预算", () => {
  let error: Error = new Error("leaf");
  error.stack = "leaf";
  for (let depth: number = 0; depth < 5; depth++) {
    error = new AggregateError(Array<Error>(6).fill(error), "nested");
    error.stack = "nested";
  }
  const text: string = JSON.stringify(serializeLogArgs([error, error]));
  expect([...text.matchAll(/"name":/g)].length).toBeLessThanOrEqual(LOGGER_MAX_ERROR_NODES);
  expect(text).toContain(LOGGER_SERIALIZATION_LIMIT_VALUE);
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(LOGGER_MAX_SERIALIZED_BYTES);
});

test("宽数组与大量参数只读取预算内的条目", () => {
  const elements: unknown[] = new Array<unknown>(LOGGER_MAX_SERIALIZED_ITEMS * 100);
  Object.defineProperty(elements, LOGGER_MAX_SERIALIZED_ITEMS + 1, {
    get: (): never => { throw new Error("must not read past budget"); },
  });
  const error: AggregateError = new AggregateError([], "wide");
  Object.defineProperty(error, "errors", { value: elements });
  const [serialized] = serializeLogArgs([error]) as { errors: unknown[] }[];
  expect(serialized!.errors.length).toBeLessThanOrEqual(LOGGER_MAX_SERIALIZED_ITEMS + 1);
  expect(serialized!.errors.at(-1)).toBe(LOGGER_SERIALIZATION_LIMIT_VALUE);
  const args: unknown[] = serializeLogArgs(Array<string>(1_000).fill("argument"));
  expect(args).toHaveLength(LOGGER_MAX_SERIALIZED_ITEMS + 1);
  expect(args.at(-1)).toBe(LOGGER_SERIALIZATION_LIMIT_VALUE);
});

test("输出预算覆盖多字节文本、JSON 转义与多个参数，截断使用静态标记", () => {
  const values: readonly unknown[][] = [
    ["保留", "\u0000".repeat(LOGGER_MAX_SERIALIZED_BYTES)],
    [new Error("界".repeat(LOGGER_MAX_SERIALIZED_BYTES))],
    Array<string>(256).fill("界".repeat(1_000)),
  ];
  for (const args of values) {
    const result: unknown[] = serializeLogArgs(args);
    expect(result).toContain(LOGGER_SERIALIZATION_LIMIT_VALUE);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(LOGGER_MAX_SERIALIZED_BYTES);
  }
});

/** 临时覆盖本线程日志脱敏配置快照，并在回调结束后原样还原。 */
function withThreadSecretCaches(
  overrides: {
    readonly bot?: BotConfig | null;
    readonly adDetect?: AdDetectAgentConfig | null;
    readonly agent?: AgentDeploymentConfig | null;
  },
  run: () => void
): void {
  const prevBot: BotConfig | null = botConfigCache.current;
  const prevAdDetect: AdDetectAgentConfig | null = adDetectAgentConfigCache.current;
  const prevAgent: AgentDeploymentConfig | null = agentDeploymentConfigCache.current;
  const prevMemo: LoggerSecretsSnapshot | null = loggerSecretsMemo.current;
  try {
    loggerSecretsMemo.current = null;
    botConfigCache.current = overrides.bot === undefined ? null : overrides.bot;
    adDetectAgentConfigCache.current = overrides.adDetect === undefined ? null : overrides.adDetect;
    agentDeploymentConfigCache.current = overrides.agent === undefined ? null : overrides.agent;
    run();
  } finally {
    botConfigCache.current = prevBot;
    adDetectAgentConfigCache.current = prevAdDetect;
    agentDeploymentConfigCache.current = prevAgent;
    loggerSecretsMemo.current = prevMemo;
  }
}

describe("serializeLogArgs 原语、错误属性、预算与异常 Proxy 分支", () => {
  test("跨 JSON 值边界的凭据也会脱敏，且返回实际 UTF-8 字节数", (): void => {
    const secret: string = "123,456";
    const capability: Readonly<{ provider: string; model: string; api_key: string }> = {
      provider: "google",
      model: "mock",
      api_key: secret,
    };
    const agent: AgentDeploymentConfig = parseAgentDeploymentConfig({
      text: capability,
      summary: capability,
      media: capability,
    });
    withThreadSecretCaches({ agent }, (): void => {
      const { args, argsBytes }: SerializedLogArgsResult =
        serializeLogArgsWithBytes([[123, 456], "图库"]);
      const encoded: string = JSON.stringify(args);
      expect(encoded).not.toContain(secret);
      expect(encoded).toContain(REDACTED_SECRET);
      expect(argsBytes).toBe(Buffer.byteLength(encoded));
    });
  });

  test("无凭据与有凭据时原语值（null/undefined/symbol/function/boolean/number/-0/NaN/Infinity）均准确规范化并脱敏", () => {
    const plainFn = (): void => {};
    const toJsonFn: (() => void) & { toJSON(): string } = Object.assign((): void => {}, {
      toJSON: (): string => "fn-json",
    });

    // secrets.json.length === 0 路径
    withThreadSecretCaches({ bot: null, adDetect: null, agent: null }, () => {
      const noSecretsResult: unknown[] = serializeLogArgs([
        null, undefined, Symbol("sym"), plainFn, toJsonFn,
        true, false, 42, -0, Number.NaN, Number.POSITIVE_INFINITY,
      ]);
      expect(noSecretsResult).toEqual([
        null, null, null, null, "fn-json",
        true, false, 42, 0, null, null,
      ]);
      expect(Object.is(noSecretsResult[8], 0)).toBeTrue();
    });

    // secrets.json.length > 0 且凭据不命中原语文本
    const baseCapability = (apiKey: string): Readonly<{ provider: string; model: string; api_key: string }> => ({
      provider: "google",
      model: "mock",
      api_key: apiKey,
    });
    const fullAgent: AgentDeploymentConfig = parseAgentDeploymentConfig({
      text: baseCapability("secret-text-key"),
      summary: baseCapability("secret-summary-key"),
      media: baseCapability("secret-media-key"),
      image: baseCapability("secret-image-key"),
      tts: { ...baseCapability("secret-tts-key"), voice: "Kore" },
      web_search: { ...baseCapability("secret-web-key"), max_calls_per_use: 2 },
    });
    const botWithMiniApp: BotConfig = {
      botToken: "secret-bot-token",
      superAdminUserId: 1,
      timeZone: "UTC",
      logLevel: "info",
      miniApp: { url: "https://example.test", host: "127.0.0.1", port: 8443, password: "secret-mini-password" },
    };
    const adDetect: AdDetectAgentConfig = parseAdDetectAgentConfig(baseCapability("secret-ad-key"));

    withThreadSecretCaches({ bot: botWithMiniApp, adDetect, agent: fullAgent }, () => {
      const nonMatching: unknown[] = serializeLogArgs([
        null, undefined, Symbol("s"), plainFn, true, false, 42, -0, Number.NaN, Number.NEGATIVE_INFINITY,
      ]);
      expect(nonMatching).toEqual([null, null, null, null, true, false, 42, 0, null, null]);
      expect(Object.is(nonMatching[7], 0)).toBeTrue();
    });

    // secrets.json.length > 0 且凭据恰好命中 "null" / "true" / "12345"（同时覆盖 parseRedactedJson 退化返回原文）
    const primitiveSecretAgent: AgentDeploymentConfig = parseAgentDeploymentConfig({
      text: baseCapability("null"),
      summary: baseCapability("true"),
      media: baseCapability("12345"),
    });
    withThreadSecretCaches({ bot: null, adDetect: null, agent: primitiveSecretAgent }, () => {
      const matching: unknown[] = serializeLogArgs([
        null, undefined, Number.NaN, true, false, 12_345, 99,
      ]);
      expect(matching).toEqual([
        REDACTED_SECRET, REDACTED_SECRET, REDACTED_SECRET,
        REDACTED_SECRET, false, REDACTED_SECRET, 99,
      ]);
    });

    // 多次热重载切换配置时，旧凭据列表在达到 LOGGER_MAX_REDACTED_SECRETS 后停止扩张
    withThreadSecretCaches({ bot: null, adDetect: null, agent: null }, () => {
      for (let round: number = 0; round < LOGGER_MAX_REDACTED_SECRETS + 4; round++) {
        agentDeploymentConfigCache.current = parseAgentDeploymentConfig({
          text: baseCapability(`rotated-text-${round}`),
          summary: baseCapability(`rotated-summary-${round}`),
          media: baseCapability(`rotated-media-${round}`),
        });
        serializeLogArgs(["probe"]);
      }
      expect(loggerSecretsMemo.current!.text.length).toBeLessThanOrEqual(LOGGER_MAX_REDACTED_SECRETS);
    });
  });

  test("Error 自有属性覆盖条目预算截断、数值规范化、访问器、普通对象与嵌套深度/循环保护", () => {
    // 1. 自有属性超过 LOGGER_MAX_SERIALIZED_ITEMS 时命中预算截断
    const wideError: Error & Record<string, unknown> = new Error("many-props") as Error & Record<string, unknown>;
    wideError.stack = "stack";
    for (let index: number = 0; index < LOGGER_MAX_SERIALIZED_ITEMS + 5; index++) {
      wideError[`k${index}`] = index;
    }
    const [wideSerialized] = serializeLogArgs([wideError]) as [Record<string, unknown>];
    expect(Object.values(wideSerialized)).toContain(LOGGER_SERIALIZATION_LIMIT_VALUE);

    // 2. 数值自有属性（有限数、-0、NaN、Infinity）、undefined 跳过、null/boolean/string、普通对象与 getter
    const typedError: Error & Record<string, unknown> = new Error("typed-props") as Error & Record<string, unknown>;
    typedError.stack = "stack";
    typedError.skipped = undefined;
    typedError.nil = null;
    typedError.flag = true;
    typedError.label = "ok";
    typedError.code = 429;
    typedError.negZero = -0;
    typedError.nanVal = Number.NaN;
    typedError.infVal = Number.POSITIVE_INFINITY;
    typedError.payload = { nested: [1, 2] };
    Object.defineProperty(typedError, "getterProp", {
      enumerable: true,
      get: (): never => { throw new Error("getter must not run"); },
    });
    const [typedSerialized] = serializeLogArgs([typedError]) as [Record<string, unknown>];
    expect("skipped" in typedSerialized).toBeFalse();
    expect(typedSerialized.nil).toBeNull();
    expect(typedSerialized.flag).toBeTrue();
    expect(typedSerialized.label).toBe("ok");
    expect(typedSerialized.code).toBe(429);
    expect(Object.is(typedSerialized.negZero, 0)).toBeTrue();
    expect(typedSerialized.nanVal).toBeNull();
    expect(typedSerialized.infVal).toBeNull();
    expect(typedSerialized.payload).toEqual({ nested: [1, 2] });
    expect(typedSerialized.getterProp).toBe(LOGGER_UNSERIALIZABLE_VALUE);

    // 3. 嵌套深度超限与循环引用
    let deep: Error = new Error("root");
    deep.stack = "s";
    for (let depth: number = 0; depth <= LOGGER_NESTED_ERROR_MAX_DEPTH + 1; depth++) {
      const parent: Error = new Error(`level-${depth}`, { cause: deep });
      parent.stack = "s";
      deep = parent;
    }
    const [deepSerialized] = serializeLogArgs([deep]) as [Record<string, unknown>];
    let cursor: unknown = deepSerialized;
    for (let step: number = 0; step <= LOGGER_NESTED_ERROR_MAX_DEPTH; step++) {
      cursor = (cursor as Record<string, unknown>).cause;
    }
    expect(cursor).toBe(LOGGER_NESTED_ERROR_DEPTH_EXCEEDED_VALUE);

    const cyclic: Error & { cause?: unknown } = new Error("cycle");
    cyclic.stack = "s";
    cyclic.cause = cyclic;
    const [cyclicSerialized] = serializeLogArgs([cyclic]) as [Record<string, unknown>];
    expect(cyclicSerialized.cause).toBe(LOGGER_CIRCULAR_ERROR_VALUE);
  });

  test("AggregateError.errors 支持非数组、稀疏空洞、getter 元素、普通值元素与抛错 Proxy", () => {
    const nonArrayAgg: AggregateError = new AggregateError([], "non-array");
    nonArrayAgg.stack = "s";
    Object.defineProperty(nonArrayAgg, "errors", { value: { reason: "custom" }, configurable: true });
    const [nonArrayOut] = serializeLogArgs([nonArrayAgg]) as [Record<string, unknown>];
    expect(nonArrayOut.errors).toEqual({ reason: "custom" });

    const mixedElements: unknown[] = new Array<unknown>(3);
    mixedElements[1] = { detail: "plain-item" };
    Object.defineProperty(mixedElements, 2, {
      enumerable: true,
      get: (): never => { throw new Error("element getter must not run"); },
    });
    const mixedAgg: AggregateError = new AggregateError([], "mixed");
    mixedAgg.stack = "s";
    Object.defineProperty(mixedAgg, "errors", { value: mixedElements, configurable: true });
    const [mixedOut] = serializeLogArgs([mixedAgg]) as [{ errors: unknown[] }];
    expect(mixedOut.errors).toEqual([null, { detail: "plain-item" }, LOGGER_UNSERIALIZABLE_VALUE]);

    const throwingProxyErrors: unknown[] = new Proxy<unknown[]>([], {
      get(_target: unknown[], prop: string | symbol): unknown {
        if (prop === "length") throw new Error("proxy length boom");
        return Reflect.get(_target, prop);
      },
    });
    const proxyAgg: AggregateError = new AggregateError([], "proxy-errors");
    proxyAgg.stack = "s";
    Object.defineProperty(proxyAgg, "errors", { value: throwingProxyErrors, configurable: true });
    const [proxyOut] = serializeLogArgs([proxyAgg]) as [{ errors: unknown }];
    expect(proxyOut.errors).toBe(LOGGER_UNSERIALIZABLE_VALUE);
  });

  test("恶意 Proxy 触发 instanceof、核心属性 getter 与 ownKeys 异常时均安全降级", () => {
    // 1. instanceof Error 抛错的 Proxy（覆盖 asError catch）
    const protoThrowProxy: object = new Proxy({}, {
      getPrototypeOf(): never { throw new Error("proto boom"); },
    });
    expect(serializeLogArgs([protoThrowProxy])).toEqual([{}]);

    // 2. Error 核心字符串字段（name/message/stack）为抛错 getter 或非字符串时降级
    const brokenCore: Error = new Error("ok");
    Object.defineProperty(brokenCore, "name", { get: (): never => { throw new Error("name boom"); } });
    Object.defineProperty(brokenCore, "message", { get: (): unknown => 123 });
    Object.defineProperty(brokenCore, "stack", { get: (): never => { throw new Error("stack boom"); } });
    const [brokenOut] = serializeLogArgs([brokenCore]) as [Record<string, unknown>];
    expect(brokenOut).toMatchObject({
      name: "Error",
      message: LOGGER_UNSERIALIZABLE_VALUE,
    });
    expect(brokenOut.stack).toBeUndefined();

    // 3. 首次 instanceof Error 放行，随后 isAggregateError 抛错的 Proxy（覆盖 isAggregateError catch）
    let protoReads: number = 0;
    const aggTrapError: Error = new Proxy(new Error("agg-trap"), {
      getPrototypeOf(target: Error): object | null {
        protoReads += 1;
        if (protoReads === 1) return Reflect.getPrototypeOf(target);
        throw new Error("aggregate check boom");
      },
    });
    const [aggTrapOut] = serializeLogArgs([aggTrapError]) as [Record<string, unknown>];
    expect(aggTrapOut).toMatchObject({ name: "Error", message: "agg-trap" });

    // 4. ownKeys 抛错的 Error Proxy（覆盖 Object.getOwnPropertyDescriptors catch）
    const ownKeysTrapError: Error = new Proxy(new Error("own-keys-trap"), {
      ownKeys(): never { throw new Error("ownKeys boom"); },
    });
    const [ownKeysOut] = serializeLogArgs([ownKeysTrapError]) as [Record<string, unknown>];
    expect(ownKeysOut).toMatchObject({ name: "Error", message: "own-keys-trap" });
  });

  test("单次字节预算核算对未变更 JSON、合法脱敏 JSON 与退化为带引号字符串的 JSON 均严格贴合上限", () => {
    const baseCapability = (apiKey: string): Readonly<{ provider: string; model: string; api_key: string }> => ({
      provider: "google",
      model: "mock",
      api_key: apiKey,
    });
    // 含双引号的凭据在 JSON 键/值中被替换为 [REDACTED] 时可能破坏 JSON 合法性并退化为带引号字符串。
    const quotingSecretAgent: AgentDeploymentConfig = parseAgentDeploymentConfig({
      text: baseCapability('secret"break'),
      summary: baseCapability("short-sec"),
      media: baseCapability("another-secret-token"),
    });

    withThreadSecretCaches({ bot: null, adDetect: null, agent: quotingSecretAgent }, () => {
      // 1. 合法未变更对象与原语复用精确字节数：总字节恰好不超上限，超出预算即触发截断标记。
      const chunk: { readonly pad: string } = { pad: "x".repeat(4_000) };
      const unchangedCount: number = Math.ceil(LOGGER_MAX_SERIALIZED_BYTES / 4_000) + 2;
      const manyUnchanged: unknown[] = serializeLogArgs(
        Array.from({ length: unchangedCount }, (): { readonly pad: string } => chunk)
      );
      expect(manyUnchanged).toContain(LOGGER_SERIALIZATION_LIMIT_VALUE);
      expect(Buffer.byteLength(JSON.stringify(manyUnchanged))).toBeLessThanOrEqual(
        LOGGER_MAX_SERIALIZED_BYTES
      );

      // 2. 合法脱敏后 JSON（rawJson !== redacted）与破坏合法性退化为带引号字符串均按最终 JSON 字节核算，不超预算。
      const keySecretPayload: Record<string, string> = {
        ['k_secret"break_k']: "a".repeat(2_000),
      };
      const valueSecretPayload: Record<string, string> = {
        short_sec_key: "short-sec",
        body: "b".repeat(2_000),
      };
      const mixedCount: number = Math.ceil(LOGGER_MAX_SERIALIZED_BYTES / 2_000) + 2;
      const mixed: unknown[] = serializeLogArgs([
        keySecretPayload,
        valueSecretPayload,
        ...Array.from({ length: mixedCount }, (): Record<string, string> => keySecretPayload),
      ]);
      expect(mixed).toContain(LOGGER_SERIALIZATION_LIMIT_VALUE);
      expect(Buffer.byteLength(JSON.stringify(mixed))).toBeLessThanOrEqual(
        LOGGER_MAX_SERIALIZED_BYTES
      );
    });
  });

  test("普通标量对象快路径与完整慢路径在多种凭据与边界输入上逐字节等价且不回显原文凭据", () => {
    /** 完整慢路径参照实现（按 `safeStringify -> redactSecretsInText -> JSON.parse` 执行）。 */
    const referenceObject = (value: unknown, secrets: readonly string[]): unknown => {
      const replacer = createLogRedactionReplacer(secrets);
      const jsonSecrets: string[] = secrets.map((secret: string): string => JSON.stringify(secret).slice(1, -1));
      const rawJson: string = safeStringify(value, replacer);
      const redacted: string = redactSecretsInText(rawJson, jsonSecrets);
      try {
        return JSON.parse(redacted);
      } catch {
        return redacted;
      }
    };

    const baseCapability = (apiKey: string): Readonly<{ provider: string; model: string; api_key: string }> => ({
      provider: "google",
      model: "mock",
      api_key: apiKey,
    });
    const botTokenWithColon: string = "123456789:AAH_test_bot_token_sentinel_999";
    const apiSecret: string = "sk-test-api-secret-value";
    const urlPathSecret: string = "https://cdn.example/secret-path";
    const numericSecret: string = "778899";

    const bot: BotConfig = {
      botToken: botTokenWithColon,
      superAdminUserId: 1,
      timeZone: "UTC",
      logLevel: "info",
    };
    const agent: AgentDeploymentConfig = parseAgentDeploymentConfig({
      text: baseCapability(apiSecret),
      summary: baseCapability(urlPathSecret),
      media: baseCapability(numericSecret),
    });
    const allSecrets: readonly string[] = [botTokenWithColon, apiSecret, urlPathSecret, numericSecret];

    const nullProto: Record<string, unknown> = Object.assign(Object.create(null) as Record<string, unknown>, {
      chatId: -1001,
      label: "null-proto-图库",
      ok: true,
    });
    const protoOwnKey: Record<string, unknown> = JSON.parse('{"__proto__":"own-value","count":1}');
    const withToJson: object = { a: 1, toJSON: (): { readonly custom: string } => ({ custom: apiSecret }) };
    const withGetter: object = {
      plain: 1,
      get lazy(): string {
        return `leaked:${apiSecret}`;
      },
    };
    const throwingGetProxy: object = new Proxy({ a: 1 }, {
      get(): never {
        throw new Error("proxy get trap failed");
      },
    });
    const keyCollisionObj: Record<string, unknown> = {
      [apiSecret]: "first",
      [REDACTED_SECRET]: "second",
    };
    const sampleObjects: readonly unknown[] = [
      {},
      {
        chatId: -100123456,
        userId: 42,
        ok: true,
        flag: false,
        empty: null,
        omitted: undefined,
        sym: Symbol("ignored"),
        negZero: -0,
        nanVal: Number.NaN,
        infVal: Number.POSITIVE_INFINITY,
        status: "accepted",
        title: "图库与多字节文本🎉",
      },
      {
        authorization: "Bearer raw-auth",
        Authorization: undefined,
        token: Symbol("secret-sym"),
        x_safe: "line1\nline2\r\t\"quoted\"\\slash\u0000",
        loneSurrogate: "bad-\ud800-tail",
        tokenEcho: `https://api.telegram.org/file/bot${botTokenWithColon}/a.jpg`,
        urlRewrite: "https://user:pass@cdn.example/secret-path?sig=abc#frag",
        embeddedField: `authorization: "Bearer ${apiSecret}"`,
        [botTokenWithColon]: "key-with-colon-secret",
        [apiSecret]: apiSecret,
      },
      { numMatch: 778899, keep: "ok" },
      { nested: { inner: apiSecret }, list: [1, "a", apiSecret] },
      nullProto,
      protoOwnKey,
      withToJson,
      withGetter,
      throwingGetProxy,
      keyCollisionObj,
      { big: 123n },
    ];

    withThreadSecretCaches({ bot, adDetect: null, agent }, (): void => {
      for (const sample of sampleObjects) {
        const expected: unknown = referenceObject(sample, allSecrets);
        const { args, argsBytes }: SerializedLogArgsResult = serializeLogArgsWithBytes([sample]);
        const encoded: string = JSON.stringify(args);
        expect(args[0]).toEqual(expected);
        expect(JSON.stringify(args[0])).toBe(JSON.stringify(expected));
        expect(argsBytes).toBe(Buffer.byteLength(encoded));
        for (const secret of allSecrets) {
          expect(encoded).not.toContain(secret);
        }
      }
    });

    // 结构字符、前导冒号、反斜杠与 REDACTED 子串凭据一律安全退回慢路径且与参照实现逐字节一致。
    for (const trickySecret of [":", ":42", "{a}", "a,b", 'a"b', "a\\nb", "REDACTED"]) {
      const trickyAgent: AgentDeploymentConfig = parseAgentDeploymentConfig({
        text: baseCapability(trickySecret),
        summary: baseCapability("other-secret-a"),
        media: baseCapability("other-secret-b"),
      });
      const trickyList: readonly string[] = [trickySecret, "other-secret-a", "other-secret-b"];
      withThreadSecretCaches({ bot: null, adDetect: null, agent: trickyAgent }, (): void => {
        const payloads: readonly Record<string, unknown>[] = [
          { a: 42, b: "hello", authorization: "hidden" },
          { k: `prefix-${trickySecret}-suffix`, n: 1 },
        ];
        for (const payload of payloads) {
          const expected: unknown = referenceObject(payload, trickyList);
          const { args, argsBytes }: SerializedLogArgsResult = serializeLogArgsWithBytes([payload]);
          const encoded: string = JSON.stringify(args);
          expect(args[0]).toEqual(expected);
          expect(argsBytes).toBe(Buffer.byteLength(encoded));
          if (trickySecret !== "REDACTED") {
            expect(encoded).not.toContain(trickySecret);
          }
        }
      });
    }

    // 首趟脱敏产物与另一凭据重新拼合时，快路径必须与慢路径外层二趟脱敏逐字节及 argsBytes 一致。
    const twoPassSecretCases: readonly {
      readonly textSecret: string;
      readonly summarySecret: string;
      readonly payload: Record<string, unknown>;
    }[] = [
      { textSecret: `foo${REDACTED_SECRET}`, summarySecret: "bar", payload: { msg: "foobar" } },
      { textSecret: "foo[RE", summarySecret: "bar", payload: { msg: "foobar" } },
      { textSecret: `${REDACTED_SECRET}foo`, summarySecret: "bar", payload: { msg: "barfoo" } },
    ];
    for (const twoPassCase of twoPassSecretCases) {
      const twoPassAgent: AgentDeploymentConfig = parseAgentDeploymentConfig({
        text: baseCapability(twoPassCase.textSecret),
        summary: baseCapability(twoPassCase.summarySecret),
        media: baseCapability("other-secret-two-pass"),
      });
      const twoPassSecrets: readonly string[] = [
        twoPassCase.textSecret,
        twoPassCase.summarySecret,
        "other-secret-two-pass",
      ];
      withThreadSecretCaches({ bot: null, adDetect: null, agent: twoPassAgent }, (): void => {
        const expected: unknown = referenceObject(twoPassCase.payload, twoPassSecrets);
        const { args, argsBytes }: SerializedLogArgsResult = serializeLogArgsWithBytes([
          twoPassCase.payload,
        ]);
        const encoded: string = JSON.stringify(args);
        expect(args[0]).toEqual(expected);
        expect(JSON.stringify(args[0])).toBe(JSON.stringify(expected));
        expect(argsBytes).toBe(Buffer.byteLength(encoded));
      });
    }

    // Error 自有标量对象与原语数组属性经浅拷贝隔离，同时保持敏感键、undefined 与异常属性隔离一致。
    withThreadSecretCaches({ bot, adDetect: null, agent }, (): void => {
      const circular: Record<string, unknown> = { ok: 1 };
      circular.self = circular;
      const err: Error = Object.assign(
        new Error(`failed ${botTokenWithColon}`),
        {
          payload: {
            chatId: -1001,
            token: undefined,
            note: `secret=${apiSecret}`,
            negZero: -0,
            nanVal: Number.NaN,
          },
          rawHeaders: ["Set-Cookie", "cookie-val", "x-request-id", "req-1"],
          circularProp: circular,
          bigProp: 99n,
        }
      );
      err.stack = "Error: stack";
      const { args, argsBytes }: SerializedLogArgsResult = serializeLogArgsWithBytes([err]);
      const serialized = args[0] as Record<string, unknown>;
      expect(serialized.message).toBe(`failed ${REDACTED_SECRET}`);
      expect(serialized.payload).toEqual({
        chatId: -1001,
        token: REDACTED_SECRET,
        note: `secret=${REDACTED_SECRET}`,
        negZero: 0,
        nanVal: null,
      });
      expect(serialized.rawHeaders).toEqual(["Set-Cookie", REDACTED_SECRET, "x-request-id", "req-1"]);
      expect(typeof serialized.circularProp).toBe("string");
      expect(serialized.bigProp).toBe("99");
      expect(argsBytes).toBe(Buffer.byteLength(JSON.stringify(args)));
      expect(JSON.stringify(args)).not.toContain(botTokenWithColon);
      expect(JSON.stringify(args)).not.toContain(apiSecret);
    });
  });
});
