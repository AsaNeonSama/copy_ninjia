/** 测试与夹具共用的外部命令执行边界：异步启动子进程，经管道收集两路输出，或经伪终端收集合并输出。 */

/** 一次外部命令的退出码与 stdout、stderr 文本。 */
export interface CapturedCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** 带手动超时判定的外部命令执行结果，可区分真实超时与外部信号（如 SIGTERM）终止。 */
export interface TimedCapturedCommandResult extends CapturedCommandResult {
  /** 是否因超过 `timeoutMs` 由父进程主动终止。 */
  readonly timedOut: boolean;
}

/** runCapturedCommandWithTimeout 的参数；超过 `timeoutMs` 时由父进程手动定时器终止子进程并置位 `timedOut: true`。 */
export interface TimedCapturedCommandOptions {
  /** 待执行的命令行与参数数组。 */
  readonly cmd: readonly string[];
  /** 子进程工作目录。 */
  readonly cwd?: string;
  /** 子进程环境变量覆盖表。 */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** 超时毫秒数；到期后主动 kill 子进程并置位 `timedOut: true`。 */
  readonly timeoutMs: number;
  /** 超时时发送给子进程的终止信号。 */
  readonly killSignal?: NodeJS.Signals;
}

/** runCapturedCommand 的参数；未给出的项沿用 Bun.spawn 的缺省行为。 */
export interface CapturedCommandOptions {
  /** 待执行的命令行与参数数组。 */
  readonly cmd: readonly string[];
  /** 子进程工作目录。 */
  readonly cwd?: string;
  /** 子进程环境变量覆盖表。 */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** 超时毫秒数；到时以 killSignal 结束子进程。 */
  readonly timeout?: number;
  /** 超时或超出缓冲区上限时发送给子进程的终止信号。 */
  readonly killSignal?: NodeJS.Signals;
  /** 子进程可输出的最大字节数；超过时以 killSignal 结束子进程。 */
  readonly maxBuffer?: number;
}

/** runCapturedTerminalCommand 的参数；在 runCapturedCommand 的参数之上增加伪终端输入。 */
export interface CapturedTerminalCommandOptions extends CapturedCommandOptions {
  /** 写入伪终端的交互输入，须以换行结尾；缺省视为空输入。 */
  readonly input?: string;
}

/** 伪终端规范模式下位于行首的 VEOF（Ctrl-D）：子进程下一次读取得到 EOF。 */
const TERMINAL_END_OF_INPUT: string = "\x04";

/**
 * 以异步 `Bun.spawn` 启动外部命令（关闭 `stdin`），并发读取 `stdout`/`stderr` 直至进程退出后汇总返回；
 * 进程被信号终止时退出码按 `128 + 信号值` 换算。
 *
 * @param options 外部命令执行选项
 * @returns 包含退出码、标准输出与标准错误文本的结果对象
 */
export async function runCapturedCommand({
  cmd,
  cwd,
  env,
  timeout,
  killSignal,
  maxBuffer,
}: CapturedCommandOptions): Promise<CapturedCommandResult> {
  const subprocess: Bun.Subprocess<"ignore", "pipe", "pipe"> = Bun.spawn({
    cmd: [...cmd],
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout,
    killSignal,
    maxBuffer,
  });
  const stdout: Promise<string> = subprocess.stdout.text();
  const stderr: Promise<string> = subprocess.stderr.text();
  const exitCode: number = await subprocess.exited;
  return { exitCode, stdout: await stdout, stderr: await stderr };
}

/**
 * 以异步 `Bun.spawn` 启动外部命令并通过手动 `timeoutMs` 定时器执行超时控制，并发收集 `stdout`/`stderr`。
 * 定时器到期触发终止时返回 `timedOut: true`；子进程提前自然退出或由外部信号终止时清除定时器并保持 `timedOut: false`。
 *
 * @param options 外部命令、环境与手动超时预算选项
 * @returns 包含退出码、标准输出、标准错误与是否超时标志的结果对象
 */
export async function runCapturedCommandWithTimeout({
  cmd,
  cwd,
  env,
  timeoutMs,
  killSignal,
}: TimedCapturedCommandOptions): Promise<TimedCapturedCommandResult> {
  const subprocess: Bun.Subprocess<"ignore", "pipe", "pipe"> = Bun.spawn({
    cmd: [...cmd],
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdoutPromise: Promise<string> = subprocess.stdout.text();
  const stderrPromise: Promise<string> = subprocess.stderr.text();
  let timedOut: boolean = false;
  const timer: ReturnType<typeof setTimeout> = setTimeout((): void => {
    timedOut = true;
    subprocess.kill(killSignal);
  }, timeoutMs);
  let exitCode: number;
  try {
    exitCode = await subprocess.exited;
  } finally {
    clearTimeout(timer);
  }
  return {
    exitCode,
    stdout: await stdoutPromise,
    stderr: await stderrPromise,
    timedOut,
  };
}

/**
 * 以 Bun.spawn 原生伪终端（PTY）运行命令：子进程获得独立会话与控制终端 `/dev/tty`。
 * 启动后一次写入 input 并紧跟 VEOF 结束输入，进程退出且伪终端读到 EOF 后返回。
 * 伪终端输出按 maxBuffer 自行计数（Bun.spawn 的 maxBuffer 只约束管道），超出时以
 * killSignal 结束子进程并丢弃此后的输出。
 *
 * @param options 伪终端命令执行选项
 * @returns 退出码与伪终端合并输出；合并输出写入 stdout，stderr 恒为空串
 */
export async function runCapturedTerminalCommand({
  cmd,
  cwd,
  env,
  input = "",
  timeout,
  killSignal,
  maxBuffer,
}: CapturedTerminalCommandOptions): Promise<CapturedCommandResult> {
  const decoder: TextDecoder = new TextDecoder();
  const terminalClosed: PromiseWithResolvers<void> = Promise.withResolvers<void>();
  let output: string = "";
  let outputBytes: number = 0;
  const subprocess: Bun.Subprocess = Bun.spawn({
    cmd: [...cmd],
    cwd,
    env,
    timeout,
    killSignal,
    terminal: {
      data(_terminal: Bun.Terminal, data: Uint8Array<ArrayBuffer>): void {
        outputBytes += data.byteLength;
        if (maxBuffer !== undefined && outputBytes > maxBuffer) {
          subprocess.kill(killSignal);
          return;
        }
        output += decoder.decode(data, { stream: true });
      },
      exit(): void {
        terminalClosed.resolve();
      },
    },
  });
  try {
    subprocess.terminal?.write(input + TERMINAL_END_OF_INPUT);
    const exitCode: number = await subprocess.exited;
    await terminalClosed.promise;
    return { exitCode, stdout: output + decoder.decode(), stderr: "" };
  } finally {
    subprocess.terminal?.close();
  }
}
