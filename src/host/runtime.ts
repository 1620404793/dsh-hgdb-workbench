import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { checkArtifact, downloadArtifact, type Artifact } from "./download.ts";

export interface RuntimeLock {
  schemaVersion: 1;
  version: string;
  platforms: string[];
  service: Artifact;
}
export interface RuntimePaths {
  jarPath: string;
  jarSha256: string;
  seatunnelHome?: string;
}

export async function loadRuntimeLock(): Promise<RuntimeLock | undefined> {
  try {
    const lock = JSON.parse(
      await readFile(new URL("./runtime.lock.json", import.meta.url), "utf8"),
    ) as RuntimeLock;
    if (
      lock.schemaVersion !== 1 ||
      !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/u.test(lock.version) ||
      !Array.isArray(lock.platforms) ||
      !lock.platforms.length
    )
      throw new Error("运行时锁定清单无效");
    checkArtifact(lock.service);
    return lock;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function hash(path: string): Promise<string> {
  if (!(await lstat(path)).isFile()) throw new Error("运行时制品不是普通文件");
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest("hex");
}

function targetDir(root: string, lock: RuntimeLock): string {
  return join(root, `${lock.version}-${lock.service.sha256}`);
}

async function verify(root: string, lock: RuntimeLock): Promise<RuntimePaths> {
  const jarPath = join(root, "hgdb-service.jar");
  if ((await hash(jarPath)) !== lock.service.sha256)
    throw new Error("Java 服务 SHA256 不匹配");
  if ((await lstat(jarPath)).size !== lock.service.bytes)
    throw new Error("Java 服务大小不匹配");
  if (!(await lstat(root)).isDirectory()) throw new Error("运行时目录无效");
  return { jarPath, jarSha256: lock.service.sha256 };
}

export async function resolveRuntime(
  root: string,
  lock: RuntimeLock,
): Promise<RuntimePaths | undefined> {
  try {
    return await verify(targetDir(root, lock), lock);
  } catch {
    return undefined;
  }
}

export async function provisionRuntime(options: {
  root: string;
  lock: RuntimeLock;
  platform: string;
  signal?: AbortSignal;
  progress?: (message: string) => void;
}): Promise<RuntimePaths> {
  const { root, lock, platform, signal, progress } = options;
  if (!lock.platforms.includes(platform))
    throw new Error("当前系统或 CPU 不受支持");
  const existing = await resolveRuntime(root, lock);
  if (existing) return existing;
  await mkdir(root, { recursive: true, mode: 0o700 });
  const target = targetDir(root, lock);
  const staging = join(root, `.install-${randomUUID()}`);
  await mkdir(staging, { mode: 0o700 });
  try {
    progress?.("正在下载 Java 服务");
    await downloadArtifact(
      lock.service,
      join(staging, "hgdb-service.jar"),
      signal,
    );
    await verify(staging, lock);
    signal?.throwIfAborted();
    try {
      await rename(staging, target);
    } catch (error) {
      const concurrent = await resolveRuntime(root, lock);
      if (concurrent) return concurrent;
      throw new Error(
        "运行时缓存目录已存在但校验失败，请清理该版本缓存后重试",
        { cause: error },
      );
    }
    return await verify(target, lock);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
