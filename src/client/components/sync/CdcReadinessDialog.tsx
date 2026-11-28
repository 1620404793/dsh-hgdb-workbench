import React, { useMemo, useState } from "react";
import { createPortal } from "react-dom";
import type {
  CdcReadiness,
  CdcReadinessCheck,
  CdcReadinessSide,
} from "../../syncClient.ts";

/**
 * CDC 能力阻断弹窗。
 *
 * <p>只在探测返回 `ready=false` 时出现，职责是把「哪个库、缺什么、怎么修」一次说清：
 *
 * <ul>
 *   <li>按源/目标分组成卡片，用户一眼能对应到具体的库；
 *   <li>默认只展开 BLOCKING，WARNING/INFO 折叠——否则次要提示会淹没真正要处理的项；
 *   <li>每条都带可直接执行的命令，并提供一键复制，避免用户去翻文档；
 *   <li>「重新检测」原地重跑，改完配置不必关窗重来。
 * </ul>
 *
 * <p>Portal 到 body：任务卡片带 transform，会在其内部创建包含块，
 * fixed 定位嵌在卡片里会整体偏移（详情见 ProductionTaskList 的同名处理）。
 */
export function CdcReadinessDialog({
  result,
  busy,
  onClose,
  onRecheck,
}: {
  result: CdcReadiness;
  busy: boolean;
  onClose: () => void;
  onRecheck: () => void;
}) {
  /** 折叠状态按 check.code 记录，重新检测后保留用户已展开的项。 */
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const blockingCount = useMemo(
    () =>
      result.sides.reduce(
        (sum, side) =>
          sum + side.checks.filter((c) => c.severity === "BLOCKING").length,
        0,
      ),
    [result],
  );

  /** 复制内容带库名与标题注释，贴进终端时能对应到具体环境。 */
  function allCommands() {
    const blocks: string[] = [];
    for (const side of result.sides) {
      const cmds = side.checks.flatMap((c) => c.commands ?? []);
      if (!cmds.length) continue;
      blocks.push(
        `-- ${side.role === "SOURCE" ? "源库" : "目标库"}：${side.name}（${side.dbType}）`,
        ...cmds,
      );
    }
    return blocks.join("\n");
  }

  async function copyAll() {
    const text = allCommands();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // 剪贴板在非 https / 无权限时会失败：退化成选中文本，让用户手动复制。
      const area = document.createElement("textarea");
      area.value = text;
      document.body.appendChild(area);
      area.select();
      document.execCommand("copy");
      area.remove();
    }
  }

  return createPortal(
    <div
      className="cdc-check-mask"
      role="presentation"
      onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}
    >
      <section
        className="cdc-check"
        role="dialog"
        aria-modal="true"
        aria-labelledby="cdc-check-title"
      >
        <header className="cdc-check-h">
          <span className="cdc-check-ico" aria-hidden="true">
            <svg width="17" height="17" viewBox="0 0 16 16">
              <path
                d="M8 2.2 14.4 13.2H1.6L8 2.2z"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.3"
                strokeLinejoin="round"
              />
              <path
                d="M8 6v3.2"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
              />
              <circle cx="8" cy="11.3" r="0.75" fill="currentColor" />
            </svg>
          </span>
          <div>
            <h3 id="cdc-check-title">无法启用实时 CDC</h3>
            <p>
              {blockingCount > 0
                ? `两端共有 ${blockingCount} 项不满足捕获条件。处理完成后再点「实时 CDC」即可。`
                : "探测未通过，请查看下方明细。"}
            </p>
          </div>
        </header>

        <div className="cdc-check-b">
          {result.sides.map((side) => (
            <SideBlock
              key={side.role + side.datasourceId}
              side={side}
              expanded={expanded}
              onToggle={(code) =>
                setExpanded((prev) => ({ ...prev, [code]: !prev[code] }))
              }
            />
          ))}
        </div>

        <footer className="cdc-check-f">
          <span className="cdc-check-at">
            校验时间 {result.checkedAt.slice(0, 19).replace("T", " ")}
          </span>
          <button type="button" className="btn" disabled={busy} onClick={() => void copyAll()}>
            复制全部命令
          </button>
          <button type="button" className="btn" disabled={busy} onClick={onRecheck}>
            {busy ? "检测中…" : "重新检测"}
          </button>
          <button type="button" className="btn primary" disabled={busy} onClick={onClose}>
            关闭
          </button>
        </footer>
      </section>
    </div>,
    document.body,
  );
}

function SideBlock({
  side,
  expanded,
  onToggle,
}: {
  side: CdcReadinessSide;
  expanded: Record<string, boolean>;
  onToggle: (code: string) => void;
}) {
  const blocking = side.checks.filter((c) => c.severity === "BLOCKING");
  const others = side.checks.filter((c) => c.severity !== "BLOCKING");
  const isSource = side.role === "SOURCE";

  return (
    <div className="cdc-side">
      <div className="cdc-side-h">
        <span className={`cdc-side-tag ${isSource ? "src" : "tgt"}`}>
          {isSource ? "源库" : "目标库"}
        </span>
        <span className="cdc-side-name" title={`${side.datasourceId}`}>
          {side.name} · {side.dbType}
          {side.databaseName ? ` / ${side.databaseName}` : ""}
        </span>
        <span className={`cdc-side-sum ${blocking.length ? "bad" : "ok"}`}>
          {!side.connected
            ? "未连接"
            : blocking.length
              ? `${blocking.length} 项待处理`
              : "检查通过"}
        </span>
      </div>

      {!side.connected && side.connectError && (
        <p className="cdc-side-err">{side.connectError}</p>
      )}

      <div className="cdc-checks">
        {blocking.map((c) => (
          <CheckRow key={c.code} check={c} />
        ))}
        {!blocking.length && side.connected && (
          <p className="cdc-allpass">该侧阻断项已全部满足</p>
        )}
      </div>

      {others.length > 0 && (
        <div className="cdc-more">
          <button type="button" className="cdc-more-btn" onClick={() => onToggle(side.role)}>
            {expanded[side.role] ? "收起" : "展开"} {others.length} 条提示
          </button>
          {expanded[side.role] &&
            others.map((c) => <CheckRow key={c.code} check={c} soft />)}
        </div>
      )}
    </div>
  );
}

function CheckRow({ check, soft }: { check: CdcReadinessCheck; soft?: boolean }) {
  return (
    <div className={`cdc-item${soft ? " soft" : ""}`}>
      <span
        className={`cdc-dot ${check.severity === "BLOCKING" ? "bad" : check.severity === "WARNING" ? "warn" : "info"}`}
        aria-hidden="true"
      />
      <div className="cdc-item-b">
        <p className="cdc-item-t">{check.title}</p>
        <p className="cdc-item-d">{check.detail}</p>
        {(check.currentValue || check.expectedValue) && (
          <p className="cdc-item-v">
            当前 <b>{check.currentValue ?? "—"}</b>
            {check.expectedValue ? (
              <>
                {" "}
                期望 <b>{check.expectedValue}</b>
              </>
            ) : null}
          </p>
        )}
        {check.commands && check.commands.length > 0 && (
          <pre className="cdc-cmd">
            {check.commands.map((line, i) => (
              <code key={i} className={line.trimStart().startsWith("--") ? "cm" : undefined}>
                {line}
              </code>
            ))}
          </pre>
        )}
      </div>
    </div>
  );
}