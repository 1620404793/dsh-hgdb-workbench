import React, { useEffect, useState } from "react";
import { request } from "../api.ts";

interface Status {
  available?: boolean;
  provisioning?: boolean;
  progress?: string;
  lastError?: string;
  serviceBundled?: boolean;
  contract?: { supported?: boolean };
}

export function RuntimeSetup({
  initial,
  ready,
}: {
  initial?: Status;
  ready: () => Promise<void>;
}) {
  const [status, setStatus] = useState(initial);
  const [error, setError] = useState("");
  useEffect(() => {
    setStatus(initial);
  }, [initial]);
  useEffect(() => {
    if (!status?.provisioning) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const next = await request<Status>("/runtime/service");
        if (!active) return;
        setStatus(next);
        if (next.available && !next.provisioning) {
          await ready();
          return;
        }
        if (next.provisioning) timer = setTimeout(() => void poll(), 1000);
      } catch (failure) {
        if (active) {
          setError(
            failure instanceof Error ? failure.message : String(failure),
          );
          timer = setTimeout(() => void poll(), 2000);
        }
      }
    }
    timer = setTimeout(() => void poll(), 500);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [Boolean(status?.provisioning)]);

  if (!status || status.available) return null;
  async function install() {
    setError("");
    setStatus((value) => ({ ...value, provisioning: true }));
    try {
      setStatus(
        await request<Status>("/runtime/service/provision", "POST", {}),
      );
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      setStatus((value) => ({ ...value, provisioning: false }));
    }
  }
  const unsupported = status.contract?.supported === false;
  return (
    <div className="hgdb-banner" role="status">
      <span>
        {unsupported
          ? "当前系统或 CPU 暂不支持"
          : status.provisioning
            ? status.progress || "正在安装运行环境…"
          : error || status.lastError ? "运行环境准备失败" : "正在准备运行环境…"}
      </span>{" "}
      {!unsupported && !status.provisioning && (error || status.lastError) && (
        <button onClick={() => void install()}>
          重试
        </button>
      )}
      {(error || status.lastError) && (
        <p role="alert">{error || status.lastError}</p>
      )}
    </div>
  );
}
