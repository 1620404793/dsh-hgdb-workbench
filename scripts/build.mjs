import { build } from "esbuild";
import { mkdir, copyFile } from "node:fs/promises";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
const { name: clientId } = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8"),
);
await mkdir("dist", { recursive: true });
// The JDK contract must travel with the installed plugin so a marketplace
// download and the dev checkout resolve the same runtime build.
await copyFile(
  new URL("../contracts/jdk.lock.json", import.meta.url),
  new URL("../dist/jdk.lock.json", import.meta.url),
);
const runtimeLock = new URL("../contracts/runtime.lock.json", import.meta.url);
if (existsSync(runtimeLock)) await copyFile(runtimeLock, new URL("../dist/runtime.lock.json", import.meta.url));
await build({
  entryPoints: { host: "src/host/index.ts", tools: "src/host/tools.ts" },
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  packages: "external",
  outdir: "dist",
  sourcemap: true,
});
// DSH loads classic script artifacts. Only React is provided by DSH's module
// table; every other dependency (notably echarts) is bundled into the client so
// the plugin stays self-contained and does not require a second React instance.
await build({
  entryPoints: { client: "src/client/index.tsx" },
  bundle: true,
  platform: "browser",
  target: "es2023",
  format: "cjs",
  loader: { ".css": "text" },
  external: ["react", "react-dom"],
  outdir: "dist",
  sourcemap: true,
  banner: {
    js: `window.__ModuleLoader__.load({id:${JSON.stringify(clientId)},factory:(require)=>{var module={exports:{}};var exports=module.exports;`,
  },
  footer: { js: "return module.exports;},meta:()=>({})});" },
});
