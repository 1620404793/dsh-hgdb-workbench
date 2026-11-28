/**
 * 操作菜单 Portal 到 <body>，落在 `@scope (.hgdb)` 之外。
 *
 * 任务卡片带 transform（动画残留的单位阵）会创建新的包含块，使 position:fixed
 * 相对卡片而非视口定位，坐标整体偏移卡片左边距（实测偏 305px）。Portal 到 body
 * 能修正坐标，但也因此脱离 sync.css 的 @scope 作用域——那里的规则全部不生效，
 * 菜单会退化成 static 且宽度撑满视口。所以这份样式必须放在 @scope 之外注入。
 */
export const TASK_MENU_CSS = `
.tmenu-portal{position:fixed;z-index:1200;width:172px;max-width:172px;
  background:#fff;border:1px solid #e2e8f0;border-radius:8px;
  box-shadow:0 8px 24px rgba(24,32,48,.14);padding:5px;box-sizing:border-box}
.tmenu-portal .mi{display:flex;align-items:center;justify-content:space-between;
  gap:8px;width:100%;padding:8px 10px;border-radius:5px;font-size:12.5px;
  color:#40526f;text-align:left;background:transparent;border:0;
  cursor:pointer;font-family:inherit;line-height:1.4}
.tmenu-portal .mi:hover{background:#f3f6fb;color:#1f2b3d}
.tmenu-portal .mi:disabled{color:#a9b4c4;cursor:not-allowed}
.tmenu-portal .mi:disabled:hover{background:transparent}
.tmenu-portal .mi.danger{color:#a94442}
.tmenu-portal .mi.danger:hover{background:#fbeceb}
.tmenu-portal .sep{height:1px;background:#edf1f7;margin:4px 2px}
`;

/**
 * CDC 能力阻断弹窗样式。
 *
 * 与操作菜单同理：弹窗 Portal 到 body，落在 `@scope (.hgdb)` 之外，
 * 因此必须单独注入，不能写进 sync.css。
 */
export const CDC_READINESS_CSS = `
.cdc-check-mask{position:fixed;inset:0;z-index:1300;display:flex;align-items:center;
  justify-content:center;padding:24px;background:rgba(24,32,48,.36)}
.cdc-check{width:min(660px,100%);max-height:calc(100vh - 48px);display:flex;
  flex-direction:column;background:#fff;border-radius:12px;overflow:hidden;
  box-shadow:0 18px 48px rgba(24,32,48,.22)}
.cdc-check-h{display:flex;align-items:flex-start;gap:12px;padding:18px 20px 14px;
  border-bottom:1px solid #e8edf4}
.cdc-check-ico{width:34px;height:34px;flex:none;border-radius:9px;background:#fbeceb;
  color:#a32d2d;display:flex;align-items:center;justify-content:center}
.cdc-check-h h3{margin:0 0 3px;font-size:15px;font-weight:500;color:#1f2b3d}
.cdc-check-h p{margin:0;font-size:12.5px;line-height:1.5;color:#66748a}
.cdc-check-b{padding:14px 20px 6px;overflow:auto;flex:1;min-height:0}
.cdc-side{margin-bottom:14px}
.cdc-side-h{display:flex;align-items:center;gap:8px;margin-bottom:9px;flex-wrap:wrap}
.cdc-side-tag{font-size:11px;font-weight:500;padding:2px 7px;border-radius:4px}
.cdc-side-tag.src{background:#e6f1fb;color:#185fa5}
.cdc-side-tag.tgt{background:#faeeda;color:#854f0b}
.cdc-side-name{font-size:12.5px;color:#1f2b3d;min-width:0;overflow:hidden;
  text-overflow:ellipsis;white-space:nowrap}
.cdc-side-sum{font-size:11px;margin-left:auto;white-space:nowrap}
.cdc-side-sum.bad{color:#a32d2d}
.cdc-side-sum.ok{color:#3b6d11}
.cdc-side-err{margin:0 0 8px;font-size:11.5px;color:#a32d2d;line-height:1.5;
  word-break:break-word}
.cdc-checks{border:1px solid #e8edf4;border-radius:8px;overflow:hidden}
.cdc-allpass{margin:0;padding:11px 12px;font-size:12px;color:#3b6d11;background:#f6faf2}
.cdc-item{display:flex;align-items:flex-start;gap:10px;padding:11px 12px;
  background:#fafbfd;border-bottom:1px solid #eef2f7}
.cdc-item:last-child{border-bottom:0}
.cdc-item.soft{background:#fff}
.cdc-dot{width:5px;height:5px;border-radius:50%;margin-top:6px;flex:none}
.cdc-dot.bad{background:#e24b4a}
.cdc-dot.warn{background:#ef9f27}
.cdc-dot.info{background:#85b7eb}
.cdc-item-b{min-width:0;flex:1}
.cdc-item-t{margin:0 0 2px;font-size:12.5px;font-weight:500;color:#1f2b3d}
.cdc-item-d{margin:0;font-size:11.5px;line-height:1.55;color:#66748a;
  word-break:break-word}
.cdc-item-v{margin:6px 0 0;font-size:11.5px;color:#66748a}
.cdc-item-v b{color:#1f2b3d;font-weight:500;font-family:ui-monospace,monospace}
.cdc-cmd{margin:7px 0 0;padding:7px 9px;background:#f2f5fa;border-radius:5px;
  font-family:ui-monospace,monospace;font-size:11px;line-height:1.65;color:#2c3a4f;
  overflow-x:auto;white-space:pre;display:flex;flex-direction:column;gap:1px}
.cdc-cmd code.cm{color:#888780}
.cdc-more{margin-top:7px}
.cdc-more-btn{border:0;background:transparent;padding:2px 0;font-size:11.5px;
  color:#185fa5;cursor:pointer;font-family:inherit}
.cdc-more-btn:hover{text-decoration:underline}
.cdc-more .cdc-item{margin-top:6px;border:1px solid #eef2f7;border-radius:6px}
.cdc-check-f{display:flex;align-items:center;gap:8px;padding:13px 20px;
  border-top:1px solid #e8edf4;background:#fafbfd;flex-wrap:wrap}
.cdc-check-at{font-size:11.5px;color:#93a0b4;margin-right:auto}
.cdc-check-f .btn{font-family:inherit;font-size:12px;padding:6px 13px;border-radius:6px;
  border:1px solid #d6dfeb;background:#fff;color:#40526f;cursor:pointer}
.cdc-check-f .btn:hover:not(:disabled){border-color:#a9b4c4;color:#1f2b3d}
.cdc-check-f .btn:disabled{opacity:.55;cursor:not-allowed}
.cdc-check-f .btn.primary{background:#1f5fa8;border-color:#1f5fa8;color:#fff}
.cdc-check-f .btn.primary:hover:not(:disabled){background:#1a5194}
`;