import { request, requestKey } from "../api.ts";
export interface ExportArtifact {
  filename: string;
  mediaType: string;
  contentBase64: string;
  sha256: string;
  manifest: unknown;
}
function save(content: Blob, filename: string) {
  const url = URL.createObjectURL(content);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}
/** Downloads server-pinned versions; unsaved editor text never enters an export. */
export async function exportRevisions(
  path: string,
  format: "SQL" | "ZIP",
  expectedHashes: Record<string, string>,
) {
  const artifact = await request<ExportArtifact>(
    path,
    "POST",
    { format, expectedHashes },
    requestKey(),
  );
  const bytes = Uint8Array.from(atob(artifact.contentBase64), (c) =>
    c.charCodeAt(0),
  );
  const hash = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
  )
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  if (hash !== artifact.sha256) throw new Error("导出校验和不一致，请重新导出");
  save(new Blob([bytes], { type: artifact.mediaType }), artifact.filename);
  if (format === "SQL")
    save(
      new Blob([JSON.stringify(artifact.manifest, null, 2)], {
        type: "application/json;charset=utf-8",
      }),
      artifact.filename + ".manifest.json",
    );
}
