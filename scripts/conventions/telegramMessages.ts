import { join, relative } from "node:path";
import ts from "typescript";
import {
  enclosingFunctionName,
  lineOfPosition,
  parseSourceFile,
  sourceFilesUnder,
} from "./sourceAnalysis";
import { unwrapExpression } from "./staticAccess";

/** `collectTelegramMessageProblems` 的目录边界与可选预加载缓存入参。 */
export interface CollectTelegramMessageParams {
  /** 仓库根目录绝对路径。 */
  readonly projectRoot: string;
  /** `packages/` 源码根目录绝对路径。 */
  readonly sourceRoot: string;
  /** `packages/commands/` 目录绝对路径。 */
  readonly commandsRoot: string;
  /** 绝对路径到文件正文的预加载映射表。 */
  readonly fileTexts?: ReadonlyMap<string, string>;
  /** `sourceRoot` 下已枚举的源码绝对路径列表。 */
  readonly sourceFiles?: readonly string[];
}

/**
 * 判断命名导入说明符是否为纯类型导入（单条 `import { type X }` 或整句 `import type { X }`）。
 *
 * @param node 命名导入说明符节点
 * @returns 属于纯类型导入时返回 true
 */
function isTypeOnlyImportSpecifier(node: ts.ImportSpecifier): boolean {
  if (node.isTypeOnly) return true;
  const namedImports: ts.Node | undefined = node.parent;
  const clause: ts.Node | undefined = namedImports?.parent;
  return (
    clause !== undefined &&
    ts.isImportClause(clause) &&
    clause.phaseModifier === ts.SyntaxKind.TypeKeyword
  );
}

/**
 * 按文件收集目标导出名的运行期本地调用名集合（包含原导出名与非类型 `import { orig as alias }` 别名）。
 *
 * @param source 已解析的源文件 AST
 * @param exportedNames 需要追踪的原导出名集合
 * @returns 该文件内应匹配的本地标识符集合
 */
function collectImportedLocalNames(
  source: ts.SourceFile,
  exportedNames: ReadonlySet<string>
): ReadonlySet<string> {
  const localNames: Set<string> = new Set(exportedNames);
  const visit = (node: ts.Node): void => {
    if (
      ts.isImportSpecifier(node) &&
      !isTypeOnlyImportSpecifier(node) &&
      exportedNames.has(node.propertyName?.text ?? node.name.text)
    ) {
      localNames.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return localNames;
}

/**
 * 核对命令提示清理、状态消息豁免与长期留存话题归属。
 *
 * @param params 仓库路径边界与可选预加载文件缓存/源码清单
 * @returns Telegram 消息发送与留存边界违规问题列表
 */
export async function collectTelegramMessageProblems({
  projectRoot,
  sourceRoot,
  commandsRoot,
  fileTexts,
  sourceFiles: allSourceFiles,
}: Readonly<CollectTelegramMessageParams>): Promise<readonly string[]> {
  const problems: string[] = [];
  const filesUnder = (directory: string): readonly string[] => {
    if (allSourceFiles === undefined) return sourceFilesUnder(directory);
    const prefix: string = `${directory}/`;
    return allSourceFiles.filter((file: string): boolean => file.startsWith(prefix));
  };
  const commandTextOutputFiles: readonly string[] = [
    ...filesUnder(commandsRoot),
    join(sourceRoot, "copy", "avatarQueue.ts"),
  ];
  const gagCommandPath: string = join(commandsRoot, "gag.ts");
  const gagNoticesPath: string = join(commandsRoot, "gag", "notices.ts");
  const qaNoticesPath: string = join(commandsRoot, "qa", "notices.ts");
  const wedMessagesPath: string = join(commandsRoot, "wed", "messages.ts");
  const hImageDrawPath: string = join(commandsRoot, "hImage", "draw.ts");

  // 状态机按钮、超管私聊告警及功能性正文只有下列命名边界能够直接发送；普通提示统一交给主线程清理。
  const directBoundaries: Readonly<Record<string, string>> = {
    "workers/aiChat/ai/tools/replyToolset/messageState.ts": "sendDirectMessage",
    "workers/antiRaid/lockdownApi.ts": "beginLockdownAnnouncement",
    "workers/antiRaid/verificationReminders.ts": "attemptReminderDelivery",
    "auto/message/qaDirectAnswer.ts": "sendQaDirectAnswer",
    "auto/message/proxySend.ts": "handlePrivateProxySend",
    "auto/message/proxyTts.ts": "sendProxyTtsNotice",
    "auto/message/proactive.ts": "replyToBathTrigger",
    "mini-app-api-server/handlers/auth.ts": "handlePostAuthLoginRoute",
  };
  const directSendNames: ReadonlySet<string> = new Set(["sendMessage", "sendMessageWithResult"]);
  const directBoundaryStatus: Map<string, "missing-file" | "missing-function" | "ok"> = new Map(
    Object.keys(directBoundaries).map((key: string): [string, "missing-file" | "missing-function" | "ok"] => [
      key,
      "missing-file",
    ])
  );
  for (const directory of ["workers", "antiRaid", "auto", "mini-app-api-server"]) {
    for (const path of filesUnder(join(sourceRoot, directory))) {
      const source: ts.SourceFile = await parseSourceFile(path, fileTexts?.get(path));
      const sendNames: ReadonlySet<string> = collectImportedLocalNames(source, directSendNames);
      const relativeToSource: string = relative(sourceRoot, path);
      const expectedBoundary: string | undefined = directBoundaries[relativeToSource];
      if (expectedBoundary !== undefined && directBoundaryStatus.get(relativeToSource) === "missing-file") {
        directBoundaryStatus.set(relativeToSource, "missing-function");
      }
      function visit(node: ts.Node): void {
        if (expectedBoundary !== undefined) {
          if (ts.isFunctionDeclaration(node) && node.name?.text === expectedBoundary) {
            directBoundaryStatus.set(relativeToSource, "ok");
          } else if (
            ts.isVariableDeclaration(node) &&
            ts.isIdentifier(node.name) &&
            node.name.text === expectedBoundary &&
            node.initializer !== undefined &&
            (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
          ) {
            directBoundaryStatus.set(relativeToSource, "ok");
          }
        }
        if (ts.isCallExpression(node)) {
          const callee: ts.Expression = unwrapExpression(node.expression);
          if (ts.isIdentifier(callee) && sendNames.has(callee.text)) {
            if (enclosingFunctionName(node) !== expectedBoundary) {
              problems.push(`${relative(projectRoot, path)}: ordinary Worker/group notices must use the main-thread temporary-message boundary`);
            }
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(source);
    }
  }
  for (const [relativeToSource, status] of directBoundaryStatus) {
    if (status === "ok") continue;
    const expectedBoundary: string = directBoundaries[relativeToSource]!;
    const detail: string = status === "missing-file"
      ? "does not exist"
      : `no longer declares boundary function ${expectedBoundary}`;
    problems.push(`packages/${relativeToSource}: directBoundaries registers ${expectedBoundary}, which ${detail}`);
  }

  const photoResultSendNames: ReadonlySet<string> = new Set(["sendPhotoWithResult"]);
  const forbiddenCommandTextImports: ReadonlySet<string> = new Set([
    "sendEphemeralMessage",
    "sendMessage",
    "sendMessageWithResult",
  ]);
  const gagAndQaExemptImports: ReadonlySet<string> = new Set(["sendEphemeralMessage", "sendMessage"]);
  for (const path of commandTextOutputFiles) {
    const source: ts.SourceFile = await parseSourceFile(path, fileTexts?.get(path));
    const localPhotoSendNames: ReadonlySet<string> = collectImportedLocalNames(source, photoResultSendNames);
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node)) {
        const callee: ts.Expression = unwrapExpression(node.expression);
        // /wed 图片由按钮状态机拥有，只有此函数可直接发送并认领返回的消息 ID。
        if (ts.isPropertyAccessExpression(callee) && callee.name.text === "sendPhoto") {
          if (path !== wedMessagesPath || enclosingFunctionName(node) !== "sendWedResult") {
            problems.push(`${relative(projectRoot, path)}: state-owned command photos must use sendWedResult`);
          }
        }
        // /h_image 结果图片是用户授权的长期保留例外，只有这一个边界函数可以发送。
        if (ts.isIdentifier(callee) && localPhotoSendNames.has(callee.text)) {
          if (path !== hImageDrawPath || enclosingFunctionName(node) !== "sendHImageResult") {
            problems.push(`${relative(projectRoot, path)}: long-lived command photos must use sendHImageResult`);
          }
        }
        if (ts.isPropertyAccessExpression(callee) && callee.name.text === "sendMessage") {
          problems.push(
            `${relative(projectRoot, path)}:${lineOfPosition(source, node.getStart())} ` +
            "command text must use sendCommandMessage so group prompts are deleted"
          );
        }
      }
      if (ts.isImportSpecifier(node) && !isTypeOnlyImportSpecifier(node)) {
        const importedName: string = node.propertyName?.text ?? node.name.text;
        if (path === wedMessagesPath && importedName === "sendCommandMessage") {
          problems.push(`${relative(projectRoot, path)}: /wed state-owned photos must not use fixed-delay command cleanup`);
        }
        if (forbiddenCommandTextImports.has(importedName)) {
          if (
            (path === gagCommandPath || path === gagNoticesPath || path === qaNoticesPath) &&
            gagAndQaExemptImports.has(importedName)
          ) {
            ts.forEachChild(node, visit);
            return;
          }
          problems.push(
            `${relative(projectRoot, path)}:${lineOfPosition(source, node.getStart())} ` +
            "command text must use sendCommandMessage so group prompts are deleted"
          );
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }

  for (const path of [gagCommandPath, gagNoticesPath, qaNoticesPath]) {
    const source: ts.SourceFile = await parseSourceFile(path, fileTexts?.get(path));
    const localSendNames: ReadonlySet<string> = collectImportedLocalNames(source, gagAndQaExemptImports);
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node)) {
        const callee: ts.Expression = unwrapExpression(node.expression);
        if (ts.isIdentifier(callee) && localSendNames.has(callee.text)) {
          let owner: ts.Node | undefined = node.parent;
          while (
            owner !== undefined &&
            !ts.isVariableDeclaration(owner) &&
            !ts.isFunctionLike(owner)
          ) owner = owner.parent;
          const isPublicNoticeAssignment: boolean = path === gagCommandPath &&
            owner !== undefined && ts.isVariableDeclaration(owner) &&
            ts.isIdentifier(owner.name) && owner.name.text === "publicNoticeMessageId";
          const isSpeakNoticeBoundary: boolean = path === gagNoticesPath &&
            owner !== undefined && ts.isFunctionDeclaration(owner) &&
            owner.name?.text === "sendGagSpeakNotice";
          const isQaFormBoundary: boolean = path === qaNoticesPath &&
            owner !== undefined && ts.isFunctionDeclaration(owner) &&
            owner.name?.text === "sendQaForm";
          if (!isPublicNoticeAssignment && !isSpeakNoticeBoundary && !isQaFormBoundary) {
            problems.push(
              `${relative(projectRoot, path)}:${lineOfPosition(source, node.getStart())} ` +
              "only the state-owned gag notices and the /qa set form boundary may " +
              "bypass sendCommandMessage"
            );
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }

  for (const path of filesUnder(commandsRoot)) {
    const source: ts.SourceFile = await parseSourceFile(path, fileTexts?.get(path));
    function visit(node: ts.Node): void {
      if (ts.isObjectLiteralExpression(node)) {
        let preservesInGroup: boolean = false;
        let carriesThread: boolean = false;
        for (const property of node.properties) {
          const name: string | undefined = property.name !== undefined &&
            ts.isIdentifier(property.name) ? property.name.text : undefined;
          if (
            name === "preserveInGroup" &&
            ts.isPropertyAssignment(property) &&
            property.initializer.kind === ts.SyntaxKind.TrueKeyword
          ) preservesInGroup = true;
          if (name === "messageThreadId") carriesThread = true;
        }
        if (preservesInGroup && !carriesThread) {
          problems.push(
            `${relative(projectRoot, path)}:${lineOfPosition(source, node.getStart())} ` +
            "preserveInGroup content stays in the chat forever and must also pass messageThreadId"
          );
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }

  // cron 消息是用户授权的长期保留例外，只有 cron/delivery.ts 可以发送。
  const cronDeliveryPath: string = join(sourceRoot, "cron", "delivery.ts");
  const telegramSendNames: ReadonlySet<string> = new Set([
    "sendMessage",
    "sendPhoto",
    "sendMediaGroup",
    "sendDocument",
    "sendVoice",
    "sendSticker",
    "sendMessageWithResult",
    "sendPhotoWithResult",
    "sendVoiceWithResult",
    "sendCommandMessage",
    "sendCommandPhoto",
    "replyCommandNotice",
    "sendEphemeralMessage",
    "sendTemporaryMessageOnMain",
    "copyMessage",
  ]);
  for (const path of filesUnder(join(sourceRoot, "cron"))) {
    if (path === cronDeliveryPath) continue;
    const source: ts.SourceFile = await parseSourceFile(path, fileTexts?.get(path));
    const localCronSendNames: ReadonlySet<string> = collectImportedLocalNames(source, telegramSendNames);
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node)) {
        const callee: ts.Expression = unwrapExpression(node.expression);
        const name: string | undefined = ts.isIdentifier(callee)
          ? callee.text
          : ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
        if (
          name !== undefined &&
          (ts.isIdentifier(callee) ? localCronSendNames.has(name) : telegramSendNames.has(name))
        ) {
          problems.push(`${relative(projectRoot, path)}: cron messages must be sent through cron/delivery.ts`);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }

  // 复读换图注复制媒体只经 copy/echo.ts 的 sendEchoPayload，一处决定哪些载荷可以复制。
  const echoPath: string = join(sourceRoot, "copy", "echo.ts");
  const copyMessageNames: ReadonlySet<string> = new Set(["copyMessage"]);
  for (const path of allSourceFiles ?? sourceFilesUnder(sourceRoot)) {
    const source: ts.SourceFile = await parseSourceFile(path, fileTexts?.get(path));
    const localCopyMessageNames: ReadonlySet<string> = collectImportedLocalNames(source, copyMessageNames);
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node)) {
        const callee: ts.Expression = unwrapExpression(node.expression);
        if (ts.isIdentifier(callee) && localCopyMessageNames.has(callee.text)) {
          const options: ts.Expression | undefined = node.arguments[0];
          const replacesCaption: boolean = options !== undefined && ts.isObjectLiteralExpression(options) &&
            options.properties.some((property: ts.ObjectLiteralElementLike): boolean =>
              property.name !== undefined && ts.isIdentifier(property.name) && property.name.text === "caption");
          if (replacesCaption && (path !== echoPath || enclosingFunctionName(node) !== "sendEchoPayload")) {
            problems.push(`${relative(projectRoot, path)}: copies with a replaced caption must go through sendEchoPayload`);
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }

  const fixedDelayDeleteExemptFiles: readonly string[] = [
    ...filesUnder(join(commandsRoot, "luckChallenge")),
    join(sourceRoot, "workers", "antiRaid", "verificationReminders.ts"),
  ];
  for (const path of fixedDelayDeleteExemptFiles) {
    const source: ts.SourceFile = await parseSourceFile(path, fileTexts?.get(path));
    function visit(node: ts.Node): void {
      if (
        ts.isImportSpecifier(node) &&
        !isTypeOnlyImportSpecifier(node) &&
        ["sendCommandMessage", "sendCommandPhoto"].includes(node.propertyName?.text ?? node.name.text)
      ) {
        problems.push(
          `${relative(projectRoot, path)}:${lineOfPosition(source, node.getStart())} ` +
          "state-owned button messages and inline luck results must not use fixed-delay command cleanup"
        );
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return problems;
}
