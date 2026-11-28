import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const manifest = JSON.parse(await readFile(new URL("package.json", root), "utf8"));
const lock = JSON.parse(await readFile(new URL("dist/runtime.lock.json", root), "utf8"));
const bundled = JSON.parse(await readFile(new URL("runtime/manifest.json", root), "utf8"));
if (manifest.version !== lock.version || lock.service.bundledPath !== "runtime/hgdb-service.jar" ||
    bundled.serviceSha256 !== lock.service.sha256 || JSON.stringify(bundled.platforms) !== JSON.stringify(lock.platforms))
  throw new Error("插件版本与随包服务清单不一致，不能打包");
for (const path of ["runtime/hgdb-service.jar", "runtime/manifest.json"])
  if (!manifest.files?.includes(path)) throw new Error("插件 files 清单缺少随包服务，不能打包");
const jar = new URL(lock.service.bundledPath, root);
const info = await lstat(jar);
if (!info.isFile() || info.size !== lock.service.bytes) throw new Error("随包 Java 服务缺失或大小不符，不能打包");
const digest = createHash("sha256");
for await (const chunk of createReadStream(jar)) digest.update(chunk);
if (digest.digest("hex") !== lock.service.sha256) throw new Error("随包 Java 服务 SHA256 不符，不能打包");
process.stdout.write(`Java 服务 ${manifest.version} 校验通过\n`);
