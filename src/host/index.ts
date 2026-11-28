import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-host-webserver";
import z from "@deepseek-ai/schemastery";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ownerRequestRejection, type GatewayPeer } from "./gateway-auth.ts";
import type { IncomingMessage, ServerResponse } from "node:http";
import { loadRuntimeLock, provisionRuntime, resolveRuntime } from "./runtime.ts";
import {
  JavaLauncher,
  type LauncherConfig,
  type RuntimeState,
} from "./launcher.ts";
import {
  JdkMissingError,
  loadContract,
  platformKey,
  probeSystemJdk,
  provisionJdk,
  resolveJdk,
  type ResolvedJdk,
} from "./jdk.ts";

export const name = "hgdb-workspace";
export const inject = ["webServer", "connection"];
export const Config = z.object({
  // Optional: when installed from a marketplace there is no dev checkout to
  // inherit HGDB_JAVA_BIN from, so the runtime comes from the locked contract
  // and is provisioned on demand instead of failing the plugin load.
  javaBin: z.string(),
  jarPath: z.string(),
  jarSha256: z.string(),
  seatunnelHome: z.string(),
  dataDir: z.string().required(),
  startupTimeoutMs: z.natural().min(1000).max(180000).default(60000),
  /** Shared JDK cache; defaults to a sibling of the data directory. */
  jdkCacheDir: z.string(),
  /** A developer checkout's .runtime, used only when the cache is empty. */
  checkoutDir: z.string(),
});

declare module "@deepseek-ai/cordis" {
  interface Context {
    hgdbGateway: {
      request(
        method: string,
        path: string,
        body?: string,
        key?: string,
      ): Promise<Response>;
    };
  }
}

interface RuntimeReport {
  phase: RuntimeState["phase"];
  available: boolean;
  port?: number;
  restarts: number;
  lastError?: string;
  reason?: RuntimeState["reason"];
  jdk?: {
    source: ResolvedJdk["source"];
    version: string;
    exact: boolean;
    javaBin: string;
  };
  contract: {
    vendor: string;
    version: string;
    implementorVersion: string;
    platform: string;
    supported: boolean;
  };
  /** Set when no runtime exists yet and provisioning is required. */
  provisionRequired: boolean;
  provisioning: boolean;
  serviceBundled?: boolean;
  progress?: string;
}

/**
 * Registers an owner-only same-origin gateway plus one supervised JVM.
 *
 * A missing JDK is a recoverable state, not a crash: the plugin still loads so the
 * workspace can explain what is wrong and install the locked runtime. Without this,
 * a marketplace install on a machine without Java 17 would fail the whole plugin
 * load with no way to recover from the UI.
 */
export async function apply(
  ctx: Context,
  config: LauncherConfig & { jdkCacheDir?: string; checkoutDir?: string },
): Promise<void> {
  const platform = platformKey();
  const linuxGlibc = process.platform !== "linux" || Boolean(
    (process.report.getReport() as { header?: { glibcVersionRuntime?: string } }).header?.glibcVersionRuntime);
  let serviceBundled = false;
  // Platform packages contain the service, sync engine and one native JDK.
  const bundledRoot = fileURLToPath(new URL("../runtime/", import.meta.url));
  try {
    const manifest = JSON.parse(
      await readFile(join(bundledRoot, "manifest.json"), "utf8"),
    );
    const matches = manifest.platform
      ? manifest.platform === `${process.platform}-${process.arch}`
      : Array.isArray(manifest.platforms) && manifest.platforms.includes(platform) && linuxGlibc;
    if (!matches)
      throw new Error("插件发行包与当前操作系统或 CPU 架构不匹配");
    serviceBundled = true;
    config = {
      ...config,
      jarPath: config.jarPath || join(bundledRoot, "hgdb-service.jar"),
      jarSha256: config.jarSha256 || manifest.serviceSha256,
      seatunnelHome:
        config.seatunnelHome ||
        process.env.HGDB_SEATUNNEL_HOME ||
        join(bundledRoot, "seatunnel"),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const contract = await loadContract();
  const runtimeLock = await loadRuntimeLock();
  const managed = !config.jarPath && Boolean(runtimeLock);
  const runtimeRoot = join(config.dataDir, "..", "runtime-cache");
  const paths = managed && runtimeLock ? await resolveRuntime(runtimeRoot, runtimeLock) : undefined;
  if (paths) config = { ...config, ...paths };
  const supported = Boolean(platform && contract.platforms[platform] &&
    (!managed || (linuxGlibc && runtimeLock?.platforms.includes(platform))));
  const cacheDir = config.jdkCacheDir ?? `${config.dataDir}/../jdk-cache`;

  let launcher: JavaLauncher | undefined;
  let jdk: ResolvedJdk | undefined;
  let startupError: Error | undefined;
  let provisioning = false;
  let progress: string | undefined;
  let disposed = false;
  const cancellation = new AbortController();
  let provisionTask: Promise<void> | undefined;
  const routeAuth = { auth: "required" as const };

  // One disposal registration for the whole plugin lifetime, independent of how
  // many times the JVM is provisioned or restarted.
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
        supported,
      },
      provisioning,
      serviceBundled,
      progress,
    };
  }

  function report(): RuntimeReport {
    if (!launcher)
      return {
        phase: "FAILED",
        available: false,
        restarts: 0,
        lastError: startupError?.message,
        ...baseReport(),
        provisionRequired: true,
      };
    return {
      ...launcher.status(),
      jdk: jdk && {
        source: jdk.source,
        version: jdk.version,
        exact: jdk.exact,
        javaBin: jdk.javaBin,
      },
      ...baseReport(),
      provisionRequired: false,
    };
  }

  /**
   * 启动 JVM，遇到「数据目录已被占用」时重试。
   *
   * <p>为什么必须重试：插件被 disable/enable 时，Cordis 先跑旧 fiber 的 disposer
   * （{@code launcher.close()}，发 SIGTERM 并等进程退出）再执行新的 apply。两步之间
   * 没有跨 fiber 的同步保证，于是新 JVM 可能在旧进程刚收到 SIGTERM、还没执行完
   * shutdown hook 释放 service.lock 时启动，直接撞上
   * {@code IllegalStateException: HGDB 数据目录已有运行中的服务}，退出码 1。
   *
   * <p>实测就是这个原因：日志里 {@code launch 08:14:42} 之后紧跟
   * 「数据目录已有运行中的服务」，而此前 08:14:40 那次启动是成功的。
   *
   * <p>只对这一种错误重试：JAR 校验失败、JDK 缺失都是确定性错误，
   * 重试只会拖长失败时间，反而掩盖真实原因。
   */
  async function startWithLockRetry(target: JavaLauncher, attempts = 6) {
    for (let attempt = 1; ; attempt++) {
      try {
        await target.start();
        return;
      } catch (error) {
        const locked =
          error instanceof Error && /数据目录已有运行中的服务/u.test(error.message);
        if (!locked || attempt >= attempts) throw error;
        // 旧进程的 shutdown hook 正在释放文件锁，退避等待即可。
        // 间隔 250ms 起步，六次累计约 5 秒，与 terminateChild 的 SIGKILL 兜底同量级。
        // start() 失败后会清掉缓存的 Promise，所以下一轮是真正的重启而不是复读同一个错误。
        await delay(250 * attempt);
      }
    }
  }

  /** Points the single launcher at a resolved runtime and starts it. */
  async function boot(resolved: ResolvedJdk) {
    if (disposed) throw new Error("插件已停用");
    jdk = resolved;
    // The resolved javaBin may differ from the previous attempt, so a launcher
    // cannot be reused across provision/restart cycles.
    await launcher?.close();
    if (disposed) throw new Error("插件已停用");
    launcher = new JavaLauncher({ ...config, javaBin: resolved.javaBin });
    await startWithLockRetry(launcher);
    startupError = undefined;
  }

  // Resolve without downloading. A verified runtime starts immediately; a missing
  // or mismatched one leaves the plugin up in a recoverable state.
  const resolved =
    (await resolveJdk({
      contract,
      managedDir: cacheDir,
      checkoutDir: config.checkoutDir,
      overrideJavaBin: config.javaBin,
    })) ?? (await probeSystemJdk(contract));
  if (resolved && (!managed || (paths && supported))) {
    try {
      await boot(resolved);
    } catch (error) {
      startupError = error instanceof Error ? error : new Error(String(error));
    }
  } else {
    startupError = managed && !supported ? new Error("当前系统或 CPU 不受支持") : managed && !paths
      ? new Error("运行环境尚未安装，请点击「安装运行环境」。") : new JdkMissingError(
      `未找到 ${contract.vendor} ${contract.version}，可在工作台点击「安装运行时」自动获取。`,
      platform ?? `${process.platform}/${process.arch}`,
      contract,
    );
  }

  ctx.provide("hgdbGateway", {
    request: (method, path, body, key) => {
      if (!launcher)
        throw new Error("本地 Java 服务尚未就绪，请先在工作台安装并启动运行时");
      return launcher.request(method, path, body, key);
    },
  });

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: "prefix",
        path: "/hgdb/api/v1",
        ...routeAuth,
        handler: async (req: IncomingMessage, res: ServerResponse, peer?: GatewayPeer) => {
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.setHeader("Cache-Control", "no-store");
          const rejection = ownerRequestRejection(req, peer, ctx.get("connection"));
          if (rejection) {
            res.writeHead(rejection);
            res.end(
              JSON.stringify({
                code: rejection === 503 ? "AUTH_UNAVAILABLE" : "NO_PERMISSION",
                message: rejection === 503
                  ? "宿主身份验证服务尚未就绪"
                  : rejection === 401
                    ? "登录已失效，请重新打开工作台"
                    : "需要本地工作台所有者权限",
              }),
            );
            return;
          }
          const method = req.method ?? "GET";
          // PATCH 用于"改一个字段"的局部更新（改名、改候选 SQL）；缺少它会让这类接口
          // 在代理层就被 405 拒掉，而应用日志里看不到任何痕迹。
          if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) {
            res.writeHead(405);
            res.end();
            return;
          }
          if (
            method !== "GET" &&
            (req.headers["x-hgdb-request"] !== "1" ||
              !req.headers["content-type"]?.startsWith("application/json"))
          ) {
            res.writeHead(403);
            res.end(
              JSON.stringify({
                code: "NO_PERMISSION",
                message: "请求来源校验失败",
              }),
            );
            return;
          }
          if (
            req.headers.origin &&
            new URL(req.headers.origin).host !== req.headers.host
          ) {
            res.writeHead(403);
            res.end();
            return;
          }
          /*
           * req.url 有两种形态：普通路径（/hgdb/api/v1/x?a=b），以及 HTTP/1.1 代理式请求里的
           * 绝对形式（http://host/hgdb/api/v1/x?a=b）。后者在部分客户端/预检重放时出现，
           * 直接 replace(/^\/hgdb/) 匹配不到，会把整串 URL 当成 path 送给 launcher，
           * 于是 assertPath 拒绝、界面收到一个莫名的 502「请求非法」。
           *
           * 关键：抽出 pathname 时必须把 query 原样带上。只取 pathname 会把 ?bucket=...&page=...
           * 整段丢掉，后端收到缺参的请求回 400「请求参数不合法」——这比 502 更隐蔽，
           * 表现为「同一个 URL 接口直接测是好的、走界面就是 400」。
           */
          const rawUrl = req.url ?? "";
          const target = rawUrl.startsWith("http")
            ? (() => {
                const parsed = new URL(rawUrl);
                return (parsed.pathname + parsed.search).replace(/^\/hgdb/, "");
              })()
            : rawUrl.replace(/^\/hgdb/, "");

          // SSE passthrough: the event stream must be piped chunk-by-chunk.
          // The buffered path below would hold the whole response in memory and
          // the 60s request ceiling would kill the connection, so this branch
          // streams the upstream body straight into the browser response.
          if (method === "GET" && target.startsWith("/api/v1/events/stream")) {
            const ac = new AbortController();
            // EventSource 重连/关页会让 req 直接 close；abort() 在信号已被
            // undici 消费后可能同步抛 AbortError，必须吞掉，否则宿主进程会被
            // fatal uncaught exception 带走（浏览器侧表现为整个工作台 502）。
            const abortQuietly = () => {
              try {
                ac.abort();
              } catch {
                /* the stream is already settled */
              }
            };
            req.on("close", abortQuietly);
            try {
              if (!launcher) throw new Error("Java 服务尚未就绪");
              const rawLast = req.headers["last-event-id"];
              const upstream = await launcher.requestStream(
                target,
                ac.signal,
                typeof rawLast === "string" ? rawLast : undefined,
              );
              if (!upstream.ok || !upstream.body) {
                res.writeHead(upstream.status || 502, {
                  "Content-Type": "application/json; charset=utf-8",
                });
                res.end(await upstream.text());
                return;
              }
              res.writeHead(200, {
                "Content-Type": "text/event-stream; charset=utf-8",
                "Cache-Control": "no-store",
                Connection: "keep-alive",
                "X-Accel-Buffering": "no",
              });
              const source = Readable.fromWeb(
                upstream.body as import("stream/web").ReadableStream,
              );
              // abort 之后上游 body 会以 error 事件收尾；pipe 不会转发源错误，
              // 不挂监听就是 unhandled error，同样会击穿宿主进程。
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
                  message:
                    error instanceof Error && error.message
                      ? error.message
                      : "Java 服务不可用，事件流暂不可用",
                }),
              );
            }
            return;
          }

          // Host-owned control endpoints are never proxied, so they still work
          // when the JVM is down or was never installed.
          if (target.startsWith("/api/v1/runtime/service")) {
            if (method === "GET") {
              res.writeHead(200);
              res.end(JSON.stringify({ code: "OK", data: report() }));
              return;
            }
            if (method === "POST" && target.endsWith("/restart")) {
              try {
                if (provisioning) throw new Error("正在安装运行环境，请稍候");
                if (!launcher) throw new Error("本地服务尚未安装");
                await launcher.restart();
                res.writeHead(200);
                res.end(JSON.stringify({ code: "OK", data: report() }));
              } catch (error) {
                res.writeHead(409);
                res.end(
                  JSON.stringify({
                    code: "RESTART_FAILED",
                    message:
                      error instanceof Error ? error.message : "重启失败",
                    data: report(),
                  }),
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
                    message: "正在安装运行时，请稍候",
                    data: report(),
                  }),
                );
                return;
              }
              if (!supported) {
                res.writeHead(409);
                res.end(JSON.stringify({ code: "UNSUPPORTED_PLATFORM", message: "当前系统或 CPU 不受支持" }));
                return;
              }
              provisioning = true;
              startupError = undefined;
              progress = "正在准备运行环境";
              provisionTask = (async () => {
                try {
                  if (managed && runtimeLock && platform) {
                    const installed = await provisionRuntime({ root: runtimeRoot, lock: runtimeLock, platform,
                      signal: cancellation.signal, progress: (value) => { progress = value; } });
                    config = { ...config, ...installed };
                  }
                  let installed = await resolveJdk({ contract, managedDir: cacheDir,
                    overrideJavaBin: config.javaBin, checkoutDir: config.checkoutDir });
                  if (!installed?.exact) installed = await provisionJdk({ contract, managedDir: cacheDir,
                    signal: cancellation.signal, onProgress: (value) => { progress = value; } });
                  progress = "正在启动服务";
                  await boot(installed);
                } catch (error) {
                  startupError = error instanceof Error ? error : new Error(String(error));
                  progress = startupError.message;
                } finally { provisioning = false; }
              })();
              res.writeHead(202);
              res.end(JSON.stringify({ code: "OK", data: report() }));
              return;
            }
            res.writeHead(405);
            res.end();
            return;
          }

          try {
            /*
             * 插件 apply 与界面首屏并行：launcher 要到 boot() 里 new 出来才存在，
             * 这段时间到达的 /overview、/datasources 等请求会命中 `!launcher`。
             * 原实现把它当成「未安装」返回 502 + 一句无信息量的错误，用户每次冷启动
             * 都会先看到一次操作失败弹窗，刷新后又正常——把「还在启动」错报成「不可用」。
             *
             * 这里改为按真实阶段回答：JTK 未解析时是 503 STARTING（可重试），
             * 只有确实没装运行时才是 503 NOT_INSTALLED。两者都不再是 502，
             * 前端据 code 展示「正在启动」而不是「请求失败」。
             */
            if (!launcher) {
              const installing = startupError !== undefined;
              res.writeHead(503, { "Retry-After": "2" });
              res.end(
                JSON.stringify({
                  code: installing ? "JAVA_NOT_INSTALLED" : "JAVA_STARTING",
                  message: installing
                    ? "本地 Java 运行时尚未安装，请在工作台安装后重试"
                    : "本地 Java 服务正在启动，请稍候重试",
                  requestId: crypto.randomUUID(),
                }),
              );
              return;
            }
            const chunks: Buffer[] = [];
            let size = 0;
            for await (const chunk of req) {
              const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              size += bytes.length;
              if (size > 1_000_000) {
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
              method === "GET"
                ? undefined
                : Buffer.concat(chunks).toString("utf8"),
              typeof rawKey === "string" ? rawKey : undefined,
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
                message:
                  error instanceof Error && error.message
                    ? error.message
                    : "Java 服务不可用，请检查本地服务状态",
                requestId: crypto.randomUUID(),
                data: null,
                timestamp: new Date().toISOString(),
              }),
            );
          }
        },
      }),
    "hgdb: authenticated gateway",
  );
}
