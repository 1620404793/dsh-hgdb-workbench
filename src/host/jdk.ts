import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  access,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { downloadArtifact } from "./download.ts";

const run = promisify(execFile);

/** The JDK build this service is contracted to run on, loaded from contracts/jdk.lock.json. */
export interface JdkContract {
  vendor: string;
  version: string;
  implementorVersion: string;
  javaMajor: number;
  baseUrl: string;
  platforms: Record<string, JdkPlatformArtifact>;
}

export interface JdkPlatformArtifact {
  file: string;
  bytes: number;
  sha256: string;
  archive: "tar.gz" | "zip";
  homePrefix: string;
  javaRelativePath: string;
}

/** Where a resolved java binary came from; shown in the workspace so operators know what runs. */
export type JdkSource =
  | "OVERRIDE"
  | "BUNDLED"
  | "MANAGED"
  | "CHECKOUT"
  | "SYSTEM";

export interface ResolvedJdk {
  javaBin: string;
  home: string;
  source: JdkSource;
  version: string;
  /** True when the resolved runtime matches the contracted build exactly. */
  exact: boolean;
}

/**
 * Loads the JDK contract. The build copies contracts/jdk.lock.json next to the
 * host bundle, so an installed plugin and a dev checkout read the same document.
 */
export async function loadContract(): Promise<JdkContract> {
  const candidates = [
    new URL("./jdk.lock.json", import.meta.url),
    new URL("../../contracts/jdk.lock.json", import.meta.url),
    new URL("../../../contracts/jdk.lock.json", import.meta.url),
  ];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(
        await readFile(candidate, "utf8"),
      ) as JdkContract;
      if (parsed.implementorVersion && parsed.platforms) return parsed;
    } catch {
      // Try the next location; a missing copy is not fatal until all fail.
    }
  }
  throw new Error(
    "未找到 JDK 锁定清单 contracts/jdk.lock.json，插件安装不完整，请重新安装",
  );
}

/** Raised when no usable runtime exists and the caller must provision one first. */
export class JdkMissingError extends Error {
  readonly platformKey: string;
  readonly contract: JdkContract;

  constructor(message: string, platformKey: string, contract: JdkContract) {
    super(message);
    this.name = "JdkMissingError";
    // Assigned explicitly rather than via parameter properties, which Node's
    // type-stripping cannot run without a transpiler.
    this.platformKey = platformKey;
    this.contract = contract;
  }
}

/**
 * Maps Node's platform/arch onto a lock-file key.
 * Node reports 64-bit Windows and Linux as x64; macOS on Apple silicon as arm64.
 */
export function platformKey(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | undefined {
  if (arch !== "x64" && arch !== "arm64") return undefined;
  if (platform === "darwin") return `darwin-${arch}`;
  if (platform === "linux") return `linux-${arch}`;
  if (platform === "win32") return arch === "x64" ? "win32-x64" : undefined;
  return undefined;
}

/** Reads IMPLEMENTOR_VERSION out of a JDK's release file. */
async function readRelease(home: string): Promise<string | undefined> {
  try {
    const text = await readFile(join(home, "release"), "utf8");
    const match = /^IMPLEMENTOR_VERSION="([^"]+)"/mu.exec(text);
    return match?.[1] ?? /^JAVA_VERSION="([^"]+)"/mu.exec(text)?.[1];
  } catch {
    return undefined;
  }
}

/**
 * Resolves a JDK home directory into a runnable java binary and verifies it is
 * the contracted build. A mismatched build is rejected rather than silently used:
 * the service depends on Java 17 and the locked Corretto patch level.
 */
export async function inspectHome(
  home: string,
  contract: JdkContract,
  source: JdkSource,
  javaRelativePath = process.platform === "win32" ? "bin/java.exe" : "bin/java",
): Promise<ResolvedJdk | undefined> {
  const javaBin = join(home, javaRelativePath);
  try {
    await access(javaBin);
  } catch {
    return undefined;
  }
  const version = await readRelease(home);
  if (!version) return undefined;
  try {
    const result = await run(
      javaBin,
      ["-XshowSettings:properties", "-version"],
      { timeout: 10000 },
    );
    const settings = result.stdout + result.stderr;
    const major = /java\.version = (\d+)/u.exec(settings)?.[1];
    const architecture = /os\.arch = (\S+)/u.exec(settings)?.[1];
    const expectedArchitecture =
      process.arch === "arm64"
        ? ["aarch64", "arm64"]
        : ["amd64", "x86_64", "x64"];
    if (
      Number(major) !== contract.javaMajor ||
      !architecture ||
      !expectedArchitecture.includes(architecture)
    )
      return undefined;
  } catch {
    return undefined;
  }
  return {
    javaBin,
    home,
    source,
    version,
    exact: version === contract.implementorVersion,
  };
}

/**
 * Resolves the runtime without downloading anything. Search order matters:
 * an explicit override wins, then the shared managed cache, then a developer
 * checkout's .runtime, and only then a system JDK.
 */
export async function resolveJdk(options: {
  contract: JdkContract;
  managedDir: string;
  checkoutDir?: string;
  overrideJavaBin?: string;
}): Promise<ResolvedJdk | undefined> {
  const { contract, managedDir, checkoutDir, overrideJavaBin } = options;
  if (overrideJavaBin) {
    try {
      await access(overrideJavaBin);
      const rel = overrideJavaBin.toLowerCase().endsWith("java.exe")
        ? "bin/java.exe"
        : "bin/java";
      const home = dirname(dirname(overrideJavaBin));
      return await inspectHome(home, contract, "OVERRIDE", rel);
    } catch {
      return undefined;
    }
  }
  for (const relative of ["../runtime/jdk/", "../../runtime/jdk/"]) {
    const bundled = fileURLToPath(new URL(relative, import.meta.url));
    const resolved = await inspectHome(
      bundled,
      contract,
      "BUNDLED",
      process.platform === "win32" ? "bin/java.exe" : "bin/java",
    );
    if (resolved?.exact) return resolved;
  }
  const artifact = contract.platforms[platformKey() ?? ""];
  const layouts = [
    join(managedDir, platformKey() ?? "unsupported", contract.version),
    join(managedDir, contract.version),
  ];
  for (const base of layouts) {
    const candidate = artifact?.homePrefix
      ? join(base, artifact.homePrefix)
      : base;
    const found = await inspectHome(
      candidate,
      contract,
      "MANAGED",
      artifact?.javaRelativePath,
    );
    if (found) return found;
    // Some archives unpack without the extra home directory level.
    const flat = await inspectHome(
      base,
      contract,
      "MANAGED",
      artifact?.javaRelativePath,
    );
    if (flat) return flat;
  }
  if (checkoutDir) {
    // A checkout may hand us either the .runtime directory or a specific JDK
    // directory, and the home is nested differently per platform.
    const candidates = [
      join(checkoutDir, artifact?.homePrefix ?? ""),
      join(checkoutDir, "amazon-corretto-17.jdk", "Contents", "Home"),
      join(checkoutDir, "amazon-corretto-17.jdk"),
      join(checkoutDir, "Contents", "Home"),
      checkoutDir,
    ];
    for (const candidate of candidates) {
      const found = await inspectHome(candidate, contract, "CHECKOUT", artifact?.javaRelativePath);
      if (found) return found;
    }
  }
  return undefined;
}

/** Probes the system java on PATH; used only as a last resort and still version-checked. */
export async function probeSystemJdk(
  contract: JdkContract,
): Promise<ResolvedJdk | undefined> {
  if (process.env.JAVA_HOME) {
    const configured = await inspectHome(process.env.JAVA_HOME, contract, "SYSTEM");
    if (configured) return configured;
  }
  try {
    const { stdout, stderr } = await run(
      "java",
      ["-XshowSettings:properties", "-version"],
      {
        timeout: 10_000,
      },
    );
    const settings = stdout + stderr;
    if (
      !new RegExp(`java\\.version = ${contract.javaMajor}\\.`, "u").test(
        settings,
      )
    )
      return undefined;
    const home = /java\.home = (.+)/u.exec(settings)?.[1]?.trim();
    if (!home) return undefined;
    return await inspectHome(
      home,
      contract,
      "SYSTEM",
      process.platform === "win32" ? "bin/java.exe" : "bin/java",
    );
  } catch {
    return undefined;
  }
}

async function digestFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function reusableArchive(root: string, artifact: JdkPlatformArtifact): Promise<string | undefined> {
  for (const file of await readdir(root, { withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith(`-${artifact.file}.verified`)) continue;
    const path = join(root, file.name.slice(0, -".verified".length));
    try {
      const info = await lstat(path);
      if (info.isFile() && info.size === artifact.bytes &&
          await readFile(path + ".verified", "utf8") === artifact.sha256 &&
          await digestFile(path) === artifact.sha256) return path;
    } catch { continue; }
  }
  return undefined;
}

/**
 * Downloads and extracts the contracted JDK for this platform into the shared
 * managed directory. Idempotent: a verified installation is reused as-is.
 *
 * Verifies the release-locked SHA256 before extracting; then checks the runtime build.
 */
export async function provisionJdk(options: {
  contract: JdkContract;
  managedDir: string;
  onProgress?: (message: string) => void;
  signal?: AbortSignal;
}): Promise<ResolvedJdk> {
  const { contract, managedDir, onProgress } = options;
  const key = platformKey();
  const artifact = key ? contract.platforms[key] : undefined;
  if (!key || !artifact)
    throw new JdkMissingError(
      `当前平台 ${process.platform}/${process.arch} 不在锁定的 JDK 清单内，请设置 HGDB_JAVA_BIN 指向 JDK ${contract.javaMajor}。`,
      key ?? `${process.platform}/${process.arch}`,
      contract,
    );

  const target = join(managedDir, key, contract.version);
  const expectedHome = join(target, artifact.homePrefix);
  const existing = await inspectHome(
    expectedHome,
    contract,
    "MANAGED",
    artifact.javaRelativePath,
  );
  if (existing?.exact) return existing;

  await mkdir(managedDir, { recursive: true, mode: 0o700 });
  const installation = randomUUID();
  options.signal?.throwIfAborted();
  const cached = await reusableArchive(managedDir, artifact);
  const archivePath = cached ?? join(managedDir, `${installation}-${artifact.file}`);
  if (cached) onProgress?.("正在使用已校验的 JDK 安装包");
  else {
    onProgress?.(`正在下载 ${contract.vendor} ${contract.version}`);
    await downloadArtifact({ url: contract.baseUrl + artifact.file, bytes: artifact.bytes,
      sha256: artifact.sha256 }, archivePath, options.signal);
  }

  // Extract into a staging directory so an interrupted run cannot leave a
  // half-populated home that later resolves as valid.
  const staging = `${target}.staging-${installation}`;
  let installed: ResolvedJdk | undefined;
  try {
    await mkdir(staging, { recursive: true, mode: 0o700 });
    onProgress?.("正在解压 JDK");
    if (artifact.archive === "zip")
      await run(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Expand-Archive -LiteralPath $env:HGDB_JDK_ARCHIVE -DestinationPath $env:HGDB_JDK_STAGING",
        ],
        {
          timeout: 300_000,
          signal: options.signal,
          env: {
            ...process.env,
            HGDB_JDK_ARCHIVE: archivePath,
            HGDB_JDK_STAGING: staging,
          },
        },
      );
    else
      await run("tar", ["-xzf", archivePath, "-C", staging], {
        timeout: 300_000,
        signal: options.signal,
      });
    const stagedHome = join(staging, artifact.homePrefix);
    const stagedVersion = await readRelease(stagedHome);
    await access(join(stagedHome, artifact.javaRelativePath));
    if (!stagedVersion)
      throw new Error("解压后的 JDK 缺少 release 文件，安装包不完整");
    if (stagedVersion !== contract.implementorVersion)
      throw new Error(
        `JDK 版本不符：期望 ${contract.implementorVersion}，实际 ${stagedVersion}`,
      );
    if (key !== "win32-x64" && !await inspectHome(stagedHome, contract, "MANAGED", artifact.javaRelativePath))
      throw new Error("解压后的 JDK 无法运行或 CPU 架构不符");
    try {
      await stat(target);
      const concurrent = await inspectHome(expectedHome, contract, "MANAGED", artifact.javaRelativePath);
      if (concurrent?.exact) { installed = concurrent; return installed; }
      throw new Error("已有运行时内容不同；请使用新的缓存目录，禁止覆盖正在使用的 JDK");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    for (let attempt = 0; ; attempt++) {
      options.signal?.throwIfAborted();
      try { await rename(staging, target); break; }
      catch (error) {
        const concurrent = await inspectHome(expectedHome, contract, "MANAGED", artifact.javaRelativePath);
        if (concurrent?.exact) { installed = concurrent; return installed; }
        if (key !== "win32-x64" || !["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        if (attempt >= 7) throw new Error("JDK 缓存目录被占用或不可写，请稍后重试", { cause: error });
        onProgress?.("正在等待 JDK 目录可用");
        await delay(Math.min(250 * 2 ** attempt, 2000), undefined, { signal: options.signal });
      }
    }
    installed = await inspectHome(expectedHome, contract, "MANAGED", artifact.javaRelativePath);
    if (!installed?.exact) throw new Error("JDK 安装后校验失败，请重试或设置 HGDB_JAVA_BIN");
    onProgress?.(`JDK ${contract.version} 已就绪`);
    return installed;
  } catch (error) {
    if (!cached) await writeFile(archivePath + ".verified", artifact.sha256, { mode: 0o600, flag: "wx" }).catch(() => undefined);
    throw error;
  } finally {
    await rm(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined);
    if (installed?.exact && !cached) await rm(archivePath, { force: true }).catch(() => undefined);
  }
}

export { digestFile, stat };
