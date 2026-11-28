import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadArtifact } from "../src/host/download.ts";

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
const temporary = await mkdtemp(join(tmpdir(), "hgdb-public-release-"));
try { await downloadArtifact(runtime.service, join(temporary, "service.jar")); }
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
