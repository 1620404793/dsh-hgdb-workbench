import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { readFile, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/**
 * Upper bound for a request waiting on an in-flight JVM launch.
 *
 * <p>冷启动实测约 3–8 秒；取 20 秒足够覆盖慢盘与首包解压，又远小于网关的 150 秒，
 * 保证「启动确实失败」时前端拿到的是可解释的未就绪提示而不是长时间挂起。
 */
const READY_WAIT_MS = 20_000;

export interface LauncherConfig {
  seatunnelHome?: string;
  javaBin: string;
  jarPath: string;
  jarSha256: string;
  dataDir: string;
  startupTimeoutMs: number;
  /** Consecutive automatic restarts allowed before the supervisor gives up. */
  maxRestarts?: number;
  /** Base delay for exponential backoff between restarts. */
  restartBaseMs?: number;
  /** Called whenever observed state changes, so the host can surface it. */
  onStateChange?: (state: RuntimeState) => void;
}

export type RuntimePhase =
  | "STARTING"
  | "UP"
  | "RESTARTING"
  | "FAILED"
  | "STOPPED";

export interface RuntimeState {
  phase: RuntimePhase;
  /** Whether the JVM currently serves requests. */
  available: boolean;
  port?: number;
  restarts: number;
  lastError?: string;
  /** Portable reason code the UI can branch on without string matching. */
  reason?:
    | "JAR_SHA256_MISMATCH"
    | "JAVA_NOT_FOUND"
    | "STARTUP_TIMEOUT"
    | "LOCKED"
    | "EXITED";
}

/**
 * Owns exactly one verified JVM and keeps it alive.
 *
 * Design notes that are easy to get wrong:
 * - Each launch attempt owns its own AbortController. A single shared controller
 *   cannot be reused, because aborting it is permanent.
 * - Failure before readiness is fatal (bad JAR, bad JDK). Only a JVM that became
 *   healthy and then exited is restarted, so a broken install cannot spin.
 * - Restarts back off exponentially and stop at maxRestarts, leaving phase FAILED
 *   so the UI can offer a manual retry instead of looping forever.
 */
export class JavaLauncher {
  private child?: ChildProcess;
  private lifetime = new AbortController();
  private readonly token = randomBytes(32).toString("hex");
  private origin?: string;
  private ready?: Promise<void>;
  private state: RuntimeState = {
    phase: "STOPPED",
    available: false,
    restarts: 0,
  };
  private stopped = false;
  private restartTimer?: NodeJS.Timeout;
  /** Diagnostics sink for the JVM child's stdout/stderr (hgdb-java.log). */
  private javaLog?: import("node:fs").WriteStream;

  constructor(private readonly config: LauncherConfig) {}

  status(): RuntimeState {
    return { ...this.state };
  }

  private setState(patch: Partial<RuntimeState>) {
    this.state = { ...this.state, ...patch };
    this.config.onStateChange?.(this.status());
  }

  start(): Promise<void> {
    this.stopped = false;
    return (this.ready ??= this.launch().catch(async (error) => {
      this.setState({
        phase: "FAILED",
        available: false,
        lastError: error instanceof Error ? error.message : String(error),
        reason: classify(error),
      });
      await this.terminateChild();
      /*
       * 失败后必须清掉缓存的 Promise。
       *
       * <p>{@code ready ??= ...} 会把这一次的 rejected Promise 永久留在字段上，
       * 之后任何 start() 调用都直接拿到同一个失败，永远不会真正重试。
       * 插件 disable 再 enable 时新的 apply 会新建 launcher，所以这个坑在
       * 「同一实例重试」路径上才会暴露——而重启端点恰好走的是 restart()，
       * 它自己清了 ready，于是这条缺陷一直没被发现。
       */
      this.ready = undefined;
      throw error;
    }));
  }

  /** Manual retry after a failed start or an exhausted restart budget. */
  async restart(): Promise<void> {
    await this.terminateChild();
    this.ready = undefined;
    this.lifetime = new AbortController();
    this.stopped = false;
    this.setState({
      phase: "STARTING",
      available: false,
      restarts: 0,
      lastError: undefined,
      reason: undefined,
    });
    await this.start();
  }

  private async launch(): Promise<void> {
    const { config } = this;
    this.setState({ phase: "STARTING", available: false, reason: undefined });
    const jar = await readFile(config.jarPath).catch(() => {
      throw Object.assign(new Error(`Java JAR 不存在：${config.jarPath}`), {
        reason: "JAR_SHA256_MISMATCH",
      });
    });
    const digest = createHash("sha256").update(jar).digest("hex");
    if (digest !== config.jarSha256)
      throw Object.assign(
        new Error("HGDB JAR SHA256 does not match the configured build"),
        { reason: "JAR_SHA256_MISMATCH" },
      );
    this.lifetime.signal.throwIfAborted();
    await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
    // Run an immutable copy so `mvn package` cannot replace a live JVM's classpath.
    const runtimeDir = join(config.dataDir, "runtime");
    await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
    const runtimeJar = join(runtimeDir, `${digest}.jar`);
    try {
      await writeFile(runtimeJar, jar, { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !("code" in error) ||
        error.code !== "EEXIST"
      )
        throw error;
      const installedHash = createHash("sha256")
        .update(await readFile(runtimeJar))
        .digest("hex");
      if (installedHash !== digest)
        throw new Error("HGDB runtime copy failed SHA256 verification");
    }
    this.lifetime.signal.throwIfAborted();
    await this.pruneRuntimeJars(digest);
    const readyFile = join(
      config.dataDir,
      `ready-${process.pid}-${randomBytes(6).toString("hex")}`,
    );
    const child = spawn(config.javaBin, ["-Xmx1024m", "-jar", runtimeJar], {
      env: {
        ...process.env,
        HGDB_DATA_DIR: config.dataDir,
        HGDB_API_TOKEN: this.token,
        HGDB_READY_FILE: readyFile,
        HGDB_PARENT_PID: String(process.pid),
        HGDB_SEATUNNEL_HOME:
          config.seatunnelHome || process.env.HGDB_SEATUNNEL_HOME || "",
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    // JVM stdout/stderr must land somewhere diagnosable: an unexplained 500 in
    // an API response is only actionable if the server-side stack is on disk.
    // One rotating-ish file per data dir; reopened on every launch.
    const javaLogPath = join(config.dataDir, "hgdb-java.log");
    const javaLog = createWriteStream(javaLogPath, { flags: "a" });
    this.javaLog = javaLog;
    javaLog.write(`\n===== launch ${new Date().toISOString()} =====\n`);
    child.stdout?.pipe(javaLog);
    child.stderr?.pipe(javaLog);
    let failure: Error | undefined;
    child.once("error", (error) => {
      failure = Object.assign(error, { reason: "JAVA_NOT_FOUND" });
    });
    // A JVM that was healthy and then died is restarted; one that never became
    // healthy is treated as a broken install and left for manual diagnosis.
    child.once("exit", (code, signal) => {
      if (this.stopped || this.child !== child) return;
      this.child = undefined;
      this.origin = undefined;
      if (this.state.phase !== "UP") return;
      this.scheduleRestart(
        `Java 进程意外退出（code=${String(code)}, signal=${String(signal)}）`,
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
              `HGDB Java exited before readiness: ${String(child.exitCode)}`,
            ),
            { reason: "EXITED" },
          );
        let raw: string | undefined;
        try {
          raw = await readFile(readyFile, "utf8");
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !("code" in error) ||
            error.code !== "ENOENT"
          )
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
              lastError: undefined,
              reason: undefined,
            });
            return;
          }
        }
        await delay(150, undefined, { signal: this.lifetime.signal });
      }
      throw Object.assign(new Error("HGDB Java readiness timed out"), {
        reason: "STARTUP_TIMEOUT",
      });
    } finally {
      await rm(readyFile, { force: true });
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
  private async pruneRuntimeJars(activeDigest: string): Promise<void> {
    const runtimeDir = join(this.config.dataDir, "runtime");
    let entries;
    try {
      entries = await readdir(runtimeDir);
    } catch {
      return;
    }
    const freshWindowMs = 10 * 60 * 1000;
    const now = Date.now();
    await Promise.all(
      entries
        .filter((name) => name.endsWith(".jar") && name !== `${activeDigest}.jar`)
        .map(async (name) => {
          const path = join(runtimeDir, name);
          try {
            const info = await stat(path);
            // A just-installed JAR likely belongs to a parallel instance that
            // has not finished launching yet; let its own launcher prune it.
            if (now - info.mtimeMs < freshWindowMs) return;
            await rm(path, { force: true });
          } catch {
            // Unreadable or already removed: leave it for the next launch.
          }
        }),
    );
  }

  /** Exponential backoff with a hard cap on consecutive restarts. */
  private scheduleRestart(reason: string) {
    const max = this.config.maxRestarts ?? 5;
    const base = this.config.restartBaseMs ?? 1000;
    if (this.state.restarts >= max) {
      this.setState({
        phase: "FAILED",
        available: false,
        lastError: `${reason}；已自动重启 ${this.state.restarts} 次后停止`,
        reason: "EXITED",
      });
      return;
    }
    const attempt = this.state.restarts + 1;
    const wait = Math.min(base * 2 ** (attempt - 1), 30_000);
    this.setState({
      phase: "RESTARTING",
      available: false,
      restarts: attempt,
      lastError: reason,
      reason: "EXITED",
    });
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      if (this.stopped) return;
      this.lifetime = new AbortController();
      this.ready = this.launch().catch((error) => {
        this.setState({
          phase: "FAILED",
          available: false,
          lastError: error instanceof Error ? error.message : String(error),
          reason: classify(error),
        });
      });
    }, wait);
    this.restartTimer.unref?.();
  }

  /**
   * Rejects malformed paths. Kept separate from readiness so a bad path still fails
   * fast, while a correct path can wait for the JVM instead of being rejected.
   */
  private assertPath(path: string): void {
    if (
      !path.startsWith("/api/v1/") ||
      path.includes("..") ||
      path.includes("\\") ||
      path.includes("#")
    )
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
  private async endpoint(signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) throw signal.reason;
    if (!this.origin && this.ready) {
      const timeout = AbortSignal.timeout(READY_WAIT_MS);
      const signals = signal
        ? [this.lifetime.signal, signal, timeout]
        : [this.lifetime.signal, timeout];
      try {
        await Promise.race([
          this.ready.catch(() => undefined),
          new Promise<void>((_, reject) => {
            const abort = AbortSignal.any(signals);
            if (abort.aborted) reject(abort.reason);
            else abort.addEventListener("abort", () => reject(abort.reason), { once: true });
          }),
        ]);
      } catch {
        // 启动失败/超时都落到下面统一判定，避免把内部错误直接透给前端。
      }
    }
    if (!this.origin)
      throw new Error("本地 Java 服务尚未就绪，请稍后重试或在工作台重新安装运行时");
    return this.origin;
  }

  /** Makes a bounded request to this JVM; arbitrary hosts cannot be selected. */
  async request(
    method: string,
    path: string,
    body?: string,
    idempotencyKey?: string,
  ): Promise<Response> {
    this.assertPath(path);
    const origin = await this.endpoint();
    return fetch(origin + path, {
      method,
      body,
      redirect: "error",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      // 网关超时必须 ≥ 后端愿意等待的时间，否则后端辛苦算完的结果会被中途掐断，
      // 前端只看到一句没有信息量的 JAVA_UNAVAILABLE：
      //   前端 saveTask 120s / 后端计划编译 90s / 这里原本 60s —— 最短的一环否决了全部。
      // 取 150s 覆盖后端 90s 编译窗口并留出余量，同时仍能在真正卡死时及时释放连接。
      signal: AbortSignal.any([
        this.lifetime.signal,
        AbortSignal.timeout(150_000),
      ]),
    });
  }

  /**
   * Streaming variant for long-lived SSE responses. Unlike `request`, it carries
   * no 60s ceiling — the upstream lives as long as the browser connection does,
   * and is aborted through `clientSignal` when the client disconnects.
   */
  async requestStream(
    path: string,
    clientSignal: AbortSignal,
    lastEventId?: string,
  ): Promise<Response> {
    this.assertPath(path);
    const origin = await this.endpoint(clientSignal);
    return fetch(origin + path, {
      method: "GET",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: "text/event-stream",
        ...(lastEventId ? { "Last-Event-ID": lastEventId } : {}),
      },
      signal: AbortSignal.any([this.lifetime.signal, clientSignal]),
    });
  }

  private async terminateChild(): Promise<void> {
    const child = this.child;
    if (
      !child ||
      child.pid === undefined ||
      child.exitCode !== null ||
      child.signalCode !== null
    ) {
      this.child = undefined;
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
      }, 5000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      // SIGTERM lets the JVM release the data-directory lock via its shutdown hook.
      child.kill("SIGTERM");
    });
    this.javaLog?.end();
    this.javaLog = undefined;
    this.child = undefined;
    this.origin = undefined;
  }

  async close(): Promise<void> {
    this.stopped = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    this.lifetime.abort();
    await this.terminateChild();
    this.setState({ phase: "STOPPED", available: false });
  }
}

function classify(error: unknown): RuntimeState["reason"] {
  if (error && typeof error === "object" && "reason" in error)
    return (error as { reason: RuntimeState["reason"] }).reason;
  if (error instanceof Error && /ENOENT/u.test(error.message))
    return "JAVA_NOT_FOUND";
  return "EXITED";
}
