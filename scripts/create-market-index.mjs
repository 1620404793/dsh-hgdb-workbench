import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadArtifact } from "../src/host/download.ts";
import { checkArtifact } from "../src/host/download.ts";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { get as httpGet } from "node:http";
import { get as httpsGet } from "node:https";
import { spawn } from "node:child_process";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";

async function verifyBundledService(release, runtime, temporary) {
  const limit = 64 * 1024 * 1024;
  const tokens = release.dist.integrity.split(/\s+/u).map(token => /^(sha512|sha256)-([A-Za-z0-9+/]+=*)$/u.exec(token)).filter(Boolean);
  const integrity = tokens.find(token => token[1] === "sha512") ?? tokens[0];
  if (!integrity || runtime.service.bundledPath !== "runtime/hgdb-service.jar") throw new Error("npm 制品完整性信息无效");
  const signal = AbortSignal.timeout(120_000);
  let url = release.dist.tarball;
  let response;
  for (let redirects = 0; redirects <= 5; redirects++) {
    checkArtifact({ url, bytes: limit, sha256: "0".repeat(64) });
    response = await new Promise((resolve, reject) => {
      const request = (url.startsWith("https:") ? httpsGet : httpGet)(url, { signal }, resolve);
      request.on("error", reject);
    });
    if (![301, 302, 303, 307, 308].includes(response.statusCode)) break;
    const location = response.headers.location;
    response.destroy();
    if (!location || redirects === 5) throw new Error("npm 制品重定向无效");
    url = new URL(location, url).href;
  }
  if (response.statusCode !== 200) { response.destroy(); throw new Error(`npm 制品下载失败：HTTP ${response.statusCode}`); }
  let bytes = 0;
  const digest = createHash(integrity[1]);
  const archive = join(temporary, "bundle.tgz");
  const counter = new Transform({ transform(chunk, _encoding, callback) {
    bytes += chunk.length;
    if (bytes > limit) return callback(new Error("npm 主包超过 64 MiB"));
    digest.update(chunk); callback(null, chunk);
  } });
  await pipeline(response, counter, createWriteStream(archive, { flags: "wx", mode: 0o600 }), { signal });
  if (digest.digest("base64") !== integrity[2]) throw new Error("npm 制品完整性校验失败");
  const child = spawn(process.platform === "win32" ? "tar.exe" : "tar", ["-xzOf", archive, "package/" + runtime.service.bundledPath],
    { signal, stdio: ["ignore", "pipe", "ignore"] });
  const exit = new Promise((resolve, reject) => { child.on("error", reject); child.on("close", code => code === 0 ? resolve() : reject(new Error("npm 主包缺少 Java 服务"))); });
  const serviceHash = createHash("sha256");
  let serviceBytes = 0;
  const output = new Writable({ write(chunk, _encoding, callback) {
    serviceBytes += chunk.length;
    if (serviceBytes > runtime.service.bytes) return callback(new Error("随包 Java 服务超过锁定大小"));
    serviceHash.update(chunk); callback();
  } });
  try { await Promise.all([exit, pipeline(child.stdout, output, { signal })]); }
  finally { if (child.exitCode === null && child.signalCode === null) child.kill(); }
  if (serviceBytes !== runtime.service.bytes || serviceHash.digest("hex") !== runtime.service.sha256)
    throw new Error("随包 Java 服务 SHA256 不匹配");
}

const root = new URL("../", import.meta.url);
const manifest = JSON.parse(await readFile(new URL("package.json", root), "utf8"));
const registry = new URL("https://registry.npmjs.org/");
const response = await fetch(new URL(encodeURIComponent(manifest.name), registry));
if (!response.ok) throw new Error(`npm 查询失败：HTTP ${response.status}`);
const data = await response.json();
const release = data.versions?.[manifest.version];
const timestamp = Date.parse(data.time?.[manifest.version]);
if (!release || !release.dsh?.bundle || release.private === true || !release.dist?.integrity || !Number.isFinite(timestamp))
  throw new Error("对应 npm Bundle 版本尚未发布，不能生成可安装索引");
const runtime = JSON.parse(await readFile(new URL("contracts/runtime.lock.json", root), "utf8"));
checkArtifact(runtime.service);
const temporary = await mkdtemp(join(tmpdir(), "hgdb-public-release-"));
try {
  if (runtime.service.bundledPath) await verifyBundledService(release, runtime, temporary);
  else await downloadArtifact(runtime.service, join(temporary, "service.jar"));
}
finally { await rm(temporary, { recursive: true, force: true }); }
const index = { format: 1, title: "HGDB Workbench", plugins: [{
  name: manifest.name, title: { en: "HGDB Workbench", zh: "HGDB 工作台" },
  description: manifest.description, homepage: manifest.homepage,
  repository: { url: manifest.repository.url.replace(/\.git$/u, "") },
  versions: [{ version: manifest.version, publishTimestamp: Math.floor(timestamp / 1000),
    source: { type: "npm" }, engines: { dsh: release.engines.dsh } }],
}] };
await writeFile(new URL("index.json", root), JSON.stringify(index, null, 2) + "\n");
const record = new URL("release.json", root);
const previous = JSON.parse(await readFile(record, "utf8"));
await writeFile(record, JSON.stringify({ ...previous, published: true, npmIntegrity: release.dist.integrity }, null, 2) + "\n");
process.stdout.write(`已生成 ${manifest.name}@${manifest.version} 的市场索引\n`);
