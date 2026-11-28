// src/host/index.ts
import z from "@deepseek-ai/schemastery";
import { readFile as readFile4 } from "node:fs/promises";
import { Readable } from "node:stream";
import { fileURLToPath as fileURLToPath2 } from "node:url";
import { join as join4 } from "node:path";
import { setTimeout as delay3 } from "node:timers/promises";

// src/host/gateway-auth.ts
function ownerRequestRejection(request, peer, connection) {
  let admitted = peer;
  if (!admitted) {
    const service = connection;
    if (typeof service?.admit !== "function") return 503;
    try {
      const admission = service.admit(request);
      if ("rejection" in admission) return admission.rejection;
      admitted = admission.peer;
    } catch {
      return 503;
    }
  }
  if (!admitted || admitted.signal?.aborted) return 401;
  return admitted.principal.kind === "owner" ? void 0 : 403;
}

// src/host/runtime.ts
import { createHash as createHash2, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, readFile, rename, rm as rm2 } from "node:fs/promises";
import { join } from "node:path";

// src/host/download.ts
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { get as httpGet } from "node:http";
import { get as httpsGet } from "node:https";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
function checkArtifact(artifact) {
  const url = new URL(artifact.url);
  const loopback = url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname);
  if (!loopback && url.protocol !== "https:" || url.username || url.password || url.hash || !Number.isSafeInteger(artifact.bytes) || artifact.bytes <= 0 || !/^[a-f0-9]{64}$/u.test(artifact.sha256))
    throw new Error("\u8FD0\u884C\u65F6\u5236\u54C1\u6E05\u5355\u65E0\u6548");
}
function open(url, signal) {
  return new Promise((resolve, reject) => {
    const request = (url.startsWith("https:") ? httpsGet : httpGet)(
      url,
      { signal },
      resolve
    );
    request.setTimeout(
      6e4,
      () => request.destroy(new Error("\u8FD0\u884C\u65F6\u4E0B\u8F7D\u8D85\u65F6"))
    );
    request.on("error", reject);
  });
}
async function downloadArtifact(artifact, destination, signal, progress) {
  checkArtifact(artifact);
  const cancel = AbortSignal.any([
    AbortSignal.timeout(20 * 6e4),
    ...signal ? [signal] : []
  ]);
  let url = artifact.url;
  let response;
  for (let redirects = 0; redirects <= 5; redirects++) {
    response = await open(url, cancel);
    if (![301, 302, 303, 307, 308].includes(response.statusCode ?? 0)) break;
    const location = response.headers.location;
    response.destroy();
    if (!location || redirects === 5) throw new Error("\u8FD0\u884C\u65F6\u4E0B\u8F7D\u91CD\u5B9A\u5411\u65E0\u6548");
    url = new URL(location, url).href;
    checkArtifact({ ...artifact, url });
  }
  if (!response || response.statusCode !== 200) {
    response?.destroy();
    throw new Error(`\u8FD0\u884C\u65F6\u4E0B\u8F7D\u5931\u8D25\uFF1AHTTP ${response?.statusCode}`);
  }
  const digest = createHash("sha256");
  let received = 0;
  const counter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > artifact.bytes)
        return callback(new Error("\u8FD0\u884C\u65F6\u4E0B\u8F7D\u8D85\u8FC7\u9501\u5B9A\u5927\u5C0F"));
      digest.update(chunk);
      progress?.(received, artifact.bytes);
      callback(null, chunk);
    }
  });
  let created = false;
  const output = createWriteStream(destination, { flags: "wx", mode: 384 });
  output.on("open", () => {
    created = true;
  });
  try {
    await pipeline(response, counter, output, { signal: cancel });
    if (received !== artifact.bytes || digest.digest("hex") !== artifact.sha256)
      throw new Error("\u8FD0\u884C\u65F6\u5236\u54C1\u5927\u5C0F\u6216 SHA256 \u4E0D\u5339\u914D");
  } catch (error) {
    if (created) await rm(destination, { force: true });
    throw error;
  }
}

// src/host/runtime.ts
async function loadRuntimeLock() {
  try {
    const lock = JSON.parse(
      await readFile(new URL("./runtime.lock.json", import.meta.url), "utf8")
    );
    if (lock.schemaVersion !== 1 || !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/u.test(lock.version) || !Array.isArray(lock.platforms) || !lock.platforms.length)
      throw new Error("\u8FD0\u884C\u65F6\u9501\u5B9A\u6E05\u5355\u65E0\u6548");
    checkArtifact(lock.service);
    return lock;
  } catch (error) {
    if (error.code === "ENOENT") return void 0;
    throw error;
  }
}
async function hash(path) {
  if (!(await lstat(path)).isFile()) throw new Error("\u8FD0\u884C\u65F6\u5236\u54C1\u4E0D\u662F\u666E\u901A\u6587\u4EF6");
  const digest = createHash2("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest("hex");
}
function targetDir(root, lock) {
  return join(root, `${lock.version}-${lock.service.sha256}`);
}
async function verify(root, lock) {
  const jarPath = join(root, "hgdb-service.jar");
  if (await hash(jarPath) !== lock.service.sha256)
    throw new Error("Java \u670D\u52A1 SHA256 \u4E0D\u5339\u914D");
  if ((await lstat(jarPath)).size !== lock.service.bytes)
    throw new Error("Java \u670D\u52A1\u5927\u5C0F\u4E0D\u5339\u914D");
  if (!(await lstat(root)).isDirectory()) throw new Error("\u8FD0\u884C\u65F6\u76EE\u5F55\u65E0\u6548");
  return { jarPath, jarSha256: lock.service.sha256 };
}
async function resolveRuntime(root, lock) {
  try {
    return await verify(targetDir(root, lock), lock);
  } catch {
    return void 0;
  }
}
async function provisionRuntime(options) {
  const { root, lock, platform, signal, progress } = options;
  if (!lock.platforms.includes(platform))
    throw new Error("\u5F53\u524D\u7CFB\u7EDF\u6216 CPU \u4E0D\u53D7\u652F\u6301");
  const existing = await resolveRuntime(root, lock);
  if (existing) return existing;
  await mkdir(root, { recursive: true, mode: 448 });
  const target = targetDir(root, lock);
  const staging = join(root, `.install-${randomUUID()}`);
  await mkdir(staging, { mode: 448 });
  try {
    progress?.("\u6B63\u5728\u4E0B\u8F7D Java \u670D\u52A1");
    await downloadArtifact(
      lock.service,
      join(staging, "hgdb-service.jar"),
      signal
    );
    await verify(staging, lock);
    signal?.throwIfAborted();
    try {
      await rename(staging, target);
    } catch (error) {
      const concurrent = await resolveRuntime(root, lock);
      if (concurrent) return concurrent;
      throw new Error(
        "\u8FD0\u884C\u65F6\u7F13\u5B58\u76EE\u5F55\u5DF2\u5B58\u5728\u4F46\u6821\u9A8C\u5931\u8D25\uFF0C\u8BF7\u6E05\u7406\u8BE5\u7248\u672C\u7F13\u5B58\u540E\u91CD\u8BD5",
        { cause: error }
      );
    }
    return await verify(target, lock);
  } finally {
    await rm2(staging, { recursive: true, force: true });
  }
}

// src/host/launcher.ts
import { spawn } from "node:child_process";
import { createHash as createHash3, randomBytes } from "node:crypto";
import { createWriteStream as createWriteStream2 } from "node:fs";
import { readFile as readFile2, mkdir as mkdir2, readdir, rm as rm3, stat, writeFile } from "node:fs/promises";
import { join as join2 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
var READY_WAIT_MS = 2e4;
var JavaLauncher = class {
  constructor(config) {
    this.config = config;
  }
  config;
  child;
  lifetime = new AbortController();
  token = randomBytes(32).toString("hex");
  origin;
  ready;
  state = {
    phase: "STOPPED",
    available: false,
    restarts: 0
  };
  stopped = false;
  restartTimer;
  /** Diagnostics sink for the JVM child's stdout/stderr (hgdb-java.log). */
  javaLog;
  status() {
    return { ...this.state };
  }
  setState(patch) {
    this.state = { ...this.state, ...patch };
    this.config.onStateChange?.(this.status());
  }
  start() {
    this.stopped = false;
    return this.ready ??= this.launch().catch(async (error) => {
      this.setState({
        phase: "FAILED",
        available: false,
        lastError: error instanceof Error ? error.message : String(error),
        reason: classify(error)
      });
      await this.terminateChild();
      this.ready = void 0;
      throw error;
    });
  }
  /** Manual retry after a failed start or an exhausted restart budget. */
  async restart() {
    await this.terminateChild();
    this.ready = void 0;
    this.lifetime = new AbortController();
    this.stopped = false;
    this.setState({
      phase: "STARTING",
      available: false,
      restarts: 0,
      lastError: void 0,
      reason: void 0
    });
    await this.start();
  }
  async launch() {
    const { config } = this;
    this.setState({ phase: "STARTING", available: false, reason: void 0 });
    const jar = await readFile2(config.jarPath).catch(() => {
      throw Object.assign(new Error(`Java JAR \u4E0D\u5B58\u5728\uFF1A${config.jarPath}`), {
        reason: "JAR_SHA256_MISMATCH"
      });
    });
    const digest = createHash3("sha256").update(jar).digest("hex");
    if (digest !== config.jarSha256)
      throw Object.assign(
        new Error("HGDB JAR SHA256 does not match the configured build"),
        { reason: "JAR_SHA256_MISMATCH" }
      );
    this.lifetime.signal.throwIfAborted();
    await mkdir2(config.dataDir, { recursive: true, mode: 448 });
    const runtimeDir = join2(config.dataDir, "runtime");
    await mkdir2(runtimeDir, { recursive: true, mode: 448 });
    const runtimeJar = join2(runtimeDir, `${digest}.jar`);
    try {
      await writeFile(runtimeJar, jar, { flag: "wx", mode: 384 });
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST")
        throw error;
      const installedHash = createHash3("sha256").update(await readFile2(runtimeJar)).digest("hex");
      if (installedHash !== digest)
        throw new Error("HGDB runtime copy failed SHA256 verification");
    }
    this.lifetime.signal.throwIfAborted();
    await this.pruneRuntimeJars(digest);
    const readyFile = join2(
      config.dataDir,
      `ready-${process.pid}-${randomBytes(6).toString("hex")}`
    );
    const child = spawn(config.javaBin, ["-Xmx1024m", "-jar", runtimeJar], {
      env: {
        ...process.env,
        HGDB_DATA_DIR: config.dataDir,
        HGDB_API_TOKEN: this.token,
        HGDB_READY_FILE: readyFile,
        HGDB_PARENT_PID: String(process.pid),
        HGDB_SEATUNNEL_HOME: config.seatunnelHome || process.env.HGDB_SEATUNNEL_HOME || ""
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    this.child = child;
    const javaLogPath = join2(config.dataDir, "hgdb-java.log");
    const javaLog = createWriteStream2(javaLogPath, { flags: "a" });
    this.javaLog = javaLog;
    javaLog.write(`
===== launch ${(/* @__PURE__ */ new Date()).toISOString()} =====
`);
    child.stdout?.pipe(javaLog);
    child.stderr?.pipe(javaLog);
    let failure;
    child.once("error", (error) => {
      failure = Object.assign(error, { reason: "JAVA_NOT_FOUND" });
    });
    child.once("exit", (code, signal) => {
      if (this.stopped || this.child !== child) return;
      this.child = void 0;
      this.origin = void 0;
      if (this.state.phase !== "UP") return;
      this.scheduleRestart(
        `Java \u8FDB\u7A0B\u610F\u5916\u9000\u51FA\uFF08code=${String(code)}, signal=${String(signal)}\uFF09`
      );
    });
    const deadline = Date.now() + config.startupTimeoutMs;
    try {
      while (Date.now() < deadline) {
        this.lifetime.signal.throwIfAborted();
        if (failure) throw failure;
        if (child.exitCode !== null || child.signalCode !== null)
          throw Object.assign(
            new Error(
              `HGDB Java exited before readiness: ${String(child.exitCode)}`
            ),
            { reason: "EXITED" }
          );
        let raw;
        try {
          raw = await readFile2(readyFile, "utf8");
        } catch (error) {
          if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT")
            throw error;
        }
        if (raw && /^\d{1,5}$/.test(raw)) {
          const port = Number(raw);
          if (port < 1 || port > 65535)
            throw new Error("Invalid HGDB readiness port");
          this.origin = `http://127.0.0.1:${raw}`;
          const response = await this.request("GET", "/api/v1/runtime/health");
          if (response.ok) {
            this.setState({
              phase: "UP",
              available: true,
              port,
              lastError: void 0,
              reason: void 0
            });
            return;
          }
        }
        await delay(150, void 0, { signal: this.lifetime.signal });
      }
      throw Object.assign(new Error("HGDB Java readiness timed out"), {
        reason: "STARTUP_TIMEOUT"
      });
    } finally {
      await rm3(readyFile, { force: true });
    }
  }
  /**
   * Runtime artifacts are content-addressed (`${digest}.jar`) and never reused
   * after a rebuild, so without pruning the directory grows forever (GBs).
   * Deletes every sibling JAR that is not the active one; a recently written
   * file is spared to protect a parallel instance that is still mid-install
   * (its launcher will prune on its own launch). Best effort — a failed prune
   * must never block the launch itself.
   */
  async pruneRuntimeJars(activeDigest) {
    const runtimeDir = join2(this.config.dataDir, "runtime");
    let entries;
    try {
      entries = await readdir(runtimeDir);
    } catch {
      return;
    }
    const freshWindowMs = 10 * 60 * 1e3;
    const now = Date.now();
    await Promise.all(
      entries.filter((name2) => name2.endsWith(".jar") && name2 !== `${activeDigest}.jar`).map(async (name2) => {
        const path = join2(runtimeDir, name2);
        try {
          const info = await stat(path);
          if (now - info.mtimeMs < freshWindowMs) return;
          await rm3(path, { force: true });
        } catch {
        }
      })
    );
  }
  /** Exponential backoff with a hard cap on consecutive restarts. */
  scheduleRestart(reason) {
    const max = this.config.maxRestarts ?? 5;
    const base = this.config.restartBaseMs ?? 1e3;
    if (this.state.restarts >= max) {
      this.setState({
        phase: "FAILED",
        available: false,
        lastError: `${reason}\uFF1B\u5DF2\u81EA\u52A8\u91CD\u542F ${this.state.restarts} \u6B21\u540E\u505C\u6B62`,
        reason: "EXITED"
      });
      return;
    }
    const attempt = this.state.restarts + 1;
    const wait = Math.min(base * 2 ** (attempt - 1), 3e4);
    this.setState({
      phase: "RESTARTING",
      available: false,
      restarts: attempt,
      lastError: reason,
      reason: "EXITED"
    });
    this.restartTimer = setTimeout(() => {
      this.restartTimer = void 0;
      if (this.stopped) return;
      this.lifetime = new AbortController();
      this.ready = this.launch().catch((error) => {
        this.setState({
          phase: "FAILED",
          available: false,
          lastError: error instanceof Error ? error.message : String(error),
          reason: classify(error)
        });
      });
    }, wait);
    this.restartTimer.unref?.();
  }
  /**
   * Rejects malformed paths. Kept separate from readiness so a bad path still fails
   * fast, while a correct path can wait for the JVM instead of being rejected.
   */
  assertPath(path) {
    if (!path.startsWith("/api/v1/") || path.includes("..") || path.includes("\\") || path.includes("#"))
      throw new Error("Invalid HGDB API request");
  }
  /**
   * Resolves the upstream origin, waiting for an in-flight launch instead of failing.
   *
   * <p>插件加载与 Java 启动并行：界面首屏的 /overview、/runtime/service 会在
   * {@code launch()} 还没拿到 ready 端口时到达。原实现在这里直接抛
   * 「Invalid HGDB API request」，于是用户每次冷启动都会先看到一次操作失败弹窗，
   * 而 300ms 后刷新又一切正常——把「正在启动」错报成了「请求非法」。
   *
   * <p>现在改为：有 {@code ready} 就等它（最长 {@link READY_WAIT_MS}），拿到 origin 再发请求。
   * 等待受 lifetime/clientSignal 约束，关停或页面断开时立刻放弃，不会悬挂。
   */
  async endpoint(signal) {
    if (signal?.aborted) throw signal.reason;
    if (!this.origin && this.ready) {
      const timeout = AbortSignal.timeout(READY_WAIT_MS);
      const signals = signal ? [this.lifetime.signal, signal, timeout] : [this.lifetime.signal, timeout];
      try {
        await Promise.race([
          this.ready.catch(() => void 0),
          new Promise((_, reject) => {
            const abort = AbortSignal.any(signals);
            if (abort.aborted) reject(abort.reason);
            else abort.addEventListener("abort", () => reject(abort.reason), { once: true });
          })
        ]);
      } catch {
      }
    }
    if (!this.origin)
      throw new Error("\u672C\u5730 Java \u670D\u52A1\u5C1A\u672A\u5C31\u7EEA\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5\u6216\u5728\u5DE5\u4F5C\u53F0\u91CD\u65B0\u5B89\u88C5\u8FD0\u884C\u65F6");
    return this.origin;
  }
  /** Makes a bounded request to this JVM; arbitrary hosts cannot be selected. */
  async request(method, path, body, idempotencyKey) {
    this.assertPath(path);
    const origin = await this.endpoint();
    return fetch(origin + path, {
      method,
      body,
      redirect: "error",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
        ...idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}
      },
      // 网关超时必须 ≥ 后端愿意等待的时间，否则后端辛苦算完的结果会被中途掐断，
      // 前端只看到一句没有信息量的 JAVA_UNAVAILABLE：
      //   前端 saveTask 120s / 后端计划编译 90s / 这里原本 60s —— 最短的一环否决了全部。
      // 取 150s 覆盖后端 90s 编译窗口并留出余量，同时仍能在真正卡死时及时释放连接。
      signal: AbortSignal.any([
        this.lifetime.signal,
        AbortSignal.timeout(15e4)
      ])
    });
  }
  /**
   * Streaming variant for long-lived SSE responses. Unlike `request`, it carries
   * no 60s ceiling — the upstream lives as long as the browser connection does,
   * and is aborted through `clientSignal` when the client disconnects.
   */
  async requestStream(path, clientSignal, lastEventId) {
    this.assertPath(path);
    const origin = await this.endpoint(clientSignal);
    return fetch(origin + path, {
      method: "GET",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: "text/event-stream",
        ...lastEventId ? { "Last-Event-ID": lastEventId } : {}
      },
      signal: AbortSignal.any([this.lifetime.signal, clientSignal])
    });
  }
  async terminateChild() {
    const child = this.child;
    if (!child || child.pid === void 0 || child.exitCode !== null || child.signalCode !== null) {
      this.child = void 0;
      return;
    }
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
      }, 5e3);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill("SIGTERM");
    });
    this.javaLog?.end();
    this.javaLog = void 0;
    this.child = void 0;
    this.origin = void 0;
  }
  async close() {
    this.stopped = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = void 0;
    }
    this.lifetime.abort();
    await this.terminateChild();
    this.setState({ phase: "STOPPED", available: false });
  }
};
function classify(error) {
  if (error && typeof error === "object" && "reason" in error)
    return error.reason;
  if (error instanceof Error && /ENOENT/u.test(error.message))
    return "JAVA_NOT_FOUND";
  return "EXITED";
}

// src/host/jdk.ts
import { execFile } from "node:child_process";
import { createHash as createHash4, randomUUID as randomUUID2 } from "node:crypto";
import { createReadStream as createReadStream2 } from "node:fs";
import {
  access,
  lstat as lstat2,
  mkdir as mkdir3,
  readFile as readFile3,
  readdir as readdir2,
  rename as rename2,
  rm as rm4,
  stat as stat2,
  writeFile as writeFile2
} from "node:fs/promises";
import { dirname, join as join3 } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { setTimeout as delay2 } from "node:timers/promises";
var run = promisify(execFile);
async function loadContract() {
  const candidates = [
    new URL("./jdk.lock.json", import.meta.url),
    new URL("../../contracts/jdk.lock.json", import.meta.url),
    new URL("../../../contracts/jdk.lock.json", import.meta.url)
  ];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(
        await readFile3(candidate, "utf8")
      );
      if (parsed.implementorVersion && parsed.platforms) return parsed;
    } catch {
    }
  }
  throw new Error(
    "\u672A\u627E\u5230 JDK \u9501\u5B9A\u6E05\u5355 contracts/jdk.lock.json\uFF0C\u63D2\u4EF6\u5B89\u88C5\u4E0D\u5B8C\u6574\uFF0C\u8BF7\u91CD\u65B0\u5B89\u88C5"
  );
}
var JdkMissingError = class extends Error {
  platformKey;
  contract;
  constructor(message, platformKey2, contract) {
    super(message);
    this.name = "JdkMissingError";
    this.platformKey = platformKey2;
    this.contract = contract;
  }
};
function platformKey(platform = process.platform, arch = process.arch) {
  if (arch !== "x64" && arch !== "arm64") return void 0;
  if (platform === "darwin") return `darwin-${arch}`;
  if (platform === "linux") return `linux-${arch}`;
  if (platform === "win32") return arch === "x64" ? "win32-x64" : void 0;
  return void 0;
}
async function readRelease(home) {
  try {
    const text = await readFile3(join3(home, "release"), "utf8");
    const match = /^IMPLEMENTOR_VERSION="([^"]+)"/mu.exec(text);
    return match?.[1] ?? /^JAVA_VERSION="([^"]+)"/mu.exec(text)?.[1];
  } catch {
    return void 0;
  }
}
async function inspectHome(home, contract, source, javaRelativePath = process.platform === "win32" ? "bin/java.exe" : "bin/java") {
  const javaBin = join3(home, javaRelativePath);
  try {
    await access(javaBin);
  } catch {
    return void 0;
  }
  const version = await readRelease(home);
  if (!version) return void 0;
  try {
    const result = await run(
      javaBin,
      ["-XshowSettings:properties", "-version"],
      { timeout: 1e4 }
    );
    const settings = result.stdout + result.stderr;
    const major = /java\.version = (\d+)/u.exec(settings)?.[1];
    const architecture = /os\.arch = (\S+)/u.exec(settings)?.[1];
    const expectedArchitecture = process.arch === "arm64" ? ["aarch64", "arm64"] : ["amd64", "x86_64", "x64"];
    if (Number(major) !== contract.javaMajor || !architecture || !expectedArchitecture.includes(architecture))
      return void 0;
  } catch {
    return void 0;
  }
  return {
    javaBin,
    home,
    source,
    version,
    exact: version === contract.implementorVersion
  };
}
async function resolveJdk(options) {
  const { contract, managedDir, checkoutDir, overrideJavaBin } = options;
  if (overrideJavaBin) {
    try {
      await access(overrideJavaBin);
      const rel = overrideJavaBin.toLowerCase().endsWith("java.exe") ? "bin/java.exe" : "bin/java";
      const home = dirname(dirname(overrideJavaBin));
      return await inspectHome(home, contract, "OVERRIDE", rel);
    } catch {
      return void 0;
    }
  }
  for (const relative of ["../runtime/jdk/", "../../runtime/jdk/"]) {
    const bundled = fileURLToPath(new URL(relative, import.meta.url));
    const resolved = await inspectHome(
      bundled,
      contract,
      "BUNDLED",
      process.platform === "win32" ? "bin/java.exe" : "bin/java"
    );
    if (resolved?.exact) return resolved;
  }
  const artifact = contract.platforms[platformKey() ?? ""];
  const layouts = [
    join3(managedDir, platformKey() ?? "unsupported", contract.version),
    join3(managedDir, contract.version)
  ];
  for (const base of layouts) {
    const candidate = artifact?.homePrefix ? join3(base, artifact.homePrefix) : base;
    const found = await inspectHome(
      candidate,
      contract,
      "MANAGED",
      artifact?.javaRelativePath
    );
    if (found) return found;
    const flat = await inspectHome(
      base,
      contract,
      "MANAGED",
      artifact?.javaRelativePath
    );
    if (flat) return flat;
  }
  if (checkoutDir) {
    const candidates = [
      join3(checkoutDir, artifact?.homePrefix ?? ""),
      join3(checkoutDir, "amazon-corretto-17.jdk", "Contents", "Home"),
      join3(checkoutDir, "amazon-corretto-17.jdk"),
      join3(checkoutDir, "Contents", "Home"),
      checkoutDir
    ];
    for (const candidate of candidates) {
      const found = await inspectHome(candidate, contract, "CHECKOUT", artifact?.javaRelativePath);
      if (found) return found;
    }
  }
  return void 0;
}
async function probeSystemJdk(contract) {
  if (process.env.JAVA_HOME) {
    const configured = await inspectHome(process.env.JAVA_HOME, contract, "SYSTEM");
    if (configured) return configured;
  }
  try {
    const { stdout, stderr } = await run(
      "java",
      ["-XshowSettings:properties", "-version"],
      {
        timeout: 1e4
      }
    );
    const settings = stdout + stderr;
    if (!new RegExp(`java\\.version = ${contract.javaMajor}\\.`, "u").test(
      settings
    ))
      return void 0;
    const home = /java\.home = (.+)/u.exec(settings)?.[1]?.trim();
    if (!home) return void 0;
    return await inspectHome(
      home,
      contract,
      "SYSTEM",
      process.platform === "win32" ? "bin/java.exe" : "bin/java"
    );
  } catch {
    return void 0;
  }
}
async function digestFile(path) {
  const hash2 = createHash4("sha256");
  for await (const chunk of createReadStream2(path)) hash2.update(chunk);
  return hash2.digest("hex");
}
async function reusableArchive(root, artifact) {
  for (const file of await readdir2(root, { withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith(`-${artifact.file}.verified`)) continue;
    const path = join3(root, file.name.slice(0, -".verified".length));
    try {
      const info = await lstat2(path);
      if (info.isFile() && info.size === artifact.bytes && await readFile3(path + ".verified", "utf8") === artifact.sha256 && await digestFile(path) === artifact.sha256) return path;
    } catch {
      continue;
    }
  }
  return void 0;
}
async function provisionJdk(options) {
  const { contract, managedDir, onProgress } = options;
  const key = platformKey();
  const artifact = key ? contract.platforms[key] : void 0;
  if (!key || !artifact)
    throw new JdkMissingError(
      `\u5F53\u524D\u5E73\u53F0 ${process.platform}/${process.arch} \u4E0D\u5728\u9501\u5B9A\u7684 JDK \u6E05\u5355\u5185\uFF0C\u8BF7\u8BBE\u7F6E HGDB_JAVA_BIN \u6307\u5411 JDK ${contract.javaMajor}\u3002`,
      key ?? `${process.platform}/${process.arch}`,
      contract
    );
  const target = join3(managedDir, key, contract.version);
  const expectedHome = join3(target, artifact.homePrefix);
  const existing = await inspectHome(
    expectedHome,
    contract,
    "MANAGED",
    artifact.javaRelativePath
  );
  if (existing?.exact) return existing;
  await mkdir3(managedDir, { recursive: true, mode: 448 });
  const installation = randomUUID2();
  options.signal?.throwIfAborted();
  const cached = await reusableArchive(managedDir, artifact);
  const archivePath = cached ?? join3(managedDir, `${installation}-${artifact.file}`);
  if (cached) onProgress?.("\u6B63\u5728\u4F7F\u7528\u5DF2\u6821\u9A8C\u7684 JDK \u5B89\u88C5\u5305");
  else {
    onProgress?.(`\u6B63\u5728\u4E0B\u8F7D ${contract.vendor} ${contract.version}`);
    await downloadArtifact({
      url: contract.baseUrl + artifact.file,
      bytes: artifact.bytes,
      sha256: artifact.sha256
    }, archivePath, options.signal);
  }
  const staging = `${target}.staging-${installation}`;
  let installed;
  try {
    await mkdir3(staging, { recursive: true, mode: 448 });
    onProgress?.("\u6B63\u5728\u89E3\u538B JDK");
    if (artifact.archive === "zip")
      await run(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Expand-Archive -LiteralPath $env:HGDB_JDK_ARCHIVE -DestinationPath $env:HGDB_JDK_STAGING"
        ],
        {
          timeout: 3e5,
          signal: options.signal,
          env: {
            ...process.env,
            HGDB_JDK_ARCHIVE: archivePath,
            HGDB_JDK_STAGING: staging
          }
        }
      );
    else
      await run("tar", ["-xzf", archivePath, "-C", staging], {
        timeout: 3e5,
        signal: options.signal
      });
    const stagedHome = join3(staging, artifact.homePrefix);
    const stagedVersion = await readRelease(stagedHome);
    await access(join3(stagedHome, artifact.javaRelativePath));
    if (!stagedVersion)
      throw new Error("\u89E3\u538B\u540E\u7684 JDK \u7F3A\u5C11 release \u6587\u4EF6\uFF0C\u5B89\u88C5\u5305\u4E0D\u5B8C\u6574");
    if (stagedVersion !== contract.implementorVersion)
      throw new Error(
        `JDK \u7248\u672C\u4E0D\u7B26\uFF1A\u671F\u671B ${contract.implementorVersion}\uFF0C\u5B9E\u9645 ${stagedVersion}`
      );
    if (key !== "win32-x64" && !await inspectHome(stagedHome, contract, "MANAGED", artifact.javaRelativePath))
      throw new Error("\u89E3\u538B\u540E\u7684 JDK \u65E0\u6CD5\u8FD0\u884C\u6216 CPU \u67B6\u6784\u4E0D\u7B26");
    try {
      await stat2(target);
      const concurrent = await inspectHome(expectedHome, contract, "MANAGED", artifact.javaRelativePath);
      if (concurrent?.exact) {
        installed = concurrent;
        return installed;
      }
      throw new Error("\u5DF2\u6709\u8FD0\u884C\u65F6\u5185\u5BB9\u4E0D\u540C\uFF1B\u8BF7\u4F7F\u7528\u65B0\u7684\u7F13\u5B58\u76EE\u5F55\uFF0C\u7981\u6B62\u8986\u76D6\u6B63\u5728\u4F7F\u7528\u7684 JDK");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    for (let attempt = 0; ; attempt++) {
      options.signal?.throwIfAborted();
      try {
        await rename2(staging, target);
        break;
      } catch (error) {
        const concurrent = await inspectHome(expectedHome, contract, "MANAGED", artifact.javaRelativePath);
        if (concurrent?.exact) {
          installed = concurrent;
          return installed;
        }
        if (key !== "win32-x64" || !["EPERM", "EACCES", "EBUSY"].includes(error.code ?? "")) throw error;
        if (attempt >= 7) throw new Error("JDK \u7F13\u5B58\u76EE\u5F55\u88AB\u5360\u7528\u6216\u4E0D\u53EF\u5199\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5", { cause: error });
        onProgress?.("\u6B63\u5728\u7B49\u5F85 JDK \u76EE\u5F55\u53EF\u7528");
        await delay2(Math.min(250 * 2 ** attempt, 2e3), void 0, { signal: options.signal });
      }
    }
    installed = await inspectHome(expectedHome, contract, "MANAGED", artifact.javaRelativePath);
    if (!installed?.exact) throw new Error("JDK \u5B89\u88C5\u540E\u6821\u9A8C\u5931\u8D25\uFF0C\u8BF7\u91CD\u8BD5\u6216\u8BBE\u7F6E HGDB_JAVA_BIN");
    onProgress?.(`JDK ${contract.version} \u5DF2\u5C31\u7EEA`);
    return installed;
  } catch (error) {
    if (!cached) await writeFile2(archivePath + ".verified", artifact.sha256, { mode: 384, flag: "wx" }).catch(() => void 0);
    throw error;
  } finally {
    await rm4(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => void 0);
    if (installed?.exact && !cached) await rm4(archivePath, { force: true }).catch(() => void 0);
  }
}

// src/host/index.ts
var name = "hgdb-workspace";
var inject = ["webServer", "connection"];
var Config = z.object({
  // Optional: when installed from a marketplace there is no dev checkout to
  // inherit HGDB_JAVA_BIN from, so the runtime comes from the locked contract
  // and is provisioned on demand instead of failing the plugin load.
  javaBin: z.string(),
  jarPath: z.string(),
  jarSha256: z.string(),
  seatunnelHome: z.string(),
  dataDir: z.string().required(),
  startupTimeoutMs: z.natural().min(1e3).max(18e4).default(6e4),
  /** Shared JDK cache; defaults to a sibling of the data directory. */
  jdkCacheDir: z.string(),
  /** A developer checkout's .runtime, used only when the cache is empty. */
  checkoutDir: z.string()
});
async function apply(ctx, config) {
  const platform = platformKey();
  const linuxGlibc = process.platform !== "linux" || Boolean(
    process.report.getReport().header?.glibcVersionRuntime
  );
  let serviceBundled = false;
  const bundledRoot = fileURLToPath2(new URL("../runtime/", import.meta.url));
  try {
    const manifest = JSON.parse(
      await readFile4(join4(bundledRoot, "manifest.json"), "utf8")
    );
    const matches = manifest.platform ? manifest.platform === `${process.platform}-${process.arch}` : Array.isArray(manifest.platforms) && manifest.platforms.includes(platform) && linuxGlibc;
    if (!matches)
      throw new Error("\u63D2\u4EF6\u53D1\u884C\u5305\u4E0E\u5F53\u524D\u64CD\u4F5C\u7CFB\u7EDF\u6216 CPU \u67B6\u6784\u4E0D\u5339\u914D");
    serviceBundled = true;
    config = {
      ...config,
      jarPath: config.jarPath || join4(bundledRoot, "hgdb-service.jar"),
      jarSha256: config.jarSha256 || manifest.serviceSha256,
      seatunnelHome: config.seatunnelHome || process.env.HGDB_SEATUNNEL_HOME || join4(bundledRoot, "seatunnel")
    };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const contract = await loadContract();
  const runtimeLock = await loadRuntimeLock();
  const managed = !config.jarPath && Boolean(runtimeLock);
  const runtimeRoot = join4(config.dataDir, "..", "runtime-cache");
  const paths = managed && runtimeLock ? await resolveRuntime(runtimeRoot, runtimeLock) : void 0;
  if (paths) config = { ...config, ...paths };
  const supported = Boolean(platform && contract.platforms[platform] && (!managed || linuxGlibc && runtimeLock?.platforms.includes(platform)));
  const cacheDir = config.jdkCacheDir ?? `${config.dataDir}/../jdk-cache`;
  let launcher;
  let jdk;
  let startupError;
  let provisioning = false;
  let progress;
  let disposed = false;
  const cancellation = new AbortController();
  let provisionTask;
  const routeAuth = { auth: "required" };
  ctx.effect(() => async () => {
    disposed = true;
    cancellation.abort();
    await provisionTask;
    await launcher?.close();
  }, "hgdb: Java lifecycle");
  function baseReport() {
    return {
      contract: {
        vendor: contract.vendor,
        version: contract.version,
        implementorVersion: contract.implementorVersion,
        platform: platform ?? `${process.platform}/${process.arch}`,
        supported
      },
      provisioning,
      serviceBundled,
      progress
    };
  }
  function report() {
    if (!launcher)
      return {
        phase: provisioning ? "STARTING" : "FAILED",
        available: false,
        restarts: 0,
        lastError: startupError?.message,
        ...baseReport(),
        provisionRequired: !provisioning
      };
    return {
      ...launcher.status(),
      jdk: jdk && {
        source: jdk.source,
        version: jdk.version,
        exact: jdk.exact,
        javaBin: jdk.javaBin
      },
      ...baseReport(),
      provisionRequired: false
    };
  }
  async function startWithLockRetry(target, attempts = 6) {
    for (let attempt = 1; ; attempt++) {
      try {
        await target.start();
        return;
      } catch (error) {
        const locked = error instanceof Error && /数据目录已有运行中的服务/u.test(error.message);
        if (!locked || attempt >= attempts) throw error;
        await delay3(250 * attempt);
      }
    }
  }
  async function boot(resolved2) {
    if (disposed) throw new Error("\u63D2\u4EF6\u5DF2\u505C\u7528");
    jdk = resolved2;
    await launcher?.close();
    if (disposed) throw new Error("\u63D2\u4EF6\u5DF2\u505C\u7528");
    launcher = new JavaLauncher({ ...config, javaBin: resolved2.javaBin });
    await startWithLockRetry(launcher);
    startupError = void 0;
  }
  function prepareRuntime() {
    if (disposed || provisioning) return;
    provisioning = true;
    startupError = void 0;
    progress = "\u6B63\u5728\u51C6\u5907\u8FD0\u884C\u73AF\u5883";
    provisionTask = (async () => {
      try {
        if (managed && runtimeLock && platform) {
          const installed2 = await provisionRuntime({
            root: runtimeRoot,
            lock: runtimeLock,
            platform,
            signal: cancellation.signal,
            progress: (value) => {
              progress = value;
            }
          });
          config = { ...config, ...installed2 };
        }
        const installed = await resolveJdk({
          contract,
          managedDir: cacheDir,
          overrideJavaBin: config.javaBin,
          checkoutDir: config.checkoutDir
        }) ?? await probeSystemJdk(contract) ?? await provisionJdk({
          contract,
          managedDir: cacheDir,
          signal: cancellation.signal,
          onProgress: (value) => {
            progress = value;
          }
        });
        progress = "\u6B63\u5728\u542F\u52A8\u670D\u52A1";
        await boot(installed);
      } catch (error) {
        startupError = error instanceof Error ? error : new Error(String(error));
        progress = startupError.message;
      } finally {
        provisioning = false;
      }
    })();
  }
  const resolved = await resolveJdk({
    contract,
    managedDir: cacheDir,
    checkoutDir: config.checkoutDir,
    overrideJavaBin: config.javaBin
  }) ?? await probeSystemJdk(contract);
  if (resolved && (!managed || paths && supported)) {
    try {
      await boot(resolved);
    } catch (error) {
      startupError = error instanceof Error ? error : new Error(String(error));
    }
  } else {
    startupError = supported ? void 0 : new Error("\u5F53\u524D\u7CFB\u7EDF\u6216 CPU \u4E0D\u53D7\u652F\u6301");
  }
  ctx.provide("hgdbGateway", {
    request: (method, path, body, key) => {
      if (!launcher)
        throw new Error(startupError?.message ?? "\u672C\u5730\u670D\u52A1\u6B63\u5728\u51C6\u5907\uFF0C\u8BF7\u7A0D\u5019\u91CD\u8BD5");
      return launcher.request(method, path, body, key);
    }
  });
  ctx.effect(
    () => ctx.webServer.register({
      kind: "prefix",
      path: "/hgdb/api/v1",
      ...routeAuth,
      handler: async (req, res, peer) => {
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.setHeader("Cache-Control", "no-store");
        const rejection = ownerRequestRejection(req, peer, ctx.get("connection"));
        if (rejection) {
          res.writeHead(rejection);
          res.end(
            JSON.stringify({
              code: rejection === 503 ? "AUTH_UNAVAILABLE" : "NO_PERMISSION",
              message: rejection === 503 ? "\u5BBF\u4E3B\u8EAB\u4EFD\u9A8C\u8BC1\u670D\u52A1\u5C1A\u672A\u5C31\u7EEA" : rejection === 401 ? "\u767B\u5F55\u5DF2\u5931\u6548\uFF0C\u8BF7\u91CD\u65B0\u6253\u5F00\u5DE5\u4F5C\u53F0" : "\u9700\u8981\u672C\u5730\u5DE5\u4F5C\u53F0\u6240\u6709\u8005\u6743\u9650"
            })
          );
          return;
        }
        const method = req.method ?? "GET";
        if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) {
          res.writeHead(405);
          res.end();
          return;
        }
        if (method !== "GET" && (req.headers["x-hgdb-request"] !== "1" || !req.headers["content-type"]?.startsWith("application/json"))) {
          res.writeHead(403);
          res.end(
            JSON.stringify({
              code: "NO_PERMISSION",
              message: "\u8BF7\u6C42\u6765\u6E90\u6821\u9A8C\u5931\u8D25"
            })
          );
          return;
        }
        if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) {
          res.writeHead(403);
          res.end();
          return;
        }
        const rawUrl = req.url ?? "";
        const target = rawUrl.startsWith("http") ? (() => {
          const parsed = new URL(rawUrl);
          return (parsed.pathname + parsed.search).replace(/^\/hgdb/, "");
        })() : rawUrl.replace(/^\/hgdb/, "");
        if (method === "GET" && target.startsWith("/api/v1/events/stream")) {
          const ac = new AbortController();
          const abortQuietly = () => {
            try {
              ac.abort();
            } catch {
            }
          };
          req.on("close", abortQuietly);
          try {
            if (!launcher) throw new Error("Java \u670D\u52A1\u5C1A\u672A\u5C31\u7EEA");
            const rawLast = req.headers["last-event-id"];
            const upstream = await launcher.requestStream(
              target,
              ac.signal,
              typeof rawLast === "string" ? rawLast : void 0
            );
            if (!upstream.ok || !upstream.body) {
              res.writeHead(upstream.status || 502, {
                "Content-Type": "application/json; charset=utf-8"
              });
              res.end(await upstream.text());
              return;
            }
            res.writeHead(200, {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-store",
              Connection: "keep-alive",
              "X-Accel-Buffering": "no"
            });
            const source = Readable.fromWeb(
              upstream.body
            );
            source.on("error", () => {
              source.destroy();
              res.destroy();
            });
            res.on("close", () => {
              source.destroy();
              abortQuietly();
            });
            source.pipe(res);
          } catch (error) {
            if (res.headersSent) {
              res.destroy();
              return;
            }
            res.writeHead(502);
            res.end(
              JSON.stringify({
                code: "JAVA_UNAVAILABLE",
                message: error instanceof Error && error.message ? error.message : "Java \u670D\u52A1\u4E0D\u53EF\u7528\uFF0C\u4E8B\u4EF6\u6D41\u6682\u4E0D\u53EF\u7528"
              })
            );
          }
          return;
        }
        if (target.startsWith("/api/v1/runtime/service")) {
          if (method === "GET") {
            res.writeHead(200);
            res.end(JSON.stringify({ code: "OK", data: report() }));
            return;
          }
          if (method === "POST" && target.endsWith("/restart")) {
            try {
              if (provisioning) throw new Error("\u6B63\u5728\u5B89\u88C5\u8FD0\u884C\u73AF\u5883\uFF0C\u8BF7\u7A0D\u5019");
              if (!launcher) throw new Error("\u672C\u5730\u670D\u52A1\u5C1A\u672A\u5B89\u88C5");
              await launcher.restart();
              res.writeHead(200);
              res.end(JSON.stringify({ code: "OK", data: report() }));
            } catch (error) {
              res.writeHead(409);
              res.end(
                JSON.stringify({
                  code: "RESTART_FAILED",
                  message: error instanceof Error ? error.message : "\u91CD\u542F\u5931\u8D25",
                  data: report()
                })
              );
            }
            return;
          }
          if (method === "POST" && target.endsWith("/provision")) {
            if (provisioning) {
              res.writeHead(409);
              res.end(
                JSON.stringify({
                  code: "PROVISIONING",
                  message: "\u6B63\u5728\u5B89\u88C5\u8FD0\u884C\u65F6\uFF0C\u8BF7\u7A0D\u5019",
                  data: report()
                })
              );
              return;
            }
            if (!supported) {
              res.writeHead(409);
              res.end(JSON.stringify({ code: "UNSUPPORTED_PLATFORM", message: "\u5F53\u524D\u7CFB\u7EDF\u6216 CPU \u4E0D\u53D7\u652F\u6301" }));
              return;
            }
            prepareRuntime();
            res.writeHead(202);
            res.end(JSON.stringify({ code: "OK", data: report() }));
            return;
          }
          res.writeHead(405);
          res.end();
          return;
        }
        try {
          if (!launcher) {
            const installing = startupError !== void 0;
            res.writeHead(503, { "Retry-After": "2" });
            res.end(
              JSON.stringify({
                code: installing ? "JAVA_NOT_INSTALLED" : "JAVA_STARTING",
                message: installing ? "\u672C\u5730\u8FD0\u884C\u73AF\u5883\u51C6\u5907\u5931\u8D25\uFF0C\u8BF7\u91CD\u8BD5" : "\u672C\u5730 Java \u670D\u52A1\u6B63\u5728\u542F\u52A8\uFF0C\u8BF7\u7A0D\u5019\u91CD\u8BD5",
                requestId: crypto.randomUUID()
              })
            );
            return;
          }
          const chunks = [];
          let size = 0;
          for await (const chunk of req) {
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            size += bytes.length;
            if (size > 1e6) {
              res.writeHead(413);
              res.end();
              return;
            }
            chunks.push(bytes);
          }
          const rawKey = req.headers["idempotency-key"];
          const response = await launcher.request(
            method,
            target,
            method === "GET" ? void 0 : Buffer.concat(chunks).toString("utf8"),
            typeof rawKey === "string" ? rawKey : void 0
          );
          res.writeHead(response.status);
          res.end(await response.text());
        } catch (error) {
          if (res.headersSent) {
            res.destroy();
            return;
          }
          res.writeHead(502);
          res.end(
            JSON.stringify({
              code: "JAVA_UNAVAILABLE",
              message: error instanceof Error && error.message ? error.message : "Java \u670D\u52A1\u4E0D\u53EF\u7528\uFF0C\u8BF7\u68C0\u67E5\u672C\u5730\u670D\u52A1\u72B6\u6001",
              requestId: crypto.randomUUID(),
              data: null,
              timestamp: (/* @__PURE__ */ new Date()).toISOString()
            })
          );
        }
      }
    }),
    "hgdb: authenticated gateway"
  );
  if (supported && (!resolved || managed && !paths)) prepareRuntime();
}
export {
  Config,
  apply,
  inject,
  name
};
//# sourceMappingURL=host.js.map
