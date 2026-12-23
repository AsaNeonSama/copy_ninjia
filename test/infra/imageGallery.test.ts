import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import * as realPath from "node:path";
import * as realBoundedBatch from "../../packages/libs/boundedSettledBatch";
import type {
  BoundedBatchExecution,
  BoundedBatchResult,
  RunBoundedSettledBatchOptions,
} from "../../packages/libs/boundedSettledBatch";
import {
  randomImageDirectoryCache,
  randomImageGalleryCache,
} from "../../packages/cache/main/hImage";
import {
  RANDOM_IMAGE_CONTENT_NAME_PATTERN,
  RANDOM_IMAGE_GALLERY_STAT_CONCURRENCY,
  RANDOM_IMAGE_MAX_BYTES,
} from "../../packages/consts/imageGallery";
import { ASSETS_CONFIG_PATH } from "../../packages/consts/paths";
import { RANDOM_H_IMAGE_DIR_FIELD } from "../../packages/consts/ui/assets";
import type { RandomImageLibrary, RandomImagePick, StoreRandomImageResult } from "../../packages/types/imageGallery";

// mock.module 会就地改写模块命名空间对象；真实实现在打桩前快照下来，默认完全透传。
const realPathSnapshot = { ...realPath };
const join: typeof realPath.join = realPathSnapshot.join;
let joinOverride: ((...paths: string[]) => string) | null = null;
mock.module("node:path", () => ({
  ...realPathSnapshot,
  join: (...paths: string[]): string =>
    joinOverride !== null ? joinOverride(...paths) : join(...paths),
}));

const realBoundedBatchSnapshot = { ...realBoundedBatch };
const realRunBoundedSettledBatch: typeof realBoundedBatch.runBoundedSettledBatch =
  realBoundedBatchSnapshot.runBoundedSettledBatch;
let batchHook: (<T, R>(
  options: RunBoundedSettledBatchOptions<T, R>
) => Promise<BoundedBatchResult<T, R>[]>) | null = null;
mock.module("../../packages/libs/boundedSettledBatch", () => ({
  ...realBoundedBatchSnapshot,
  runBoundedSettledBatch: <T, R>(
    options: RunBoundedSettledBatchOptions<T, R>
  ): Promise<BoundedBatchResult<T, R>[]> =>
    batchHook !== null ? batchHook(options) : realRunBoundedSettledBatch(options),
}));

const {
  adoptRandomImageDirectory,
  deleteRandomImageFile,
  inspectRandomImageDirectory,
  isRandomImageDirectory,
  listRandomImageGalleryEntries,
  pickRandomImage,
  readRandomImageLibrary,
  statRandomImageFile,
  storeRandomImage,
} = await import("../../packages/infra/imageGallery");
const { readOrLoadRandomImageGalleryCache } = await import("../../packages/infra/imageGallery/cache");

const roots: string[] = [];

function temporaryRoot(): string {
  const root: string = mkdtempSync(join(tmpdir(), "copy-ninjia-random-image-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  joinOverride = null;
  batchHook = null;
  randomImageDirectoryCache.current = null;
  randomImageGalleryCache.current = null;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** 检查并接管随机图库目录（等价于启动阶段的 `inspectRandomImageDirectory` + `adoptRandomImageDirectory`）。 */
async function prepareRandomImageDir(directory: string): Promise<void> {
  adoptRandomImageDirectory(directory, await inspectRandomImageDirectory(directory));
}

describe("inspectRandomImageDirectory / adoptRandomImageDirectory", () => {
  test("目录不存在时 inspectRandomImageDirectory 不创建目录、不改写缓存；adoptRandomImageDirectory 才建目录并填充两边缓存", async () => {
    const directory: string = join(temporaryRoot(), "nested", "images");
    const inspection = await inspectRandomImageDirectory(directory);
    expect(inspection).toEqual({
      directory,
      exists: false,
      names: [],
      galleryEntries: [],
    });
    expect(existsSync(directory)).toBeFalse();
    expect(randomImageDirectoryCache.current).toBeNull();
    expect(randomImageGalleryCache.current).toBeNull();

    adoptRandomImageDirectory(directory, inspection);
    expect((await Bun.file(directory).stat()).isDirectory()).toBe(true);
    expect(randomImageDirectoryCache.current?.directory).toBe(directory);
    expect(randomImageDirectoryCache.current?.names).toEqual([]);
    expect(randomImageGalleryCache.current?.directory).toBe(directory);
    expect(randomImageGalleryCache.current?.entries).toEqual([]);
  });

  test("已存在的目录与指向目录的符号链接在 inspect 时原样放行且不触碰缓存", async () => {
    const root: string = temporaryRoot();
    const real: string = join(root, "real");
    mkdirSync(real);
    const fileName: string = `${"a".repeat(64)}.png`;
    await Bun.write(join(real, fileName), "x");
    const link: string = join(root, "link");
    symlinkSync(real, link);

    const realInspection = await inspectRandomImageDirectory(real);
    const linkInspection = await inspectRandomImageDirectory(link);
    expect(realInspection.exists).toBeTrue();
    expect(realInspection.names).toEqual([fileName]);
    expect(linkInspection.exists).toBeTrue();
    expect(linkInspection.names).toEqual([fileName]);
    expect(randomImageDirectoryCache.current).toBeNull();
    expect(randomImageGalleryCache.current).toBeNull();

    await prepareRandomImageDir(real);
    await prepareRandomImageDir(link);
    expect(await Bun.file(join(real, fileName)).text()).toBe("x");
  });

  test("路径是文件时拒绝，诊断写明 assets.json、字段与解析后的路径", async () => {
    const file: string = join(temporaryRoot(), "images");
    await Bun.write(file, "not a directory");
    await expect(inspectRandomImageDirectory(file)).rejects.toThrow(
      `${ASSETS_CONFIG_PATH}: ${RANDOM_H_IMAGE_DIR_FIELD} must be an accessible existing or creatable directory (resolved to ${file}).`
    );
  });

  test("上级路径是文件时拒绝", async () => {
    const file: string = join(temporaryRoot(), "parent");
    await Bun.write(file, "x");
    await expect(inspectRandomImageDirectory(join(file, "images"))).rejects.toThrow(
      `${RANDOM_H_IMAGE_DIR_FIELD} must be an accessible existing or creatable directory`
    );
  });

  test("目录不存在且不可创建时拒绝（procfs 与只读上级目录，root 也一样）", async () => {
    await expect(inspectRandomImageDirectory("/proc/copy-ninjia-random-image-test/images")).rejects.toThrow(
      `${RANDOM_H_IMAGE_DIR_FIELD} must be an accessible existing or creatable directory`
    );
    const readOnlyParent: string = join(temporaryRoot(), "ro-parent");
    mkdirSync(readOnlyParent, { mode: 0o555 });
    try {
      await expect(inspectRandomImageDirectory(join(readOnlyParent, "images"))).rejects.toThrow(
        `${RANDOM_H_IMAGE_DIR_FIELD} must be an accessible existing or creatable directory`
      );
    } finally {
      chmodSync(readOnlyParent, 0o755);
    }
  });
});

/** 各格式的最小文件头；只用于嗅探，不是完整图片。 */
const JPEG: Uint8Array = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
const PNG: Uint8Array = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
const GIF: Uint8Array = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1]);

describe("readRandomImageLibrary", () => {
  test("张数口径同抽图候选：隐藏文件、收图临时文件、非白名单扩展名、子目录与符号链接都不算", async () => {
    const root: string = temporaryRoot();
    for (const name of ["a.jpg", "B.PNG", "c.webp", "d.jpeg", ".hidden.png", ".h_image-add-123.jpg", "notes.txt", "anim.gif", "target.png"]) {
      await Bun.write(join(root, name), "x");
    }
    mkdirSync(join(root, "sub.png"));
    symlinkSync(join(root, "target.png"), join(root, "link.png"));
    expect((await readRandomImageLibrary(root)).size).toBe(5);
    expect((await readRandomImageLibrary(temporaryRoot())).size).toBe(0);
  });

  test("张数口径与抽图候选一致，手工放进来的图照样计数", async () => {
    const root: string = temporaryRoot();
    await storeRandomImage(root, JPEG);
    await storeRandomImage(root, PNG);
    for (const name of ["manual.jpg", "0199ffff-ffff-7fff-bfff-ffffffffffff.png"]) await Bun.write(join(root, name), "x");

    const library: RandomImageLibrary = await readRandomImageLibrary(root);
    expect(library.size).toBe(4);
  });

  test("目录读取失败原样上抛", async () => {
    await expect(readRandomImageLibrary(join(temporaryRoot(), "missing"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("pickRandomImage", () => {
  test("目录缺失或不是目录时报 missingDirectory", async () => {
    const root: string = temporaryRoot();
    expect(await pickRandomImage(join(root, "absent"))).toEqual({ status: "missingDirectory" });
    await Bun.write(join(root, "file"), "x");
    expect(await pickRandomImage(join(root, "file"))).toEqual({ status: "missingDirectory" });
  });

  test("只认非隐藏普通文件与白名单扩展名，其余一律不是候选", async () => {
    const root: string = temporaryRoot();
    await Bun.write(join(root, ".hidden.png"), "x");
    await Bun.write(join(root, "notes.txt"), "x");
    await Bun.write(join(root, "anim.gif"), "x");
    mkdirSync(join(root, "sub.png"));
    await Bun.write(join(root, "target.png"), "x");
    symlinkSync(join(root, "target.png"), join(root, "link.png"));
    await Bun.file(join(root, "target.png")).delete();
    expect(await pickRandomImage(root)).toEqual({ status: "empty" });
  });

  test("扩展名不分大小写，返回原文件名、对应 MIME 与字节", async () => {
    const root: string = temporaryRoot();
    await Bun.write(join(root, "Photo.WEBP"), new Uint8Array([1, 2, 3]));
    const pick: RandomImagePick = await pickRandomImage(root);
    expect(pick).toEqual({
      status: "ok",
      bytes: new Uint8Array([1, 2, 3]),
      mimeType: "image/webp",
      fileName: "Photo.WEBP",
    });
  });

  test("按均匀随机下标选取候选", async () => {
    const root: string = temporaryRoot();
    for (const name of ["a.jpg", "b.jpeg", "c.png"]) await Bun.write(join(root, name), name);
    const random = spyOn(Math, "random");
    try {
      const picked: string[] = [];
      for (const value of [0, 0.5, 0.99]) {
        random.mockReturnValueOnce(value);
        const pick: RandomImagePick = await pickRandomImage(root);
        if (pick.status !== "ok") throw new Error(`unexpected ${pick.status}`);
        picked.push(new TextDecoder().decode(pick.bytes));
      }
      expect(new Set(picked).size).toBe(3);
    } finally {
      random.mockRestore();
    }
  });

  test("抽中的文件在读取前消失时从剩余候选重抽，抽完报 empty", async () => {
    const root: string = temporaryRoot();
    await Bun.write(join(root, "a.png"), "a");
    await Bun.write(join(root, "b.png"), "b");
    await readRandomImageLibrary(root);
    await Bun.file(join(root, "a.png")).delete();
    const random = spyOn(Math, "random").mockReturnValue(0);
    const realFile: typeof Bun.file = Bun.file;
    const gone: Error = Object.assign(new Error("gone"), { code: "ENOENT" });
    const file = spyOn(Bun, "file");
    try {
      const pick: RandomImagePick = await pickRandomImage(root);
      expect(pick).toMatchObject({ status: "ok", fileName: "b.png" });
      expect(randomImageDirectoryCache.current?.names).toEqual(["b.png"]);
      // 模拟 lstat 通过后、bytes() 读取前消失的并发竞态：仍应驱逐并判 empty。
      file.mockImplementation(((path: string) => path.endsWith("b.png")
        ? { bytes: async (): Promise<never> => { throw gone; } }
        : realFile(path)) as unknown as typeof Bun.file);
      expect(await pickRandomImage(root)).toEqual({ status: "empty" });
      expect(randomImageDirectoryCache.current?.names).toEqual([]);
    } finally {
      file.mockRestore();
      random.mockRestore();
    }
  });

  test("缓存中的普通文件被替换为符号链接或子目录时，pickRandomImage 不跟随软链，驱逐两边缓存并重抽", async () => {
    const root: string = temporaryRoot();
    const externalFile: string = join(temporaryRoot(), "secret.png");
    await Bun.write(externalFile, "external-secret");
    await prepareRandomImageDir(root);
    const first: string = await storeNew(root, PNG);
    const second: string = await storeNew(root, JPEG);
    const sorted: readonly string[] = [first, second].sort();
    const replaced: string = sorted[0]!;
    const remaining: string = sorted[1]!;

    await Bun.file(join(root, replaced)).delete();
    symlinkSync(externalFile, join(root, replaced));

    const random = spyOn(Math, "random").mockReturnValue(0);
    try {
      const pick: RandomImagePick = await pickRandomImage(root);
      expect(pick.status).toBe("ok");
      if (pick.status !== "ok") throw new Error(`unexpected ${pick.status}`);
      expect(pick.fileName).toBe(remaining);
      expect(randomImageDirectoryCache.current?.names).toEqual([remaining]);
      expect(galleryCacheNames()).toEqual([remaining]);

      // 最后一张也被换成目录：非普通文件应被驱逐并返回 empty。
      await Bun.file(join(root, remaining)).delete();
      mkdirSync(join(root, remaining));
      expect(await pickRandomImage(root)).toEqual({ status: "empty" });
      expect(randomImageDirectoryCache.current?.names).toEqual([]);
      expect(galleryCacheNames()).toEqual([]);
    } finally {
      random.mockRestore();
    }
  });

  test("抽中超限文件建立剩余候选列表后，再抽中已变为符号链接的候选仍驱逐缓存并重抽", async () => {
    const root: string = temporaryRoot();
    const externalFile: string = join(temporaryRoot(), "ext.png");
    await Bun.write(externalFile, "ext");
    await Bun.write(join(root, "a-huge.jpg"), new Uint8Array(RANDOM_IMAGE_MAX_BYTES + 1));
    await Bun.write(join(root, "b-link.png"), "orig");
    await Bun.write(join(root, "c-ok.png"), "ok");
    await readRandomImageLibrary(root);

    await Bun.file(join(root, "b-link.png")).delete();
    symlinkSync(externalFile, join(root, "b-link.png"));

    const random = spyOn(Math, "random").mockReturnValue(0);
    try {
      // 字典序为 ["a-huge.jpg", "b-link.png", "c-ok.png"]：先抽中超限的 a-huge.jpg 建立 candidates，
      // 再抽中已成软链的 b-link.png 并同步驱逐缓存与 candidates，最后命中 c-ok.png。
      const pick: RandomImagePick = await pickRandomImage(root);
      expect(pick.status).toBe("ok");
      if (pick.status !== "ok") throw new Error(`unexpected ${pick.status}`);
      expect(pick.fileName).toBe("c-ok.png");
      expect(new TextDecoder().decode(pick.bytes)).toBe("ok");
      expect(randomImageDirectoryCache.current?.names).toEqual(["a-huge.jpg", "c-ok.png"]);
    } finally {
      random.mockRestore();
    }
  });

  test("抽中超过上限的文件时从剩余候选重抽", async () => {
    const root: string = temporaryRoot();
    await Bun.write(join(root, "huge.jpg"), new Uint8Array(RANDOM_IMAGE_MAX_BYTES + 1));
    await Bun.write(join(root, "ok.png"), "ok");
    const order: readonly string[] = readdirSync(root).sort();
    const random = spyOn(Math, "random");
    try {
      // 先抽中超限的那张，剔除后剩余候选只有一项，下标恒为 0。
      random.mockReturnValueOnce(order.indexOf("huge.jpg") / order.length).mockReturnValue(0);
      const pick: RandomImagePick = await pickRandomImage(root);
      if (pick.status !== "ok") throw new Error(`unexpected ${pick.status}`);
      expect(pick.fileName).toBe("ok.png");
      expect(new TextDecoder().decode(pick.bytes)).toBe("ok");
    } finally {
      random.mockRestore();
    }
  });

  test("候选全部超过上限时报超限并点名最后抽中的那张，不读入内存", async () => {
    const root: string = temporaryRoot();
    await Bun.write(join(root, "huge.jpg"), new Uint8Array(RANDOM_IMAGE_MAX_BYTES + 1));
    const bytes = spyOn(Blob.prototype, "bytes");
    try {
      expect(await pickRandomImage(root)).toEqual({ status: "tooLarge", fileName: "huge.jpg" });
      expect(bytes).not.toHaveBeenCalled();
    } finally {
      bytes.mockRestore();
    }
  });
});

describe("收图写盘", () => {
  test("文件名是内容 SHA-256 加嗅探出的扩展名，不留临时文件，写入后能被抽中", async () => {
    const root: string = temporaryRoot();
    const jpeg: StoreRandomImageResult = await storeRandomImage(root, JPEG);
    const png: StoreRandomImageResult = await storeRandomImage(root, PNG);
    expect(jpeg).toEqual({ status: "stored", fileName: `${Bun.SHA256.hash(JPEG, "hex")}.jpg` });
    expect(png).toEqual({ status: "stored", fileName: `${Bun.SHA256.hash(PNG, "hex")}.png` });
    expect(readdirSync(root)).toHaveLength(2);
    for (const name of readdirSync(root)) {
      expect(RANDOM_IMAGE_CONTENT_NAME_PATTERN.test(name.slice(0, name.lastIndexOf(".")))).toBe(true);
    }
    expect(Array.from(await Bun.file(join(root, (jpeg as { fileName: string }).fileName)).bytes())).toEqual(Array.from(JPEG));
    expect((await pickRandomImage(root)).status).toBe("ok");
  });

  test("同一份内容再收一次报 existing，不重复写盘也不改动已有那份", async () => {
    const root: string = temporaryRoot();
    const first: StoreRandomImageResult = await storeRandomImage(root, JPEG);
    const stat = await Bun.file(join(root, (first as { fileName: string }).fileName)).stat();
    const second: StoreRandomImageResult = await storeRandomImage(root, JPEG);
    expect(second).toEqual({ status: "existing", fileName: (first as { fileName: string }).fileName });
    expect(readdirSync(root)).toEqual([(first as { fileName: string }).fileName]);
    expect((await Bun.file(join(root, (first as { fileName: string }).fileName)).stat()).mtimeMs).toBe(stat.mtimeMs);
  });

  test("不是 jpeg、png、webp 的字节不写入", async () => {
    const root: string = temporaryRoot();
    expect(await storeRandomImage(root, GIF)).toEqual({ status: "unsupportedFormat" });
    expect(readdirSync(root)).toEqual([]);
  });

  test("改名失败时删掉临时文件并原样上抛", async () => {
    const root: string = temporaryRoot();
    const target: string = `${Bun.SHA256.hash(JPEG, "hex")}.jpg`;
    const write: typeof Bun.write = Bun.write;
    const writeSpy = spyOn(Bun, "write").mockImplementation(
      (async (path: string, bytes: Uint8Array): Promise<number> => {
        const written: number = await write(path, bytes);
        mkdirSync(join(root, target));
        return written;
      }) as typeof Bun.write
    );
    try {
      await expect(storeRandomImage(root, JPEG)).rejects.toThrow("EISDIR");
      expect(readdirSync(root)).toEqual([target]);
    } finally {
      writeSpy.mockRestore();
    }
  });

  test("目录判定跟随符号链接，不存在或是文件都不算目录", async () => {
    const root: string = temporaryRoot();
    mkdirSync(join(root, "real"));
    symlinkSync(join(root, "real"), join(root, "link"));
    await Bun.write(join(root, "file.txt"), "x");
    expect(await isRandomImageDirectory(join(root, "link"))).toBe(true);
    expect(await isRandomImageDirectory(join(root, "file.txt"))).toBe(false);
    expect(await isRandomImageDirectory(join(root, "missing"))).toBe(false);
  });
});

test("专用图库拒绝非法名称、扩展名、子目录与文件链接，失败不改源", async () => {
  for (const name of ["ordinary.jpg", `${"a".repeat(63)}.png`, `${"A".repeat(64)}.jpg`, `${"a".repeat(64)}.gif`, ".DS_Store", ".h_image-add-interrupted.png"]) {
    const root: string = temporaryRoot();
    const path: string = join(root, name);
    await Bun.write(path, "preserve");
    await expect(inspectRandomImageDirectory(root)).rejects.toThrow(`${path}: ${RANDOM_H_IMAGE_DIR_FIELD}`);
    expect(await Bun.file(path).text()).toBe("preserve");
  }
  for (const link of [true, false]) {
    const root: string = temporaryRoot();
    const path: string = join(root, `${"a".repeat(64)}.png`);
    if (link) symlinkSync(join(root, "absent"), path);
    else mkdirSync(path);
    await expect(inspectRandomImageDirectory(root)).rejects.toThrow(path);
    expect(readdirSync(root)).toEqual([`${"a".repeat(64)}.png`]);
  }
});

test("专用图库启动检查命名而不重算内容，悬空目录根拒绝", async () => {
  const root: string = temporaryRoot();
  for (const extension of ["jpg", "jpeg", "png", "WEBP"]) await Bun.write(join(root, `${"a".repeat(64)}.${extension}`), "not read during validation");
  await prepareRandomImageDir(root);
  const link: string = join(temporaryRoot(), "dangling");
  symlinkSync(join(root, "absent"), link);
  await expect(inspectRandomImageDirectory(link)).rejects.toThrow(RANDOM_H_IMAGE_DIR_FIELD);
});

/**
 * 读取当前 Mini App 图库缓存的文件名顺序。
 * @returns 缓存项文件名列表；缓存为 null 时返回 null。
 */
function galleryCacheNames(): string[] | null {
  return randomImageGalleryCache.current?.entries.map((entry): string => entry.fileName) ?? null;
}

/**
 * 把文件的访问与修改时间设为指定秒级时间戳，固定排序所依据的 mtime。
 * @param path 文件路径。
 * @param seconds 秒级时间戳。
 */
function setMtime(path: string, seconds: number): void {
  utimesSync(path, seconds, seconds);
}

/**
 * 存入一张图并断言为新增，返回写入的文件名。
 * @param directory 图库目录。
 * @param bytes 图片字节。
 * @returns 新增文件名。
 */
async function storeNew(directory: string, bytes: Uint8Array): Promise<string> {
  const result: StoreRandomImageResult = await storeRandomImage(directory, bytes);
  if (result.status !== "stored") throw new Error(`expected stored, got ${result.status}`);
  return result.fileName;
}

describe("双缓存（字典序升序 vs 修改时间降序）与同步维护", () => {
  test("启动加载与懒加载：字典序缓存按文件名升序，图库缓存按修改时间降序、同修改时间按文件名升序", async () => {
    const root: string = temporaryRoot();
    const nameA: string = `${"a".repeat(64)}.png`;
    const nameB: string = `${"b".repeat(64)}.png`;
    const nameC: string = `${"c".repeat(64)}.png`;
    const nameD: string = `${"d".repeat(64)}.png`;
    for (const name of [nameA, nameB, nameC, nameD]) await Bun.write(join(root, name), "x");
    setMtime(join(root, nameC), 1_000);
    setMtime(join(root, nameA), 2_000);
    setMtime(join(root, nameD), 2_000);
    setMtime(join(root, nameB), 3_000);
    const expected: readonly string[] = [nameB, nameA, nameD, nameC];

    await prepareRandomImageDir(root);
    expect(randomImageDirectoryCache.current?.names).toEqual([nameA, nameB, nameC, nameD]);
    expect(galleryCacheNames()).toEqual([...expected]);
    expect((await listRandomImageGalleryEntries(root))?.map((entry): string => entry.fileName)).toEqual([...expected]);

    randomImageGalleryCache.current = null;
    expect((await listRandomImageGalleryEntries(root))?.map((entry): string => entry.fileName)).toEqual([...expected]);
  });

  test("storeRandomImage 新增时两边按各自顺序插入，重复入库不改变图库缓存位置", async () => {
    const root: string = temporaryRoot();
    await prepareRandomImageDir(root);
    expect(randomImageDirectoryCache.current?.names).toEqual([]);
    expect(galleryCacheNames()).toEqual([]);

    const first: string = await storeNew(root, PNG);
    const second: string = await storeNew(root, JPEG);
    expect(randomImageDirectoryCache.current?.names).toEqual([first, second].sort());
    // 后入库的修改时间不早于先入库的，且同修改时间时新写入项排在前面
    expect(galleryCacheNames()).toEqual([second, first]);

    expect(await storeRandomImage(root, PNG)).toEqual({ status: "existing", fileName: first });
    expect(galleryCacheNames()).toEqual([second, first]);
  });

  test("existing 路径按真实修改时间补入缓存外的已有文件，同修改时间时排在已有项之前", async () => {
    const root: string = temporaryRoot();
    await prepareRandomImageDir(root);
    const png: string = await storeNew(root, PNG);
    const jpeg: string = await storeNew(root, JPEG);

    setMtime(join(root, jpeg), 2_000);
    setMtime(join(root, png), 1_000);
    await prepareRandomImageDir(root);
    expect(galleryCacheNames()).toEqual([jpeg, png]);
    randomImageGalleryCache.current!.entries.splice(0, 1);
    await storeRandomImage(root, JPEG);
    expect(galleryCacheNames()).toEqual([jpeg, png]);

    setMtime(join(root, jpeg), 1_000);
    await prepareRandomImageDir(root);
    const [earlierName, laterName]: string[] = [png, jpeg].sort();
    expect(galleryCacheNames()).toEqual([earlierName!, laterName!]);
    randomImageGalleryCache.current!.entries.splice(1, 1);
    await storeRandomImage(root, laterName === png ? PNG : JPEG);
    expect(galleryCacheNames()).toEqual([laterName!, earlierName!]);
  });

  test("statRandomImageFile、deleteRandomImageFile 与 pickRandomImage 探测到文件消失或删除时同步剔除两边缓存", async () => {
    const root: string = temporaryRoot();
    await prepareRandomImageDir(root);
    const png: string = await storeNew(root, PNG);
    const jpeg: string = await storeNew(root, JPEG);

    await Bun.file(join(root, png)).delete();
    expect(await statRandomImageFile(root, png)).toBeNull();
    expect(randomImageDirectoryCache.current?.names).toEqual([jpeg]);
    expect(galleryCacheNames()).toEqual([jpeg]);

    expect(await deleteRandomImageFile(root, jpeg)).toBe(true);
    expect(randomImageDirectoryCache.current?.names).toEqual([]);
    expect(galleryCacheNames()).toEqual([]);

    const again: string = await storeNew(root, PNG);
    await Bun.file(join(root, again)).delete();
    expect(await pickRandomImage(root)).toEqual({ status: "empty" });
    expect(randomImageDirectoryCache.current?.names).toEqual([]);
    expect(galleryCacheNames()).toEqual([]);
  });

  test("目录被删除后 isRandomImageDirectory 将两边缓存置回 null", async () => {
    const root: string = temporaryRoot();
    await prepareRandomImageDir(root);
    await storeNew(root, JPEG);
    rmSync(root, { recursive: true, force: true });
    expect(await isRandomImageDirectory(root)).toBe(false);
    expect(randomImageDirectoryCache.current).toBeNull();
    expect(randomImageGalleryCache.current).toBeNull();
  });

  test("目标被替换为符号链接时 storeRandomImage 从两边缓存剔除；图库缓存为 null 时只维护字典序缓存", async () => {
    const root: string = temporaryRoot();
    await prepareRandomImageDir(root);
    const png: string = await storeNew(root, PNG);
    const jpeg: string = await storeNew(root, JPEG);
    const externalFile: string = join(temporaryRoot(), "ext.jpg");
    await Bun.write(externalFile, JPEG);
    await Bun.file(join(root, jpeg)).delete();
    symlinkSync(externalFile, join(root, jpeg));

    await expect(storeRandomImage(root, JPEG)).rejects.toThrow("non-regular file");
    expect(randomImageDirectoryCache.current?.names).toEqual([png]);
    expect(galleryCacheNames()).toEqual([png]);
    expect(await Bun.file(externalFile).bytes()).toEqual(new Uint8Array(JPEG));

    randomImageGalleryCache.current = null;
    await expect(storeRandomImage(root, JPEG)).rejects.toThrow("non-regular file");
    expect(randomImageDirectoryCache.current?.names).toEqual([png]);
    expect(randomImageGalleryCache.current).toBeNull();
  });
});

describe("readOrLoadRandomImageGalleryCache 有界并发 lstat、并发消失跳过与多错误保序", () => {
  test("超过并发上限的目录冷加载受 RANDOM_IMAGE_GALLERY_STAT_CONCURRENCY 约束且结果按 mtimeMs 降序与文件名升序确定排序", async () => {
    const root: string = temporaryRoot();
    const total: number = RANDOM_IMAGE_GALLERY_STAT_CONCURRENCY + 8;
    const expectedEntries: { fileName: string; mtimeSec: number }[] = [];
    for (let index: number = 0; index < total; index++) {
      const fileName: string = `${String(index).padStart(4, "0")}.png`;
      const mtimeSec: number = 10_000 + (index % 5) * 100;
      await Bun.write(join(root, fileName), "img");
      setMtime(join(root, fileName), mtimeSec);
      expectedEntries.push({ fileName, mtimeSec });
    }
    expectedEntries.sort((left, right): number =>
      left.mtimeSec !== right.mtimeSec
        ? right.mtimeSec - left.mtimeSec
        : left.fileName.localeCompare(right.fileName)
    );

    let observedMaxConcurrent: number = 0;
    let inFlight: number = 0;
    let peakInFlight: number = 0;
    batchHook = <T, R>(options: RunBoundedSettledBatchOptions<T, R>): Promise<BoundedBatchResult<T, R>[]> => {
      observedMaxConcurrent = options.maxConcurrent;
      return realRunBoundedSettledBatch({
        ...options,
        execute: async (execution: BoundedBatchExecution<T>): Promise<R> => {
          inFlight += 1;
          if (inFlight > peakInFlight) peakInFlight = inFlight;
          try {
            await Bun.sleep(1);
            return await options.execute(execution);
          } finally {
            inFlight -= 1;
          }
        },
      });
    };

    const cache = await readOrLoadRandomImageGalleryCache(root);
    expect(observedMaxConcurrent).toBe(RANDOM_IMAGE_GALLERY_STAT_CONCURRENCY);
    expect(peakInFlight).toBeGreaterThan(1);
    expect(peakInFlight).toBeLessThanOrEqual(RANDOM_IMAGE_GALLERY_STAT_CONCURRENCY);
    expect(cache.entries.map((entry): string => entry.fileName)).toEqual(
      expectedEntries.map((entry): string => entry.fileName)
    );
  });

  test("并发 lstat 期间遇到消失（ENOENT/ENOTDIR）及替换为符号链接或子目录的项自动跳过，其余项保持确定性排序", async () => {
    const root: string = temporaryRoot();
    const helperRoot: string = temporaryRoot();
    const notDirFile: string = join(helperRoot, "regular-file");
    const externalTarget: string = join(helperRoot, "external.png");
    await Bun.write(notDirFile, "x");
    await Bun.write(externalTarget, "x");

    const keepOld: string = "01-old.png";
    const keepNewA: string = "02-new-a.png";
    const keepNewB: string = "03-new-b.png";
    const vanishEnoent: string = "04-vanish-enoent.png";
    const vanishEnotdir: string = "05-vanish-enotdir.png";
    const replacedSymlink: string = "06-replaced-symlink.png";
    const replacedDir: string = "07-replaced-dir.png";
    for (const name of [keepOld, keepNewA, keepNewB, vanishEnoent, vanishEnotdir, replacedSymlink, replacedDir]) {
      await Bun.write(join(root, name), "img");
    }
    setMtime(join(root, keepOld), 1_000);
    setMtime(join(root, keepNewA), 2_000);
    setMtime(join(root, keepNewB), 2_000);

    joinOverride = (...paths: string[]): string => {
      if (paths.length === 2 && paths[0] === root && paths[1] === vanishEnotdir) {
        return join(notDirFile, "child");
      }
      return join(...paths);
    };
    batchHook = <T, R>(options: RunBoundedSettledBatchOptions<T, R>): Promise<BoundedBatchResult<T, R>[]> =>
      realRunBoundedSettledBatch({
        ...options,
        execute: async (execution: BoundedBatchExecution<T>): Promise<R> => {
          const itemName: string = String(execution.item);
          if (itemName === vanishEnoent) {
            await Bun.file(join(root, vanishEnoent)).delete();
          } else if (itemName === replacedSymlink) {
            await Bun.file(join(root, replacedSymlink)).delete();
            symlinkSync(externalTarget, join(root, replacedSymlink));
          } else if (itemName === replacedDir) {
            await Bun.file(join(root, replacedDir)).delete();
            mkdirSync(join(root, replacedDir));
          }
          return options.execute(execution);
        },
      });

    const cache = await readOrLoadRandomImageGalleryCache(root);
    expect(cache.entries.map((entry): string => entry.fileName)).toEqual([
      keepNewA,
      keepNewB,
      keepOld,
    ]);
  });

  test("并发 lstat 出现多个非消失类错误且靠后下标先失败时，严格按下标顺序抛出首个非消失类错误且不写缓存", async () => {
    const root: string = temporaryRoot();
    const faultRoot: string = temporaryRoot();
    const loopA: string = join(faultRoot, "loop-a");
    const loopB: string = join(faultRoot, "loop-b");
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    const eloopPath: string = join(loopA, "entry");
    const nameTooLongPath: string = join(faultRoot, "a".repeat(5_000));

    for (const name of ["a.png", "b.png", "c.png", "d.png", "e.png"]) {
      await Bun.write(join(root, name), "img");
    }

    for (const [firstCode, firstFaultPath, secondFaultPath] of [
      ["ELOOP", eloopPath, nameTooLongPath],
      ["ENAMETOOLONG", nameTooLongPath, eloopPath],
    ] as const) {
      randomImageGalleryCache.current = null;
      let earlierItem: string = "";
      let vanishedItem: string = "";
      let laterItem: string = "";
      const laterFailed = Promise.withResolvers<void>();

      joinOverride = (...paths: string[]): string => {
        if (paths.length === 2 && paths[0] === root) {
          if (paths[1] === earlierItem) return firstFaultPath;
          if (paths[1] === laterItem) return secondFaultPath;
        }
        return join(...paths);
      };
      batchHook = <T, R>(options: RunBoundedSettledBatchOptions<T, R>): Promise<BoundedBatchResult<T, R>[]> => {
        const names: readonly string[] = options.items as readonly string[];
        expect(names.length).toBeGreaterThanOrEqual(4);
        // 靠前的消失项（索引 0）跳过，索引 1 与索引 3 均抛非消失类错误，但强制索引 3 先失败。
        vanishedItem = names[0]!;
        earlierItem = names[1]!;
        laterItem = names[3]!;
        return realRunBoundedSettledBatch({
          ...options,
          execute: async (execution: BoundedBatchExecution<T>): Promise<R> => {
            const itemName: string = String(execution.item);
            if (itemName === vanishedItem) {
              await Bun.file(join(root, vanishedItem)).delete();
            }
            if (itemName === earlierItem) {
              await laterFailed.promise;
            }
            try {
              return await options.execute(execution);
            } finally {
              if (itemName === laterItem) laterFailed.resolve();
            }
          },
        });
      };

      try {
        await expect(readOrLoadRandomImageGalleryCache(root)).rejects.toMatchObject({ code: firstCode });
        expect(randomImageGalleryCache.current).toBeNull();
      } finally {
        laterFailed.resolve();
        // 补回被删的 vanishedItem 以供第二轮双向验证复用目录。
        if (vanishedItem.length > 0 && !existsSync(join(root, vanishedItem))) {
          await Bun.write(join(root, vanishedItem), "img");
        }
      }
    }
  });

  test("operations 透传非消失类文件系统错误并妥善处理列表目录消失与删除 TOCTOU 消失竞态", async () => {
    const root: string = temporaryRoot();
    const faultRoot: string = temporaryRoot();
    const loopA: string = join(faultRoot, "loop-a");
    const loopB: string = join(faultRoot, "loop-b");
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    const eloopPath: string = join(loopA, "entry");

    // 1. pickRandomImage：读取目录失败为非 ENOENT/ENOTDIR（ELOOP）时原样上抛。
    await expect(pickRandomImage(loopA)).rejects.toMatchObject({ code: "ELOOP" });

    // 2. pickRandomImage / statRandomImageFile / listRandomImageGalleryEntries：lstat 报非消失类错误（ELOOP）时原样上抛。
    const fileName: string = `${"a".repeat(64)}.png`;
    await Bun.write(join(root, fileName), "img");
    await prepareRandomImageDir(root);
    joinOverride = (...paths: string[]): string =>
      paths.length === 2 && paths[0] === root && paths[1] === fileName ? eloopPath : join(...paths);
    await expect(pickRandomImage(root)).rejects.toMatchObject({ code: "ELOOP" });
    await expect(statRandomImageFile(root, fileName)).rejects.toMatchObject({ code: "ELOOP" });
    randomImageGalleryCache.current = null;
    await expect(listRandomImageGalleryEntries(root)).rejects.toMatchObject({ code: "ELOOP" });
    joinOverride = null;

    // 2.5 statRandomImageFile：目标变为非普通文件（目录或符号链接）时移除缓存并返回 null。
    await Bun.file(join(root, fileName)).delete();
    mkdirSync(join(root, fileName));
    expect(await statRandomImageFile(root, fileName)).toBeNull();
    expect(randomImageDirectoryCache.current?.names).toEqual([]);
    rmSync(join(root, fileName), { recursive: true, force: true });
    await Bun.write(join(root, fileName), "img");

    // 3. listRandomImageGalleryEntries：isRandomImageDirectory 通过后目录在加载画廊缓存前消失，清缓存并返回 null。
    const vanishedDir: string = join(faultRoot, "vanished-dir");
    const realBunFile: typeof Bun.file = Bun.file;
    const fileSpy = spyOn(Bun, "file").mockImplementation(((path: unknown, options?: unknown): Bun.BunFile => {
      if (path === vanishedDir) {
        return {
          stat: async (): Promise<{ isDirectory: () => boolean }> => ({ isDirectory: (): boolean => true }),
        } as unknown as Bun.BunFile;
      }
      return realBunFile(path as string, options as never);
    }) as typeof Bun.file);
    try {
      expect(await listRandomImageGalleryEntries(vanishedDir)).toBeNull();
    } finally {
      fileSpy.mockRestore();
    }

    // 4. deleteRandomImageFile：stat 通过后文件在 delete 前被并发删除（TOCTOU ENOENT）时清缓存并返回 false。
    await prepareRandomImageDir(root);
    const targetPath: string = join(root, fileName);
    const toctouSpy = spyOn(Bun, "file").mockImplementation(((path: unknown, options?: unknown): Bun.BunFile => {
      const file: Bun.BunFile = realBunFile(path as string, options as never);
      if (path !== targetPath) return file;
      return {
        delete: async (): Promise<void> => {
          await file.delete();
          await file.delete();
        },
      } as unknown as Bun.BunFile;
    }) as typeof Bun.file);
    try {
      expect(await deleteRandomImageFile(root, fileName)).toBeFalse();
      expect(randomImageDirectoryCache.current?.names).toEqual([]);
      expect(await listRandomImageGalleryEntries(root)).toEqual([]);
    } finally {
      toctouSpy.mockRestore();
    }

    // 5. deleteRandomImageFile：delete 遇到非消失类 I/O 错误时原样上抛。
    await Bun.write(targetPath, "img");
    await prepareRandomImageDir(root);
    const ioErrorSpy = spyOn(Bun, "file").mockImplementation(((path: unknown, options?: unknown): Bun.BunFile => {
      if (path === targetPath) {
        return {
          delete: async (): Promise<void> => {
            throw Object.assign(new Error("delete denied"), { code: "EACCES" });
          },
        } as unknown as Bun.BunFile;
      }
      return realBunFile(path as string, options as never);
    }) as typeof Bun.file);
    try {
      await expect(deleteRandomImageFile(root, fileName)).rejects.toMatchObject({ code: "EACCES" });
    } finally {
      ioErrorSpy.mockRestore();
    }
  });
});
