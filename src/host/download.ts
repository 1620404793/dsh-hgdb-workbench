import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { get as httpGet, type IncomingMessage } from "node:http";
import { get as httpsGet } from "node:https";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

export interface Artifact {
  url: string;
  bytes: number;
  sha256: string;
}

export function checkArtifact(artifact: Artifact): void {
  const url = new URL(artifact.url);
  const loopback =
    url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (!loopback && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.hash ||
    !Number.isSafeInteger(artifact.bytes) ||
    artifact.bytes <= 0 ||
    !/^[a-f0-9]{64}$/u.test(artifact.sha256)
  )
    throw new Error("运行时制品清单无效");
}

function open(url: string, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const request = (url.startsWith("https:") ? httpsGet : httpGet)(
      url,
      { signal },
      resolve,
    );
    request.setTimeout(60_000, () =>
      request.destroy(new Error("运行时下载超时")),
    );
    request.on("error", reject);
  });
}

export async function downloadArtifact(
  artifact: Artifact,
  destination: string,
  signal?: AbortSignal,
  progress?: (received: number, total: number) => void,
): Promise<void> {
  checkArtifact(artifact);
  const cancel = AbortSignal.any([
    AbortSignal.timeout(20 * 60_000),
    ...(signal ? [signal] : []),
  ]);
  let url = artifact.url;
  let response: IncomingMessage | undefined;
  for (let redirects = 0; redirects <= 5; redirects++) {
    response = await open(url, cancel);
    if (![301, 302, 303, 307, 308].includes(response.statusCode ?? 0)) break;
    const location = response.headers.location;
    response.destroy();
    if (!location || redirects === 5) throw new Error("运行时下载重定向无效");
    url = new URL(location, url).href;
    checkArtifact({ ...artifact, url });
  }
  if (!response || response.statusCode !== 200) {
    response?.destroy();
    throw new Error(`运行时下载失败：HTTP ${response?.statusCode}`);
  }
  const digest = createHash("sha256");
  let received = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      if (received > artifact.bytes)
        return callback(new Error("运行时下载超过锁定大小"));
      digest.update(chunk);
      progress?.(received, artifact.bytes);
      callback(null, chunk);
    },
  });
  let created = false;
  const output = createWriteStream(destination, { flags: "wx", mode: 0o600 });
  output.on("open", () => {
    created = true;
  });
  try {
    await pipeline(response, counter, output, { signal: cancel });
    if (received !== artifact.bytes || digest.digest("hex") !== artifact.sha256)
      throw new Error("运行时制品大小或 SHA256 不匹配");
  } catch (error) {
    if (created) await rm(destination, { force: true });
    throw error;
  }
}
