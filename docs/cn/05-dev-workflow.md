# 05 开发流程与质量门禁

<p align="center">
  <b>简体中文</b> · <a href="../en/05-dev-workflow.md">English</a> · <a href="../ja/05-dev-workflow.md">日本語</a>
</p>

<p align="center">
  <a href="content-table.md">📚 开发者文档首页</a> · <a href="04-invariants.md">← 上一页：04 权威约束</a> · <a href="06-modification-guide.md">下一页：06 修改配方 →</a>
</p>

---

## 命令速查

| 命令 | 作用 | 说明 |
| :--- | :--- | :--- |
| `bun run start` | 启动长轮询 | 生产环境入口 |
| `bun run lint`<br>`bun run lint:fix` | ESLint 检查 / 自动修复 | 严格检查代码规范；CI 与门禁一律使用不带缓存的 `lint` |
| `bun run lint:fast` | 本地带缓存 ESLint | 附加 `--cache`，仅供本地开发调试回路快速迭代使用 |
| `bun run typecheck` | TypeScript 类型检查 | `bun --check` 按 `tsconfig.json` 全严格模式检查整个项目，不写增量缓存 |
| `bun run test` | 全量测试 | 强制启用进程上下文隔离（`bun test --isolate`） |
| `bun run test:coverage` | 测试 + 覆盖率 | 以随机顺序（`--randomize`，摘要打印 `--seed=` 供复现）运行全量测试并统计全源码覆盖率指标，同时暴露测试间的全局状态残留与 mock 泄漏 |
| `bun run check:install-script-syntax` | 安装脚本语法检查 | `bash -n` 解析 `install.sh` 及其引用的所有 shell 模块，不执行实际逻辑 |
| `bun run check:install-isolation` | 安装器隔离验证 | 在专属临时根跑真实 `install.sh` 夹具，核对回滚、中断续跑、备份保留、凭据隔离、服务保护与启动观察 |
| `bun run check:conventions` | 仓库约定自检 | 运行 `scripts/checkProjectConventions.ts`，验证常量、缓存归属、文档链接与架构边界 |
| `bun run check` | **全量集成门禁** | 语法 + 安装隔离 + 约定自检 + lint + typecheck + 随机顺序全量覆盖率测试 + 热路径门禁（合入 `master` 必跑） |
| `bun run check:coverage` | LCOV 加权覆盖率对账与门禁 | 以确定性 `bun test --isolate --coverage --coverage-reporter=text --coverage-reporter=lcov --coverage-dir=<tmp>` 实测，按 `lcov.info` 真实 `FNF`/`FNH` 与 `LF`/`LH` 加权校验全仓与每个顶层 `packages/<domain>/` 均 ≥ 95%（`PACKAGE_DIRECTORY_COVERAGE_FLOOR`），拒绝零导入运行时生产文件，并核对三语 README、文档与 SVG 徽章五元组一致 |
| `bun run test:fault-injection` | 确定性故障注入套件 | 由 `scripts/testFaultInjection.ts` 按 `FAULT_INJECTION_TESTS` 清单运行，验证进程崩溃、异常停机、数据库瞬断与 Worker 重生时的恢复一致性 |
| `bun run perf:hot-paths -- <场景> [--profile]` | 热路径独立进程测量 | 在 `performance/` 下的隔离数据根与配置副本中，按 `HOT_PATH_PROFILE_REPEATS` 轮独立进程测量单个热路径场景（`--profile` 用于采样分析）；直接运行 `scripts/perf/hotPaths.ts` 会在加载场景前拒绝 |
| `bun run perf:hot-path-gate` | **热路径性能门禁** | 精选热路径场景的内存/GC/JIT 硬门禁（已并入 `check`） |
| `bun run perf:disk-transport` | 业务通道传输压力基准 | 在 mock Worker 下独立测量主线程业务传输通道的队列开销、ACK 吞吐与延迟，隔离磁盘 I/O 等待 |
| `bun run perf:join-log` | 入群日志性能基准 | 入群日志容量/快照/追加记账的独立进程对照基准 |
| `bun run perf:identity-database` | 身份数据库基准 | 身份数据库冷热读写、主线程 LRU 读与写透链路的独立进程基准 |
| `bun run perf:full` | 全量性能基准套件 | 各分区按默认轮数（`FULL_SUITE_ROUNDS`）跑独立子进程；`--write-doc` 写回三语 11 性能页及 `performance-result.json`，且与非默认 `--rounds` 组合时 fail-closed 报错拒绝 |
| `bun run perf:review` | 专项性能复核 | 涵盖热路径、AI 回复/载荷/语音编码、完整命令链与 Disk I/O Worker 压力 |
| `bun run build -- --version <tag>` | 构建二进制包 | 必须显式传入无前缀版本号，在当前平台产出 `dist/` 发行包及 SHA-256 |
| `bun run release:check -- --version <tag>` | 发布前全量自检 | `performance-result.json` Bun 版本核对（`assertFullSuiteBunVersionMatchesPackageManager`）+ frozen lockfile + check + 覆盖率对账 + 故障注入 + 二进制构建验证 |
| `bun run release:build -- --version <tag>` | 正式构建发行包 | 在干净的 `dev` 分支上原生构建当前平台的二进制资产；其他平台须在对应环境分别构建 |
| `bun run release:verify -- --version <tag> --platforms <列表>` | 发行包校验 | 核对全部目标平台的包、SHA-256、版本与 Git tree 一致性 |
| `bun run release:publish -- --version <tag> --platforms <列表> --notes-file <文件>` | 发布到 GitHub | 校验远端引用，创建草稿，上传并核验资产，正式发布为 Latest |
| `bun run audit:release` | 依赖安全审计 | 扫描依赖漏洞（moderate 及以上级别） |
| `bun run migrate:wed-member-window` | `/wed` 成员滑窗冷迁移 | 停机离线将 17.2.1 的 `memory/wed` 成员 ID 数组迁移为 `{ id, enteredAt }` 滑窗格式（详见 [07 运维手册](07-operations.md#upgrade-wed-member-window)） |
| `bun run migrate:ad-pack-blacklists` | 广告包黑名单与 v13 → v14 冷迁移 | 停机离线将 Schema v13 数据库与可选旧 4 键 `ad_detect.json` 迁移至 Schema v14（`ad_pack_blacklists` 表）与 2 键配置（详见 [07 运维手册](07-operations.md#upgrade-ad-pack-blacklists)） |

---

## 质量门禁的口径

- **安装启动测试隔离**：
  - 测试夹具使用独立的临时配置与数据根，完全 mock 外部系统管理、依赖安装和真实网络出站，运行真实的 `index.ts`、Worker 线程以及退出落盘逻辑。
  - 各 Worker 通过 Bun `preload` 机制注入网络替身：东京天气接口返回固定罐头数据，其余外部网络请求均被严格阻断。
  - 测试套件逐项断言替身正常加载、轮询链路畅通、收到 SIGTERM 信号后优雅排空，以及锁文件安全释放。
- **源码文件行数限制（`MAX_SOURCE_LINES` / `MAX_FRONTEND_SOURCE_LINES`）**：
  - 手写 TypeScript、JavaScript、CSS、HTML 与 Shell 文件若超过对应上限（`packages/mini-app-frontend/` 下的 `.tsx`、`.css` 以及 `.html` 文件为 `MAX_FRONTEND_SOURCE_LINES`，其余为 `MAX_SOURCE_LINES`，定义于 `scripts/conventions/fileLength.ts`）将被门禁直接拒绝。
  - 后端文件超过 512 行时应评估拆分，超过 `MAX_SOURCE_LINES`（1024 行）时必须拆分；前端 `.tsx`、`.css` 与 `.html` 文件上限为 `MAX_FRONTEND_SOURCE_LINES`（1536 行）。
  - 检查范围覆盖所有受 Git 跟踪的文件及暂存区新文件，忽略的文件不纳入扫描。安装语法检查全面覆盖 `install.sh` 及其调用的所有独立 Shell 模块。
- **全源码覆盖率考核**：
  - `test/productionModules.test.ts` 主动加载 `index.ts` 以及 `packages/` 下除 `packages/types/` 与顶层挂载入口 `packages/mini-app-frontend/main.tsx` 外的全部 `.ts` / `.tsx` 运行时模块；未被任何测试覆盖的模块直接按 0% 计入分母。
  - `bunfig.toml` 配置了 `coverageSkipTestFiles = true` 与 `coveragePathIgnorePatterns = ["test/**"]`（排除 `test/` 下的测试与辅助文件）。
  - `bun run check:coverage`（`scripts/checkCoverageMetrics.ts`，由 `release:check` 或显式调用触发，不进 `bun run check`）以确定性 `bun test --isolate --coverage --coverage-reporter=text --coverage-reporter=lcov --coverage-dir=<tmp>` 实测，解析 `lcov.info` 按真实 `FNF`/`FNH` 与 `LF`/`LH` 加权校验全仓（≥ 95% / 95%）与每个顶层 `packages/<domain>/` 目录（`PACKAGE_DIRECTORY_COVERAGE_FLOOR`，≥ 95% / 95%），通过 `Bun.Transpiler` 跳过纯类型文件后拒绝任何零导入运行时生产文件（`collectZeroImportedRuntimeFiles`），并核对三语 README / 文档 / SVG 五元组与 LCOV 加权读数一致。
- **严格类型与语法规范**：
  - `tsconfig.json` 全面启用 `strict`、`noUncheckedIndexedAccess`、`noUnusedLocals` 与 `noUnusedParameters`。
  - 生产代码中严禁使用 `any`（测试代码豁免）；严禁随意使用原生 `Promise.all`（ESLint 规则拒绝），必须改用具备并发容错控制的 `Promise.allSettled`；JSX/TSX 片段必须显式使用 `react` 的 `<Fragment>`，禁止使用 `<>...</>` 简写。
- **类型导入独立声明**：
  - 生产代码、脚本与测试文件均强制使用独立的 `import type` 语法。ESLint 严格拦截混合导入（如 `import { value, type Shape }`）。
- **显式类型标注**：
  - 生产代码中的变量、函数参数与解构赋值必须显式标注类型（由 `@typescript-eslint/typedef` 把守），函数和回调必须显式标注返回值类型（由 `@typescript-eslint/explicit-function-return-type` 把守），均不依赖上下文推导。
  - 语法层面不支持标注的 `for...of` / `for...in` 循环变量自动豁免；初始化器已是全标注箭头函数的 `const` 同样豁免。
- **仓库约定自检（`check:conventions`）**：
  - **结构与链接校验**：检查源码行数、文件归位、Markdown 文档的本地相对链接与锚点有效性；核对文档中提及的目录文件清单与行内反引号仓库路径真实存在；校验可执行脚本的权限位与安装步骤编号的一致性。
  - **模块与架构隔离**：
    - **线程与环境变量边界**：核对常量与缓存归属（`packages/cache/<owner>/` 线程单宿主边界），按真实模块导入图核验 Worker 与 Telegram 能力隔离；`packages/` 与 `index.ts` 中读取 `process.env`、`Bun.env` 与 `import.meta.env`（含直接属性/下标访问、`globalThis` 形式及具名直接解构）仅允许在 `packages/consts/paths.ts` 与 `packages/consts/environment.ts` 中进行；全量基准父进程仅允许引入纯常量与类型。
    - **常量与前端隔离边界**：`consts/` 运行期仅依赖 `consts`（其它 `packages/` 模块仅限 `import type`），`packages/mini-app-frontend/consts/` 适用同一组规则且运行期仅依赖自身；`packages/mini-app-frontend/` 的 TS/TSX 模块说明符（含 `import type`）与 HTML/CSS 相对资源引用不得越出该目录，`packages/` 其余模块与 `index.ts` 不得引用前端（唯一例外为 `scripts/conventions/miniAppFrontend.ts` 的 `MINI_APP_FRONTEND_ENTRY_IMPORTS` 登记的服务端 HTML 入口，登记失效同样报错）。
    - **纯状态机与基础设施单向依赖**：`states/` 的直接与间接运行时依赖只能落在 `consts`、`libs`、`types` 与 `states`（按真实模块图追踪，无例外豁免）；`infra/` 运行期只能依赖 `cache`、`config`、`consts`、`database`、`infra`、`libs`、`states`、`types` 与 `users`（`INFRA_ALLOWED_PREFIXES` 许可表，`workers/diskIO/diagnosticSink.ts` 为唯一豁免），严禁反向依赖业务层。
    - **测试专用类型聚合入口禁令**：`packages/`、`index.ts` 与 `scripts/` 均不得引用仅供测试的类型聚合入口（`types/antiRaid`、`types/diskIO`、`types/miniApp` 及 `types`/`types/index`，覆盖静态 `import ... from`、重导出 `export ... from`、`import("...").T` 类型查询及动态 `import(...)`，见 `scripts/conventions/sourceRules.ts` 的 `collectTestOnlyTypeBarrelProblems`；`scripts/` 仅对解析落入 `packages/` 的相对路径生效），必须直接从所属领域类型模块导入。
  - **常量表约束**：
    - **不可变性断言**：导出正则常量及容器/属性内暴露的 `RegExp` 必须标注为 `Readonly<RegExp>`；带对象元素的导出常量表（只读正则与函数值除外）必须在 `test/consts/immutability.test.ts` 中有一行紧跟 `@ts-expect-error` 注释的访问，并经 TypeScript `TypeChecker` 精确解析至声明所属 `(sourceFile, VariableDeclaration)` 节点，防止跨模块同名遮蔽（`scripts/conventions/constImmutability.ts`）。
    - **字面量联合穷尽核验**：元素为字面量联合的导出数组表必须写成 `exhaustiveList<U>()([...])`（`packages/consts/exhaustiveList.ts`；前端用 `packages/mini-app-frontend/consts/exhaustiveList.ts`），`U` 与声明的元素类型一致、实参逐项写字符串或数字字面量，类型增删成员而表未同步时编译失败；有意只列子集的表按 `<相对路径>#<表名>` 登记在 `scripts/conventions/constExhaustiveLists.ts` 的 `PARTIAL_LITERAL_TABLES`，登记失效同样报错。
  - **运行时安全与 API 规范**：
    - `packages/workers/` 中的定时器（含直接调用及 `globalThis.setTimeout` / `globalThis.setInterval` 形式，`scripts/conventions/workerTimers.ts`）必须保留句柄并在同一函数 AST 作用域内、该调用之后且早于下一次覆写同一目标之前显式调用 `.unref()`；`packages/` 内禁止 `Object.freeze`。
    - 禁止用 `.keys().next()`、`.values().next()`、`.entries().next()` 取最早项，有界 FIFO / LRU 的最早项一律经 `libs/fifoMap.ts` 的 `FifoMap`（或继承它的 `LruCache`）取得。
    - Node 兼容模块与 `Buffer` 仅放行在白名单中登记的调用（未使用的登记同样报错）；统一使用 `Bun.argv` 读取命令行参数；`collectUndeclaredDependencyProblems` 对 `index.ts` 与 `packages/` 仅放行在根 `package.json` 的 `dependencies` 中声明的运行期裸导入包（`scripts/` 与 `test/` 放行 `dependencies` 与 `devDependencies`）。
    - `packages/` 下禁止直接访问 `console`——覆盖 `console.*`、`globalThis.console.*`、静态下标访问（如 `console["log"]`）、具名直接解构以及动态 `console[expr]` 下标访问（仅 `packages/workers/diskIOWorker.ts` 与 `packages/workers/diskIO/` 边界放行 `console.error`，且仅 `packages/infra/logger.ts` 放行动态 `console[expr]`）。
  - **门禁与指标对账**：
    - 静态检查 `index.ts`、`packages/` 与 `scripts/` 中顶层函数、类方法及 `*Params`/`*Options` 参数接口属性的 JSDoc（含 `@param` 与非 `void`/`never` 返回值的 `@returns`，见 `scripts/conventions/sourceRules.ts` 的 `collectFunctionJsDocProblems`）。
    - 静态检查 Telegram 消息清理例外、触发话题归属、属性访问形式的 `*.sendMessage(...)` 旁路、命令文本输出模块中 `sendMessageWithResult` 导入，以及 `collectTelegramMessageProblems` 中 `directBoundaries` 注册目标文件与边界函数的真实存在性；核对冷迁移脚本与 `package.json` 的 `migrate:*` 入口一一对应并拒绝未在 `ACTIVE_COLD_MIGRATION_EDGES` 登记的孤儿 `scripts/migrate*.ts` 与 `scripts/migrations/` 子目录；核对故障注入套件清单；比对三语文档与 `performance-result.json` 中的测试覆盖率和性能指标同源。
    - 注释中「`<模块>.ts` 的 `<符号>`」式的交叉引用必须指向现存符号：以 `./`、`../` 开头的路径按注释所在源文件的目录解析，目标文件或符号缺失都会报错；其余写法在能唯一确定目标文件时核对。
  - **测试断言规范**：测试用例中严禁将导入的大写常量直接与字面量常量进行比对，禁止直接在断言中硬编码与 `packages/consts` 相同的长字符串或中文提示文案片段（必须引用常量或模板辅助函数 `test/helpers/templateText.ts`）。特殊断言豁免必须在 `scripts/conventions/testAssertionFragments.ts` 中显式登记。
  - **测试替身复位**：两项门禁均通过 TypeScript checker 把替身解析到声明符号判定（用例中途仅清空调用记录的 `mockClear()` 不在判定范围内）：
    - **共享替身复位（`scripts/conventions/testMockReset.ts`）**：同一替身只要排过 `mockReturnValueOnce` / `mockResolvedValueOnce` / `mockRejectedValueOnce` / `mockImplementationOnce`，复位钩子中不得只调 `mockClear()`，必须调 `mockReset()` 再装回默认实现；模块/`describe` 级共享 `mock(...)`/`jest.fn(...)` 只要在用例内调用过 `*Once` 或持久改写（`mockImplementation`/`mockReturnValue`/`mockResolvedValue`/`mockRejectedValue`），必须在 `beforeEach`/`afterEach` 中调 `mockReset()`（持久改写另接受在 `beforeEach`/`afterEach` 中重装默认实现），支持链式 `.mock*()` 调用与按调用点区分局部每用例工厂。
    - **`spyOn` 作用域还原（`scripts/conventions/testSpyRestore.ts`）**：`test/` 下文件顶层、`describe` 一级语句、`beforeAll` / `beforeEach` 回调（含传递调用的 `test/` 辅助函数）以及 `test`/`it` 用例回调内针对共享/全局目标创建的 `spyOn`，必须按作用域还原：顶层与 `beforeAll` 认 `afterAll`（顶层另认同作用域同步位置），`beforeEach` 认 `afterEach` 或 `afterAll`，`test`/`it` 用例内仅认 `try/finally`（`spyOn` 与 `try` 之间不得插入 `await` 或 `expect(...)`）或 `afterEach`（含 `afterEach` 清理集合，不接受 `afterAll` 以防 `--randomize` 跨用例污染）。还原写法为 `mockRestore()`、`mock.restore()` 或 `jest.restoreAllMocks()`；被监听目标本身已是共享 mock 时只能用后两者。
  - **`mock.module` 导出键（`scripts/conventions/mockModuleExports.ts`）**：`test/` 下静态说明符的 `mock.module` 工厂对象字面量中，每个显式键都必须是目标模块（本地文件、第三方包或 `node:*` / `bun:*` 内建模块）的运行期值导出；以 CommonJS `export =` 声明的模块另接受 `default`。死键、纯类型导出与无法解析的目标模块报错；展开项、动态说明符与非对象字面量工厂不检查。

---

### 依赖冷却期

依赖安装严格执行 `bunfig.toml` 中配置的 `minimumReleaseAge` 发布冷却期：
- **紧急安全补丁豁免**：未满冷却期的紧急漏洞修复，仅允许将该单一包名加入 `install.minimumReleaseAgeExcludes`，完成安装后必须立即移除，禁止使用命令行参数 `--minimum-release-age` 全局绕过。
- **安全核验要求**：被豁免的包版本必须交叉核对至少两个独立的安全受害清单，校验 npm registry 的 `integrity` 哈希，排查安装脚本与持久化后门，并在提交记录中注明包名、CVE 编号及移除时间。
- **运行时版本锁定**：Bun 运行时及 `@types/bun` 严格固定为 `package.json` 声明的版本；`packageManager` 与 `install.sh` 共同锁定运行环境。
- **TypeScript 编译器**：`bun run typecheck` 以 `bun --check` 调用 Bun 内置的类型检查器；`bun check` 执行的是仓库的 `check` 脚本。ESLint 与约定检查工具通过 `package.json` 中别名为 `@typescript/typescript6` 的 `typescript` 使用 TypeScript 6 编译器 API。

---

### Bun 运行边界

- **执行模式**：项目在 `bunfig.toml` 中配置了 `run.bun = true`，所有依赖 CLI 的 Node shebang 脚本均由 Bun 直接运行。
- **图片编解码**：使用 Bun 原生 `Bun.Image` 进行图片转码处理（`packages/infra/image.ts`）：
  - JPEG 与 PNG 图片原样透传；WebP 与 GIF 转码为 PNG 并完整保留 Alpha 透明通道；GIF 提取首帧，动图 WebP 提取首个 `ANMF` 帧重封装为静态 WebP 后解码。
  - 单张图片解码像素上限为 `VISION_TRANSCODE_MAX_PIXELS`，超限在分配内存前立即拒绝；解码后长边超过 `VISION_TRANSCODE_MAX_EDGE` 的图片按原比例降采样至该上限以内（小图不放大）。编解码能力由 Bun 内置提供，不依赖 `node_modules` 中的外部原生 C/C++ 扩展。
- **原生文件 I/O 规范**：
  - **优先 Bun 原生 API**：文件读取、写入和删除优先使用 `Bun.write` 与 `Bun.file`；异步元数据读取用 `Bun.file().stat()`，普通文件存在判断用 `Bun.file().exists()`；原子写入（`atomicWriteText`）通过 `Bun.write(Bun.file(handle.fd), content)` 配合 `fsync` 与原子 `rename`。
  - **按需使用 `node:` 模块**：目录存在判断（`Bun.file().exists()` 对目录恒为 `false`）、允许目标缺失的删除（`force: true`，`Bun.file().delete()` 遇缺失文件会抛 `ENOENT`）、同步文件 I/O、目录遍历、路径操作与硬链接等 Bun 原生未覆盖的场景，统一按规范使用 `node:` 兼容模块。
  - **发行归档打包**：`scripts/build.ts` 的 `packReleaseArchive` 直接调用 Bun 原生 `Bun.Archive.write(..., { compress: "gzip" })` 生成 `.tar.gz`，不派生外部 `tar` 进程，并在遍历前及目录遍历期间经 `lstatSync` / `Dirent` 显式拒绝符号链接与非普通文件条目。
- **性能基准校准**：运行时版本升级后，所有性能基准数据必须在相同的 Bun 版本与提交修订上重新实测校准。

---

### 当前文档版本实测

`bun run test:coverage`：**8279 tests / 723 files / 690654 次 `expect()`**；全源码**函数覆盖率 97.35% / 行覆盖率 96.92%**。三语项目 README 的 Coverage 徽章展示行覆盖率。

---

## 测试隔离机制

所有测试必须通过 `bun run test`（底层调用 `bun test --isolate`）运行，享受全自动化隔离保护：

1. **测试文件上下文隔离**：Bun 为每个测试文件创建完全独立的全局对象，`mock.module` 与模块级全局变量绝不跨文件产生污染。
2. **专属临时数据根**：`test/preloadEnv.ts` 在加载任何业务代码之前，为当前测试进程创建两棵独立临时目录（`mkdtempSync`）：一棵赋给 `COPY_NINJIA_DATA_ROOT`，另一棵赋给 `TMPDIR`（承接用例与被测代码经 `os.tmpdir()` 创建的临时文件）。
   - 当 `/dev/shm` 为 tmpfs 且可用空间不少于 `TMPFS_MIN_AVAILABLE_BYTES`（定义于 `test/preloadEnv.ts`）时，两棵目录优先建在 `/dev/shm` 下；否则建在进程原有的 `os.tmpdir()` 下。
   - 所有文件 I/O 均严格局限于临时目录内，绝不触碰真实部署文件（`memory/`、`logs/`、`database/`、`bot.lock`）；测试结束后自动清理两棵目录并还原 `TMPDIR`。
3. **独立配置根目录**：自动将 `config_example/static/` 与 `config_example/dynamic/` 复制到临时目录的 `config/static/` 与 `config/dynamic/`，通过 `COPY_NINJIA_CONFIG_ROOT` 引导程序读取测试专用配置。占位密钥替换为安全的虚拟凭据，屏蔽 `g-auth.json`，并将 `cron.json` 初始化为空任务表。
4. **配置快照同步与空库初始化**：`test/preload.ts` 将测试副本中的 `agent.json`、`ad_detect.json`、`mood.json`、`stickers.json`、`cron.json`、机器人语气及内置人设一次性加载至测试环境的 holder 中，并在临时数据根创建带时区标记的空 SQLite 数据库，各功能 readiness 状态直接置为就绪。

### 关键测试套件分布

- **安装与升级测试**：`test/scripts/installStartup.test.ts` 与 `test/scripts/installMigration.test.ts` 验证安装脚本、新库初始化与完整启动流程，确保安装器在遇到非当前格式的配置、数据库或 `/wed` 成员文件时能提前拒绝并不修改数据。
- **冷迁移测试**：`test/scripts/migrateWedMemberWindow.test.ts` 验证仅接受 17.2.1 的 `memory/wed` 成员 ID 数组，按顺序保留最后 `WED_MEMBER_LIMIT` 个 ID 并以同一进入时间写成 `{ id, enteredAt }` 滑窗、产物通过生产启动校验，以及已迁移或非法来源、符号链接、既有输出目录的拒绝与源备份不变；`test/scripts/migrateAdPackBlacklists.test.ts` 验证仅接受 Schema v13 数据库与可选旧 4 键 `ad_detect.json`，升级至 Schema v14 并将双黑名单导入 `ad_pack_blacklists`、写出通过 `parseAdDetectConfig` 校验的 2 键配置、完成 `wal_checkpoint(TRUNCATE)` 与源备份不可变复核。
- **媒体与出站测试**：`test/aiChat/ai/mediaAdmission.test.ts`、`test/aiChat/ai/imageDescription.test.ts` 与 `test/infra/telegramWorkerCapabilities.test.ts` 验证多模态内容审查与 Telegram 双工出站闸门。
- **统一出站集成测试**：`test/infra/telegramOutboundIntegration.test.ts` 使用真实客户端初始化、出站调度器与发送车道，仅在最内层替换网络响应，验证主线程与各 Worker 之间的同群 FIFO、分类 429 退避重试、下载限流及停机排空。
- **安全与日志脱敏测试**：`test/infra/loggerSecurity.test.ts` 验证敏感凭据在各类异常展开下的脱敏完整性。

---

## 故障注入套件

`bun run test:fault-injection` 全面验证服务崩溃、异常中断与极端边界下的系统一致性（完整清单与受约束持久化/停机/Worker 生命周期边界分别定义于 [`scripts/conventions/faultInjectionRegistry.ts`](../../scripts/conventions/faultInjectionRegistry.ts) 的 `FAULT_INJECTION_TESTS`〔按字典序一行一个〕与 `FAULT_INJECTION_BOUNDARIES`，由 [`scripts/conventions/faultInjectionSuite.ts`](../../scripts/conventions/faultInjectionSuite.ts) 再导出并执行门禁核验）：
- **生命周期与恢复边界**：覆盖应用与 Worker 生命周期（含停机时间预算与总截止）、动态配置热重载（`app/configReload.ts`、`config/reload.ts`）、群锁定恢复、AI 回复容量与取消、凭据快照一致性、Telegram 出站与 429 重试车道（`infra/telegram/outboundRetryLane.ts`）及自毁消息的停机排空、群 teardown 清理。
- **数据持久化与一致性**：验证入群日志未确认镜像与处置回执、Anti-Raid 任务排空与验证接管/恢复（含 `workers/antiRaid/verificationAdopt.ts`）、双工 Worker 重建取消、SQLite 故障注入与启动/停机边界（`test/database/sqliteFaultInjection.test.ts`，覆盖事务原子回滚、schema 与迁移谱系检查、冷迁移、启动校验与停机残余写提交及 WAL checkpoint）、Mini App TOTP、配置原子落盘、服务启动回滚/握手/会话两阶段提交与服务重启边界（`test/mini-app-api-server/persistenceAndRestartFaults.test.ts`、`test/mini-app-api-server/totpStorageConcurrency.test.ts`、`test/mini-app-api-server/pageMaterializeAndHandshake.test.ts`、`test/mini-app-api-server/sessionHardening.test.ts`、`test/mini-app-api-server/sessionIvRotation.test.ts`、`test/mini-app-api-server/sessionLineageAndOrigin.test.ts`），以及 Disk I/O Worker 的原子写入故障恢复。
- **交互状态机稳定性**：包含 `test/workers/antiRaid/verificationWelcome.test.ts`（双工协议与临时提示自毁）以及 `/wed` 交互状态机（群容量上限 `STATE_MANAGED_CHAT_LIMIT`、排队取消、头像抓取与停机排空）。

---

## 热路径门禁

`bun run perf:hot-path-gate` 是 `bun run check` 集成门禁中的硬性关卡。测试按照 `packages/consts/performance.ts` 中的 `HOT_PATH_PROFILE_SCENARIOS` 场景，每个场景独立启动两个子进程重复运行 `HOT_PATH_PROFILE_REPEATS` 次：
- `steadyProfile`：在开启 `BUN_JSC_logGC=1` 的环境下，高精度测量核心循环中的 GC 暂停时间占比与 JIT 编译层级。
- `retained`：在无 profiler 侵入的干净环境下，测量真实的物理内存（RSS）峰值、堆内存（heapUsed）波峰以及 full-GC 触发后的残留内存。

`bun run check:conventions` 和热路径门禁都会核对 `package.json` 的 `packageManager`、当前 Bun 版本及完整构建修订与 `hotPathProfileGate.calibration.runtime` 一致。热路径门禁在启动测量子进程前执行此校验。

门禁子进程与全量基准、`perf:review`、`perf:disk-transport`、`perf:identity-database`、`perf:join-log` 的子进程统一经 `scripts/perf/childEnvironment.ts` 的 `perfChildEnvironment` 取环境：继承父进程环境并叠加隔离根等变量，再去掉 `BUN_INSPECTOR_ENVS` 列出的 Bun 调试器接入变量（例如 VS Code 终端注入的 `BUN_INSPECT_CONNECT_TO`），子进程只有主线程一个 JSC 堆。GC 日志里的 `starting` 握手必须恰好一行；出现多个堆时拒绝给出 GC 读数。

### 门禁指标与分档

- **GC 暂停占比预算**：依据可用 CPU 核心数自动分档计算（`HOT_PATH_GC_CPU_BUDGETS`）。单进程测量值若超过预算加 `HOT_PATH_GC_SOFT_OVERRUN_PERCENT` 百分点，直接判定门禁失败；仅轻微超出但未达硬上限时作为软上报提示。
- **硬性指标门禁**：考核 GC 暂停时间占比、RSS 采样峰值、进程物理内存峰值、堆增长率、full-GC 后堆/额外内存/对象存留数量，以及生产探针在预热阶段成功进入 DFG JIT。具体数值基线来自 [`performance-result.json`](../../performance-result.json) 中的 `calibration.limits`。
- **软性指标告警**：当场景的中位耗时超过 `calibration.medianNsPerOpReportThresholds` 阈值，或校准基线相较实测显著过松（`HOT_PATH_CALIBRATION_STALE_RATIO`）时，仅在 stderr 输出预警提示，不改变门禁退出码。
- **校准读数管理**：`calibration` 必须在低负载环境下人工重标并审阅提交；门禁平时只读。仅在附带 `--write-result` 时更新 `lastRun` 记录。

---

## 入群日志性能基准

`bun run perf:join-log` 的测试夹具规模完全对齐生产常量：单群单日容量线 `JOIN_LOG_MAX_USERS_PER_CHAT_DAY`、刷盘阈值 `FLUSH_MAX_ENTRIES` 以及追加批次大小 `JOIN_LOG_MAX_BUFFERED_ENTRIES`。针对快照（`snapshot`）、容量（`capacity`）与追加记账（`append-accounting`）三条核心路径，在独立子进程中交替对比基准版本与当前版本，校验数据校验和（checksum）并衡量吞吐量与堆内存波动。

---

## 身份数据库性能基准

`bun run perf:identity-database` 在独立临时数据根、由 `createIdentityBenchmarkConfigRoot`（`scripts/perf/identityDatabase/roots.ts`）创建的隔离配置副本（替换占位凭据，不直接暴露仓库 `config_example/`）与临时 SQLite 数据库中，端到端测量高频操作性能：主线程 LRU 读取、主线程写透链路（包含 Worker 通信、JSONB 事务与 ACK 回执）、数据库热连接读写以及冷连接读写。测试样本基数取自生产常量 `IDENTITY_READ_CACHE_MAX_ENTRIES` 与 `IDENTITY_WRITE_BATCH_MAX_ENTRIES`；各测试项在独立进程中采样，并在非计时阶段执行垃圾回收与数据校验。

---

## 专项场景与传输压力验证

`bun run perf:review` 用于对核心性能瓶颈进行深度复核，每项测试按 `FULL_SUITE_ROUNDS` 轮在独立子进程中执行；默认依次运行 `--hot-paths`、`--chains`、`--ai` 与 `--worker`：
- `--hot-paths`：覆盖发送者解析、消息滑动窗口、权限检查、AI 活跃窗口、入群待验证快照、流式有界响应及中间件流水线。
- `--ai`：测量 AI 回复准入门禁、出站发送性能、并发容量负载、Base64 编解码与 Opus 音频压缩。
- `--chains`：端到端压测完整业务链路，包括广告检测（`ad-detect-command`）、AI 闲聊（`ai-reply-command`）与定时语音（`cron-send-voice`）。
- `--worker`：通过真实的 Disk I/O Worker 压测批量事务写入、回执确认以及 Worker 崩溃重建后的快速恢复（受管群上限为 `STATE_MANAGED_CHAT_LIMIT`）。
- `--cooldown` / `--text`：冷却表操作与文本清洗专项基准（按需显式指定运行），在生产容量与时间窗口下验证命令冷却命中、续期与满载排队。
- `bun run perf:disk-transport`：在 mock Worker 环境下专门测量主线程内部业务传输通道的队列开销、ACK 吞吐与延迟，隔离磁盘 I/O 等待干扰。

---

## 全量性能基准

`bun run perf:full` 仅在发布新版本或明确接收到性能评测指令时运行，不设硬性失败阈值。基准分为六大分区，在独立子进程中按 `FULL_SUITE_ROUNDS` 轮默认轮数执行，并输出平均值、极值与变异系数报告：
1. **冷启动分区**：在预置 11 个持久化领域完整数据的真实夹具上（含白名单、黑名单、待踢 outbox、`ad_pack_blacklists`、`temporary_ad_bypass_entries`、`chat_states`、`chat_qa`、AI 记忆快照、入群日志、`/wed` 成员名册与 Mini App TOTP）测量服务冷启动与状态恢复耗时。
2. **生产热路径分区**：测量高频消息进入主干流水线并完成分发的核心耗时。
3. **端到端落盘链路**：测量主线程发出变更经由 Worker 到达磁盘并返回确认的完整链路时延，以及各类完整命令链路。
4. **SQLite 与主线程缓存**：评估 SQLite 数据库与主线程热 LRU 缓存之间的交互效率。
5. **容器与算法分区**：评估系统核心状态容器的插入、检索与高频算法运算开销。
6. **入群日志容量线**：在大规模入群日志堆积下的读写与处理性能。

所有基准测试数据均写入仓库根目录的 `performance/` 临时目录（运行结束后自动删除整棵目录）。添加 `--write-doc` 参数可同步更新三语 `11-performance.md` 文档与 `performance-result.json`。`--rounds <n>` 参数仅用于本地快速排查，非默认轮数的测试数据严禁提交至版本控制；`scripts/perf/fullSuite.ts` 的 `parseOptions` 在 `--write-doc` 与非默认 `--rounds`（不等于 `FULL_SUITE_ROUNDS`）同时传入时会直接抛错 fail-closed 拒绝运行。

---

## 提交流程

1. **分支管理**：全仓仅使用 `master` 与 `dev` 两个分支，禁止创建功能分支。所有开发与调试均在 `dev` 分支进行，严禁直接向 `master` 提交代码。
2. **提交前自检**：
   - 运行 `git diff --stat` 确认无多余的未跟踪文件或部署配置残留；
   - 运行 `git branch --show-current` 确保位于 `dev` 分支；
   - 运行 `bun run lint && bun run typecheck` 或执行完整的 `bun run check`。
3. **合入门禁要求**：合入 `master` 前必须确保 `bun run check` 全部通过；若代码改动涉及持久化格式、停机流程或 Worker 生命周期，必须单独执行并通过 `bun run test:fault-injection`。
4. **合入机制**：合入 `master` 统一采用 `git merge --squash` 方式，合并为单次清晰提交。
5. **提交信息规范**：提交信息必须详细涵盖改动内容与依据，使用规范的语义化前缀（如 `feat:`、`fix:`、`perf:`、`docs:` 等）；发布版本时使用 `release: <版本号>` 前缀。

### 同步 README 指标

仅在用户明确要求同步文档或指标时，依据本地确定性 LCOV 加权覆盖率门禁实测输出同步下列位置：
```bash
bun run check:coverage  # 实测确定性测试数/文件数/expect() 数与 LCOV 加权函数/行覆盖率，并直接打印最新五元组差异
```
- **三语 README 徽章**（Tests 与 Coverage 徽章数值）；
- **覆盖率矢量图**：`public/coverage_light.svg` 与 `public/coverage_dark.svg`；
- **三语 README 中的 `<img alt>` 说明文本**；
- **三语本文档中的「当前文档版本实测」段落**。

---

## 发布

发布新版本必须遵循完整的发布保障流程，产出携带跨平台原生二进制包的 GitHub Release：

1. **版本确定与门禁核验**：
   - 同步远端 Git tags，通过 `gh release list` 获取当前的 Latest Release；
   - 确定递增的语义化版本号，不带 `v` 前缀（格式为 `MAJOR.MINOR.PATCH`）；
   - 在 `dev` 分支完成开发并通过 `bun run check`，必要时运行 `bun run test:fault-injection`。
2. **更新性能基准读数**：
   - 停止本地服务进程及其他高负载任务，确保机器处于空闲状态；
   - 运行 `bun run perf:full -- --write-doc`，将三份语言的 `11-performance.md` 与 `performance-result.json` 同步至最新实测读数，并与代码变更一同提交到 `dev`。
3. **逐平台原生构建**：
   - 目标平台涵盖 `RELEASE_PLATFORMS` 声明的平台（`linux-x64`、`linux-arm64`、`linux-x64-musl`、`linux-arm64-musl`）；
   - 在各原生操作系统环境中，检出干净的对应提交并运行 `bun run release:build -- --version <tag>`；
   - 收集各平台生成的发行包与 `.sha256` 校验文件至同一汇总目录中。
4. **发行包完整性校验**：
   - 在干净的工作树下校验汇总目录中的所有二进制资产：
     ```bash
     bun run release:verify -- --version <tag> --platforms <逗号分隔的平台列表> --directory <汇总目录>
     ```
   - 脚本将逐一核对各包的 SHA-256 哈希、版本、目标架构、必需运行资源与冷迁移 CLI、严格受跟踪打包产物对应的精确归档条目白名单（拒绝任何白名单之外的文件、忽略文件、目录或符号链接）、依赖完整性以及是否存在泄露的 `.map` 或 `node_modules`。
5. **合入主干与打标签**：
   - 检查工作树差异，通过 `git merge --squash` 将 `dev` 合入 `master` 并提交，确保 Git tree 哈希与构建时一致；
   - 推送 `master` 分支，并在该提交上创建并推送附注式版本标签（annotated version tag）。
6. **创建 Release 并公开**：
   - 编写英文 Release 说明，明确 Highlights、Compatibility / Migration Notes 及测试覆盖率数据；
   - 运行发布脚本创建草稿、上传资产、下载复验并正式公开为 Latest：
     ```bash
     bun run release:publish -- --version <tag> --platforms <逗号分隔的平台列表> --notes-file <说明文件> --directory <汇总目录>
     ```
7. **对齐开发分支**：
   - 确认 Release 发布无误后，检查 `git diff dev master --quiet` 确认代码一致；
   - 在 `dev` 分支执行 `git reset --hard master`，并通过 `git push --force-with-lease origin dev` 强推对齐。

---

<div align="center">

[← 上一页：04 权威约束](04-invariants.md) · [📚 开发者文档首页](content-table.md) · [⬆️ 回到顶部](#05-开发流程与质量门禁) · [下一页：06 修改配方 →](06-modification-guide.md)

</div>
