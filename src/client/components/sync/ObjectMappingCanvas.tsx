import { ConditionEditor } from "./ConditionEditor.tsx";
import { conditionLabel } from "../../syncClient.ts";
import { Pager, type PageResult } from "./SyncEvidence.tsx";
import { FieldMappingModal } from "./FieldMappingModal.tsx";
import React, {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { requestKey, type Datasource } from "../../api.ts";
import {
  catalogTables,
  objectColumns,
  type ColumnMapping,
  type ObjectColumn,
  type ScopeTableItem,
  type TableMapping,
} from "../../syncClient.ts";
import { mappedConverter, mappedTargetType } from "./mappingTypes.ts";

type Side = "source" | "target";

interface MapNode {
  id: string;
  side: Side;
  schema: string;
  name: string;
  x: number;
  y: number;
  rows?: number | null;
}

interface MapLink {
  sourceId: string;
  targetId: string;
}

const NODE_W = 188;
const NODE_H = 60;
/**
 * 增量条件胶囊的宽度与半宽。
 *
 * <p>必须与 workspace.css 的 `.om-node.condition{width}` 保持一致：连线要在胶囊左右两侧
 * 精确断开，写死 94（188/2）会在胶囊收窄后留下空隙或压进文字。
 */
const COND_W = 132;
const COND_HALF = COND_W / 2;
const ROW_GAP = 78;
const ZOOM_MIN = 0.4;
const ZOOM_MAX = 2;
const ZOOM_STEP = 0.1;

const nodeId = (side: Side, schema: string, name: string) =>
  `${side}:${schema}.${name}`;

function splitTable(value: string): { schema: string; name: string } {
  const index = value.indexOf(".");
  return index < 0
    ? { schema: "", name: value }
    : { schema: value.slice(0, index), name: value.slice(index + 1) };
}

function defaultColumns(
  source: ObjectColumn[],
  target: ObjectColumn[],
  targetType?: string,
): ColumnMapping[] {
  const actual = new Map(
    target.map((column) => [column.name.toUpperCase(), column]),
  );
  return source.map((column) => {
    const matched = actual.get(column.name.toUpperCase());
    const type = matched?.type ?? mappedTargetType(column.type, targetType);
    return {
      sourceColumn: column.name,
      targetColumn: column.name,
      targetType: type,
      converter: mappedConverter(column.type, type),
      ignored: false,
      key: false,
    };
  });
}

export function ObjectMappingCanvas({
  mode = "FULL",
  sourceDatasource,
  targetDatasource,
  sourceSchema,
  targetSchema,
  sourceNamespaces = [],
  targetNamespaces = [],
  tables,
  onTables,
  onColumns,
}: {
  mode?: string;
  sourceDatasource?: Datasource;
  targetDatasource?: Datasource;
  sourceSchema: string;
  targetSchema: string;
  sourceNamespaces?: string[];
  targetNamespaces?: string[];
  tables: TableMapping[];
  onTables: (next: TableMapping[]) => void;
  onColumns: (sourceTable: string, columns: ColumnMapping[]) => void;
}) {
  const incremental = mode === "CONDITION_INCREMENTAL";
  const cdc = mode === "CDC";
  const [conditionSource, setConditionSource] = useState("");
  const markerId = useId().replace(/:/g, "");
  const [sourceNs, setSourceNs] = useState(sourceSchema);
  const [targetNs, setTargetNs] = useState(targetSchema);

  /**
   * 上游 Schema 变化时跟随（例如用户在范围面板切了 Schema）。
   *
   * <p>必须用 effect 同步而不是只靠 `useState` 初值：初值只在挂载时算一次，
   * 之后上游换成别的 Schema，画布会一直停在旧值，显示与下拉不一致。
   * 依赖的是 props 而非本地 state，所以画布内部自己的下拉选择不会被顶掉。
   */
  useEffect(() => {
    if (sourceSchema) setSourceNs(sourceSchema);
  }, [sourceSchema]);

  useEffect(() => {
    if (targetSchema) setTargetNs(targetSchema);
  }, [targetSchema]);
  const [sourceSearch, setSourceSearch] = useState("");
  const [targetSearch, setTargetSearch] = useState("");
  const [sourcePage, setSourcePage] = useState(0),
    [targetPage, setTargetPage] = useState(0),
    [sourceSize, setSourceSize] = useState(10),
    [targetSize, setTargetSize] = useState(10),
    [sourceResult, setSourceResult] = useState<PageResult>(),
    [targetResult, setTargetResult] = useState<PageResult>();
  const [sourceObjects, setSourceObjects] = useState<ScopeTableItem[]>([]);
  const [targetObjects, setTargetObjects] = useState<ScopeTableItem[]>([]);
  const [objectsLoading, setObjectsLoading] = useState(false);
  const [nodes, setNodes] = useState<MapNode[]>(() =>
    tables.map((table, index) => splitNode(table, index, incremental)).flat(),
  );
  const [links, setLinks] = useState<MapLink[]>(() => initialLinks(tables));
  const [drafts, setDrafts] = useState<Record<string, ColumnMapping[]>>({});
  const [selectedSource, setSelectedSource] = useState("");
  const [drawer, setDrawer] = useState<
    | { mode: "detail"; nodeId: string }
    | { mode: "pair"; sourceId: string; targetId: string }
    | null
  >(null);
  const [notice, setNotice] = useState("");
  const [dragNode, setDragNode] = useState("");
  const dragRef = useRef<{ id: string; dx: number; dy: number } | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const zoomAnchor = useRef<{
    ax: number;
    ay: number;
    left: number;
    top: number;
    ratio: number;
  } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [linkDrag, setLinkDrag] = useState<{
    sourceId: string;
    x: number;
    y: number;
    overId: string;
  } | null>(null);
  const linkDragRef = useRef<{ sourceId: string; overId: string } | null>(
    null,
  );

  useEffect(() => {
    if (!sourceDatasource) {
      setSourceObjects([]);
      return;
    }
    let alive = true;
    setObjectsLoading(true);
    void catalogTables(
      sourceDatasource.id,
      sourceNs,
      sourceSearch,
      sourcePage * sourceSize,
      sourceSize,
    )
      .then((page) => {
        if (alive) {
          setSourceObjects(page.items);
          setSourceResult(page);
          setSourcePage(page.page);
        }
      })
      .catch(() => alive && setSourceObjects([]))
      .finally(() => alive && setObjectsLoading(false));
    return () => {
      alive = false;
    };
  }, [sourceDatasource?.id, sourceNs, sourceSearch, sourcePage, sourceSize]);

  useEffect(() => {
    if (!targetDatasource) {
      setTargetObjects([]);
      return;
    }
    let alive = true;
    void catalogTables(
      targetDatasource.id,
      targetNs,
      targetSearch,
      targetPage * targetSize,
      targetSize,
    )
      .then((page) => {
        if (alive) {
          setTargetObjects(page.items);
          setTargetResult(page);
          setTargetPage(page.page);
        }
      })
      .catch(() => alive && setTargetObjects([]));
    return () => {
      alive = false;
    };
  }, [targetDatasource?.id, targetNs, targetSearch, targetPage, targetSize]);

  useEffect(() => {
    if (!selectedSource) return;
    const clear = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSelectedSource("");
    };
    window.addEventListener("keydown", clear);
    return () => window.removeEventListener("keydown", clear);
  }, [selectedSource]);

  const included = useMemo(
    () => new Set(tables.map((table) => table.sourceTable)),
    [tables],
  );
  const linkOf = (nodeIdValue: string, side: Side) =>
    links.find((link) =>
      side === "source"
        ? link.sourceId === nodeIdValue
        : link.targetId === nodeIdValue,
    );

  function addNode(side: Side, object: ScopeTableItem, x: number, y: number) {
    const id = nodeId(side, object.namespace, object.name);
    if (nodes.some((node) => node.id === id)) return;
    setNodes((current) => [
      ...current,
      {
        id,
        side,
        schema: object.namespace,
        name: object.name,
        rows: object.estimatedRows,
        x: Math.max(8, x),
        y: Math.max(8, y),
      },
    ]);
    setNotice(
      side === "source"
        ? `${object.name} 已加入画布，单击它再单击目标对象即可配对`
        : `${object.name} 已加入画布，配对后双击节点配置字段`,
    );
  }

  /**
   * 移除画布节点。
   *
   * <p>已配对的两个节点是一个映射的两端：只删其中一端会留下一个「另一侧没有对象」的孤立节点，
   * 而 `tables` 里的映射记录又必须跟着源表走，状态会自相矛盾。所以点任意一端的 ×，都成对移除
   * ——这正是用户对「取消匹配」的预期，也避免只删 Sink 后源表仍留在迁移清单里。
   */
  function removeNode(id: string) {
    const related = links.filter(
      (link) => link.sourceId === id || link.targetId === id,
    );
    // 成对移除的对象集合：自己 + 所有配对的对端。
    const doomed = new Set<string>([id]);
    for (const link of related) {
      doomed.add(link.sourceId);
      doomed.add(link.targetId);
    }
    setLinks((current) =>
      current.filter((link) => !doomed.has(link.sourceId) && !doomed.has(link.targetId)),
    );
    setNodes((current) => current.filter((item) => !doomed.has(item.id)));
    // 迁移清单按源表记录：把这次涉及的每个源表都撤掉，避免残留半条映射。
    const droppedSources = new Set<string>();
    for (const link of related) {
      const sourceNode = nodes.find((item) => item.id === link.sourceId);
      if (sourceNode) droppedSources.add(`${sourceNode.schema}.${sourceNode.name}`);
    }
    if (droppedSources.size > 0) {
      onTables(tables.filter((table) => !droppedSources.has(table.sourceTable)));
      setNotice(`已取消匹配并移除 ${[...droppedSources].join("、")}`);
    } else {
      setNotice("已从画布移除该对象");
    }
    setDrawer(null);
  }

  function pickNode(node: MapNode) {
    if (node.side === "source") {
      if (linkOf(node.id, "source")) {
        setSelectedSource("");
        setNotice("该源对象已配对，双击节点可查看字段映射");
        return;
      }
      setSelectedSource((current) => (current === node.id ? "" : node.id));
      return;
    }
    if (!selectedSource) {
      setNotice("先单击左侧源对象，或从源节点尾部端口拖出箭头到目标节点");
      return;
    }
    connect(selectedSource, node.id);
  }

  async function loadPairColumns(from: MapNode, to: MapNode) {
    setDrawer({ mode: "pair", sourceId: from.id, targetId: to.id });
  }

  function pairColumns(sourceId: string): ColumnMapping[] {
    const node = nodes.find((item) => item.id === sourceId);
    if (!node) return [];
    const table = tables.find(
      (item) => item.sourceTable === `${node.schema}.${node.name}`,
    );
    return drafts[sourceId] ?? table?.columns ?? [];
  }

  function writePair(sourceId: string, columns: ColumnMapping[]) {
    const node = nodes.find((item) => item.id === sourceId);
    if (!node) return;
    setDrafts((current) => ({ ...current, [sourceId]: columns }));
    onColumns(`${node.schema}.${node.name}`, columns);
  }

  function dropFromTask(sourceTable: string) {
    onTables(tables.filter((table) => table.sourceTable !== sourceTable));
  }

  function toggleInclude(sourceId: string, next: boolean) {
    const node = nodes.find((item) => item.id === sourceId);
    const link = links.find((item) => item.sourceId === sourceId);
    const targetNode = link
      ? nodes.find((item) => item.id === link.targetId)
      : undefined;
    if (!node || !targetNode) return;
    const sourceTable = `${node.schema}.${node.name}`;
    if (!next) {
      dropFromTask(sourceTable);
      return;
    }
    const columns = pairColumns(sourceId);
    const mapping: TableMapping = {
      sourceTable,
      mappingOrigin: "MANUAL",
      targetTable: `${targetNode.schema}.${targetNode.name}`,
      targetAction: "MATCH_EXISTING",
      writeMode: incremental || cdc ? "UPSERT" : "INSERT",
      groupId: requestKey(),
      columns,
    };
    onTables([
      ...tables.filter((table) => table.sourceTable !== sourceTable),
      mapping,
    ]);
    if (columns.length === 0) void loadPairColumns(node, targetNode);
  }

  function startNodeDrag(event: React.PointerEvent, node: MapNode) {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return;
    dragRef.current = {
      id: node.id,
      dx: (event.clientX - rect.left) / zoom - node.x,
      dy: (event.clientY - rect.top) / zoom - node.y,
    };
    setDragNode(node.id);
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  }

  function moveNode(event: React.PointerEvent) {
    const dragging = dragRef.current;
    if (!dragging) return;
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return;
    setNodes((current) =>
      current.map((node) =>
        node.id === dragging.id
          ? {
              ...node,
              x: Math.max(4, (event.clientX - rect.left) / zoom - dragging.dx),
              y: Math.max(4, (event.clientY - rect.top) / zoom - dragging.dy),
            }
          : node,
      ),
    );
  }

  function endNodeDrag() {
    dragRef.current = null;
    setDragNode("");
  }

  /** 从源节点尾部端口拖出箭头：实时跟随指针并命中目标节点 */
  function startLinkDraw(event: React.PointerEvent, node: MapNode) {
    event.stopPropagation();
    if (linkOf(node.id, "source")) {
      setNotice("该源对象已配对，如需改连请先删除原关系");
      return;
    }
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return;
    linkDragRef.current = { sourceId: node.id, overId: "" };
    setSelectedSource("");
    setLinkDrag({
      sourceId: node.id,
      x: (event.clientX - rect.left) / zoom,
      y: (event.clientY - rect.top) / zoom,
      overId: "",
    });
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  }

  function moveLinkDraw(event: React.PointerEvent) {
    const dragging = linkDragRef.current;
    if (!dragging) return;
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return;
    const x = (event.clientX - rect.left) / zoom;
    const y = (event.clientY - rect.top) / zoom;
    const over = nodes.find(
      (node) =>
        node.side === "target" &&
        node.id !== dragging.sourceId &&
        x >= node.x &&
        x <= node.x + NODE_W &&
        y >= node.y &&
        y <= node.y + NODE_H,
    );
    setLinkDrag({ sourceId: dragging.sourceId, x, y, overId: over?.id ?? "" });
    dragging.overId = over?.id ?? "";
  }

  function endLinkDraw(event: React.PointerEvent) {
    const dragging = linkDragRef.current;
    linkDragRef.current = null;
    setLinkDrag(null);
    if (!dragging) return;
    const rect = canvasRef.current?.getBoundingClientRect();
    const x = rect ? (event.clientX - rect.left) / zoom : NaN;
    const y = rect ? (event.clientY - rect.top) / zoom : NaN;
    const over = nodes.find(
      (node) =>
        node.side === "target" &&
        x >= node.x &&
        x <= node.x + NODE_W &&
        y >= node.y &&
        y <= node.y + NODE_H,
    );
    const targetId = over?.id ?? dragging.overId;
    if (targetId) connect(dragging.sourceId, targetId);
    else setNotice("拖到右侧目标节点上松开即可建立映射关系");
  }

  function connect(sourceId: string, targetId: string) {
    if (links.some((link) => link.sourceId === sourceId)) {
      setNotice("该源对象已配对，请先删除原关系");
      return;
    }
    if (links.some((link) => link.targetId === targetId)) {
      setNotice("该目标对象已与其他源对象配对，请先删除原关系");
      return;
    }
    setLinks((current) => [...current, { sourceId, targetId }]);
    const sourceNode = nodes.find((item) => item.id === sourceId);
    const targetNode = nodes.find((item) => item.id === targetId);
    setSelectedSource("");
    setNotice("");
    if (sourceNode && targetNode) {
      if (incremental || cdc)
        onTables([
          ...tables,
          {
            sourceTable: `${sourceNode.schema}.${sourceNode.name}`,
            targetTable: `${targetNode.schema}.${targetNode.name}`,
            targetAction: "MATCH_EXISTING",
            writeMode: "UPSERT",
            columns: [],
            mappingOrigin: "MANUAL",
            groupId: requestKey(),
          },
        ]);
      void loadPairColumns(sourceNode, targetNode);
    }
  }

  function applyZoom(next: number, clientX?: number, clientY?: number) {
    const clamped = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, next));
    const wrap = wrapRef.current;
    if (!wrap) {
      setZoom(clamped);
      return;
    }
    const rect = wrap.getBoundingClientRect();
    // 记录缩放前指针在内容坐标系里的位置，缩放后据此还原滚动偏移
    const ax = (clientX ?? rect.left + wrap.clientWidth / 2) - rect.left;
    const ay = (clientY ?? rect.top + wrap.clientHeight / 2) - rect.top;
    zoomAnchor.current = {
      ax,
      ay,
      left: wrap.scrollLeft,
      top: wrap.scrollTop,
      ratio: clamped / zoom,
    };
    setZoom(clamped);
  }

  useLayoutEffect(() => {
    const anchor = zoomAnchor.current;
    const wrap = wrapRef.current;
    if (!anchor || !wrap) return;
    zoomAnchor.current = null;
    wrap.scrollLeft = (anchor.left + anchor.ax) * anchor.ratio - anchor.ax;
    wrap.scrollTop = (anchor.top + anchor.ay) * anchor.ratio - anchor.ay;
  }, [zoom]);

  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      applyZoom(zoom + (event.deltaY > 0 ? -ZOOM_STEP : ZOOM_STEP), event.clientX, event.clientY);
    };
    wrap.addEventListener("wheel", onWheel, { passive: false });
    return () => wrap.removeEventListener("wheel", onWheel);
  }, [zoom]);

  const canvasWidth = Math.max(
    incremental ? 860 : 552,
    ...nodes.map((node) => node.x + NODE_W + 40),
  );
  const canvasHeight = Math.max(
    380,
    ...nodes.map((node) => node.y + NODE_H + 40),
  );

  const pairList = links
    .map((link) => {
      const from = nodes.find((node) => node.id === link.sourceId);
      const to = nodes.find((node) => node.id === link.targetId);
      return from && to ? { from, to } : null;
    })
    .filter((item): item is { from: MapNode; to: MapNode } => !!item);

  const drawerNode =
    drawer && drawer.mode === "detail"
      ? nodes.find((node) => node.id === drawer.nodeId)
      : undefined;

  return (
    <div className="om">
      <div className="om-toolbar">
        <div>
          <b>对象映射</b>
          <span className="om-priority">人工映射优先</span>
          <span className="small-muted">与范围重复的源表只迁移一次</span>
        </div>
        <div>
          <span className="small-muted">{pairList.length} 组</span>
          <div className="om-zoom" role="group" aria-label="画布缩放">
            <button
              type="button"
              aria-label="缩小画布"
              disabled={zoom <= ZOOM_MIN}
              onClick={() => applyZoom(zoom - ZOOM_STEP)}
            >
              −
            </button>
            <button
              type="button"
              className="om-zoom-value"
              aria-label="重置缩放"
              title="重置为 100%"
              onClick={() => applyZoom(1)}
            >
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              aria-label="放大画布"
              disabled={zoom >= ZOOM_MAX}
              onClick={() => applyZoom(zoom + ZOOM_STEP)}
            >
              +
            </button>
          </div>
          <button
            className="btn sm"
            type="button"
            onClick={() =>
              setNodes((current) =>
                current.map((n, i) => ({
                  ...n,
                  x: n.side === "source" ? 28 : incremental ? 640 : 332,
                  y: 28 + Math.floor(i / 2) * ROW_GAP,
                })),
              )
            }
          >
            整理布局
          </button>
        </div>
      </div>
      <div className="om-stage">
        <aside className="om-side">
          <div className="om-side-h">
            <span className="om-db-icon">S</span>源库对象{" "}
            <small>{sourceDatasource?.type}</small>
          </div>
          <select
            aria-label="源对象 Schema"
            value={sourceNs}
            onChange={(event) => {
              setSourceNs(event.target.value);
              setSourcePage(0);
            }}
          >
            {(sourceNamespaces.length ? sourceNamespaces : [sourceNs]).map(
              (name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ),
            )}
          </select>
          <input
            aria-label="检索源对象"
            placeholder="搜索对象"
            value={sourceSearch}
            onChange={(event) => {
              setSourceSearch(event.target.value);
              setSourcePage(0);
            }}
          />
          <div className="om-list">
            {objectsLoading && <p className="small-muted">读取中…</p>}
            {!objectsLoading && sourceObjects.length === 0 && (
              <p className="small-muted">没有可拖拽的源对象</p>
            )}
            {sourceObjects.map((object) => (
              <button
                key={`${object.namespace}.${object.name}`}
                type="button"
                className="om-object"
                title={`${object.namespace}.${object.name}`}
                onClick={() =>
                  addNode(
                    "source",
                    object,
                    28,
                    28 +
                      nodes.filter((n) => n.side === "source").length * ROW_GAP,
                  )
                }
                draggable
                onDragStart={(event) => {
                  event.dataTransfer.setData(
                    "text/om",
                    JSON.stringify({
                      side: "source",
                      schema: object.namespace,
                      name: object.name,
                    }),
                  );
                  event.dataTransfer.effectAllowed = "copy";
                }}
              >
                <span className="mono">{object.name}</span>
                <span className="small-muted">{object.kind}</span>
              </button>
            ))}
          </div>
          <Pager
            data={sourceResult}
            page={sourcePage}
            size={sourceSize}
            onPage={setSourcePage}
            onSize={setSourceSize}
            compact
          />
        </aside>

        <div className="om-canvas-col">
          <div className="om-canvas-wrap" ref={wrapRef}>
            <div
              className="om-canvas-scaler"
              style={{ width: canvasWidth * zoom, height: canvasHeight * zoom }}
            >
              <div
                ref={canvasRef}
                className="om-canvas"
                style={{
                  width: canvasWidth,
                  height: canvasHeight,
                  transform: `scale(${zoom})`,
                }}
                onDragOver={(event) => event.preventDefault()}
                onDrop={(event) => {
                  event.preventDefault();
                  const raw = event.dataTransfer.getData("text/om");
                  if (!raw) return;
                  const payload = JSON.parse(raw) as {
                    side: Side;
                    schema: string;
                    name: string;
                  };
                  const rect = canvasRef.current?.getBoundingClientRect();
                  if (!rect) return;
                  addNode(
                    payload.side,
                    {
                      namespace: payload.schema,
                      name: payload.name,
                      kind: "",
                      estimatedRows: null,
                    } as ScopeTableItem,
                    (event.clientX - rect.left) / zoom - NODE_W / 2,
                    (event.clientY - rect.top) / zoom - NODE_H / 2,
                  );
                }}
              >
                {nodes.length === 0 && (
                  <div className="om-empty">
                    <b>从左右两侧拖拽对象到画布</b>
                    <span>
                      从源节点尾部端口拖出箭头到目标节点即可配对；双击节点查看详情或配置字段
                    </span>
                  </div>
                )}
                <svg className="om-links" aria-label="对象映射连线">
                  <defs>
                    <marker
                      id={markerId}
                      viewBox="0 0 10 10"
                      refX="9"
                      refY="5"
                      markerWidth="7"
                      markerHeight="7"
                      orient="auto"
                    >
                      <path d="M 0 0 L 10 5 L 0 10 z" fill="currentColor" />
                    </marker>
                  </defs>
                  {pairList.map(({ from, to }) => {
                    const x1 = from.x + NODE_W,
                      y1 = from.y + NODE_H / 2,
                      x2 = to.x,
                      y2 = to.y + NODE_H / 2;
                    const bend = Math.max(48, Math.abs(x2 - x1) * 0.5);
                    return (
                      <g
                        key={from.id + to.id}
                        className="om-link"
                        onDoubleClick={() =>
                          setDrawer({
                            mode: "pair",
                            sourceId: from.id,
                            targetId: to.id,
                          })
                        }
                      >
                        <path
                          d={
                            incremental
                              ? `M${x1},${y1} L${(x1 + x2) / 2 - COND_HALF},${(y1 + y2) / 2} M${(x1 + x2) / 2 + COND_HALF},${(y1 + y2) / 2} L${x2},${y2}`
                              : `M${x1},${y1} C${x1 + bend},${y1} ${x2 - bend},${y2} ${x2},${y2}`
                          }
                          fill="none"
                          markerEnd={`url(#${markerId})`}
                        />
                        <title>
                          {from.schema}.{from.name} → {to.schema}.{to.name}
                        </title>
                        <circle cx={(x1 + x2) / 2} cy={(y1 + y2) / 2} r="4" />
                      </g>
                    );
                  })}
                  {linkDrag &&
                    (() => {
                      const from = nodes.find(
                        (node) => node.id === linkDrag.sourceId,
                      );
                      if (!from) return null;
                      const x1 = from.x + NODE_W,
                        y1 = from.y + NODE_H / 2;
                      const bend = Math.max(36, Math.abs(linkDrag.x - x1) * 0.5);
                      return (
                        <g className="om-link drafting">
                          <path
                            d={`M${x1},${y1} C${x1 + bend},${y1} ${linkDrag.x - bend},${linkDrag.y} ${linkDrag.x},${linkDrag.y}`}
                            fill="none"
                            markerEnd={`url(#${markerId})`}
                          />
                        </g>
                      );
                    })()}
              </svg>
              {incremental &&
                pairList.map(({ from, to }) => {
                  const table = tables.find(
                    (t) => t.sourceTable === `${from.schema}.${from.name}`,
                  );
                  return (
                    <button
                      key={`condition-${from.id}`}
                      type="button"
                      className={`om-node condition ${table?.condition ? "configured" : ""}`}
                      style={{
                        left: (from.x + NODE_W + to.x) / 2 - COND_HALF,
                        top: (from.y + to.y) / 2,
                      }}
                      aria-label={`增量条件 ${from.schema}.${from.name}`}
                      onClick={() =>
                        setConditionSource(`${from.schema}.${from.name}`)
                      }
                    >
                      <span className="om-node-side">Condition</span>
                      <b title={conditionLabel(table?.condition)}>
                        {table?.condition?.field ?? "设置增量条件"}
                      </b>
                      <span className="om-node-schema">
                        {table?.condition
                          ? conditionLabel(table.condition)
                          : "数值 / 时间 · 点击配置"}
                      </span>
                    </button>
                  );
                })}
              {nodes.map((node) => {
                const linked = Boolean(linkOf(node.id, node.side));
                return (
                  <div
                    key={node.id}
                    className={`om-node ${node.side} ${linked ? "linked" : ""} ${
                      selectedSource === node.id ? "picked" : ""
                    } ${dragNode === node.id ? "dragging" : ""} ${
                      linkDrag?.overId === node.id ? "link-target" : ""
                    }`}
                    style={{ left: node.x, top: node.y }}
                    onPointerDown={(event) => startNodeDrag(event, node)}
                    onPointerMove={moveNode}
                    onPointerUp={endNodeDrag}
                    onClick={() => pickNode(node)}
                    onDoubleClick={() => {
                      const link = linkOf(node.id, node.side);
                      if (link) {
                        setDrawer({
                          mode: "pair",
                          sourceId:
                            node.side === "source" ? node.id : link.sourceId,
                          targetId:
                            node.side === "target" ? node.id : link.targetId,
                        });
                      } else {
                        setDrawer({ mode: "detail", nodeId: node.id });
                      }
                    }}
                    role="button"
                    tabIndex={0}
                    aria-label={`${node.side === "source" ? "源节点" : "目标节点"} ${node.schema}.${node.name}`}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        const link = linkOf(node.id, node.side);
                        if (link) setDrawer({ mode: "pair", ...link });
                        else pickNode(node);
                      }
                    }}
                  >
                    <span className="om-node-side">
                      {node.side === "source" ? "Source" : "Sink"}
                    </span>
                    <b className="mono" title={`${node.schema}.${node.name}`}>
                      {node.name}
                    </b>
                    {/* 回滚开关已并入中间的「增量条件」弹窗：Sink 节点只承担
                        「写到哪张表」，条件与回滚属于同一组语义，不该分散在两个节点上。 */}
                    <span className="om-node-schema mono">{node.schema}</span>
                    <button
                      type="button"
                      className="om-node-remove"
                      aria-label={`移除 ${node.name}`}
                      /* 必须拦住 pointerdown：节点容器在 pointerdown 时调用
                         setPointerCapture，指针被捕获到外层 div 后，× 按钮
                         再也收不到 click，表现为「点 × 没反应」。
                         只 stopPropagation 掉 click 是不够的。 */
                      onPointerDown={(event) => {
                        event.stopPropagation();
                      }}
                      onClick={(event) => {
                        event.stopPropagation();
                        removeNode(node.id);
                      }}
                    >
                      ×
                    </button>
                    <span
                      className={`om-port ${node.side === "target" ? "in" : "out"} ${linked ? "on" : ""} ${
                        linkDrag?.sourceId === node.id ? "active" : ""
                      } ${linkDrag?.overId === node.id ? "over" : ""}`}
                      title={
                        node.side === "source"
                          ? "按住拖动到右侧目标节点建立映射"
                          : "目标节点：接收源节点拖出的箭头"
                      }
                      onPointerDown={
                        node.side === "source"
                          ? (event) => startLinkDraw(event, node)
                          : undefined
                      }
                      onPointerMove={
                        node.side === "source" ? moveLinkDraw : undefined
                      }
                      onPointerUp={node.side === "source" ? endLinkDraw : undefined}
                      onClick={(event) => event.stopPropagation()}
                    />
                  </div>
                );
              })}
              </div>
            </div>
          </div>
          {notice && <div className="om-notice" role="status">{notice}</div>}
        </div>

        <aside className="om-side">
          <div className="om-side-h">
            <span className="om-db-icon sink">T</span>目标库对象{" "}
            <small>{targetDatasource?.type}</small>
          </div>
          <select
            aria-label="目标对象 Schema"
            value={targetNs}
            onChange={(event) => {
              setTargetNs(event.target.value);
              setTargetPage(0);
            }}
          >
            {(targetNamespaces.length ? targetNamespaces : [targetNs]).map(
              (name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ),
            )}
          </select>
          <input
            aria-label="检索目标对象"
            placeholder="搜索对象"
            value={targetSearch}
            onChange={(event) => {
              setTargetSearch(event.target.value);
              setTargetPage(0);
            }}
          />
          <div className="om-list">
            {targetObjects.length === 0 && (
              <p className="small-muted">目标库暂无可读对象</p>
            )}
            {targetObjects.map((object) => (
              <button
                key={`${object.namespace}.${object.name}`}
                type="button"
                className="om-object"
                title={`${object.namespace}.${object.name}`}
                onClick={() =>
                  addNode(
                    "target",
                    object,
                    incremental ? 640 : 332,
                    28 +
                      nodes.filter((n) => n.side === "target").length * ROW_GAP,
                  )
                }
                draggable
                onDragStart={(event) => {
                  event.dataTransfer.setData(
                    "text/om",
                    JSON.stringify({
                      side: "target",
                      schema: object.namespace,
                      name: object.name,
                    }),
                  );
                  event.dataTransfer.effectAllowed = "copy";
                }}
              >
                <span className="mono">{object.name}</span>
                <span className="small-muted">{object.kind}</span>
              </button>
            ))}
          </div>
          <Pager
            data={targetResult}
            page={targetPage}
            size={targetSize}
            onPage={setTargetPage}
            onSize={setTargetSize}
            compact
          />
        </aside>
      </div>

      <div className="om-pairs">
        <div className="om-pairs-h">
          <span>已配置对象关系</span>
          <span className="small-muted">
            每组 1 对 1 · 人工字段映射覆盖默认映射
          </span>
        </div>
        {pairList.length === 0 && (
          <p className="small-muted" style={{ padding: "10px 0" }}>
            还没有配对。单击源对象再单击目标对象即可建立关系。
          </p>
        )}
        {pairList.map(({ from, to }) => {
          const sourceTable = `${from.schema}.${from.name}`;
          const columns = pairColumns(from.id);
          const visible = columns.filter((column) => !column.ignored).length;
          return (
            <div
              className={`om-pair-row ${incremental ? "incremental" : ""}`}
              key={`${from.id}-${to.id}`}
            >
              <label className="om-pair-check">
                <input
                  type="checkbox"
                  aria-label={`纳入迁移任务 ${sourceTable}`}
                  checked={included.has(sourceTable)}
                  onChange={(event) =>
                    toggleInclude(from.id, event.target.checked)
                  }
                />
              </label>
              <span className="mono" title={sourceTable}>
                {sourceTable}
              </span>
              <span className="om-pair-arrow">→</span>
              <span
                className="mono"
                title={`${to.schema}.${to.name}`}
              >{`${to.schema}.${to.name}`}</span>
              <span className="small-muted">
                {columns.length ? `${columns.length} 项调整` : "自动映射"}
              </span>
              {!incremental && !cdc && (
                <select
                  aria-label={`映射策略 ${sourceTable}`}
                  disabled={!included.has(sourceTable)}
                  value={
                    tables.find((t) => t.sourceTable === sourceTable)
                      ?.targetAction ?? "MATCH_EXISTING"
                  }
                  onChange={(e) =>
                    onTables(
                      tables.map((t) =>
                        t.sourceTable === sourceTable
                          ? {
                              ...t,
                              mappingOrigin: "MANUAL",
                              targetAction: e.target
                                .value as TableMapping["targetAction"],
                            }
                          : t,
                      ),
                    )
                  }
                >
                  <option value="CREATE_NEW">按任务同名策略</option>
                  <option value="MATCH_EXISTING">追加到已有表</option>
                  <option value="DROP_RECREATE">删除重建</option>
                  <option value="SKIP">跳过</option>
                </select>
              )}
              {cdc && <span className="chip brand">CDC · 合并与删除</span>}
              {incremental && (
                <>
                  <button
                    type="button"
                    className="sy-link"
                    title={conditionLabel(
                      tables.find((t) => t.sourceTable === sourceTable)
                        ?.condition,
                    )}
                    aria-label={`配置条件 ${sourceTable}`}
                    onClick={() => setConditionSource(sourceTable)}
                  >
                    {conditionLabel(
                      tables.find((t) => t.sourceTable === sourceTable)
                        ?.condition,
                    )}
                  </button>
                  <select
                    aria-label={`写入方式 ${sourceTable}`}
                    value={
                      tables.find((t) => t.sourceTable === sourceTable)
                        ?.writeMode ?? "UPSERT"
                    }
                    onChange={(e) =>
                      onTables(
                        tables.map((t) =>
                          t.sourceTable === sourceTable
                            ? {
                                ...t,
                                writeMode: e.target
                                  .value as TableMapping["writeMode"],
                              }
                            : t,
                        ),
                      )
                    }
                  >
                    <option value="UPSERT">合并更新</option>
                    <option value="INSERT">仅追加</option>
                  </select>
                </>
              )}
              <div className="om-pair-actions">
                <button
                  type="button"
                  className="btn sm"
                  aria-label={`配置字段 ${sourceTable}`}
                  onClick={() =>
                    setDrawer({
                      mode: "pair",
                      sourceId: from.id,
                      targetId: to.id,
                    })
                  }
                >
                  配置字段
                </button>
                <button
                  type="button"
                  className="sy-link danger"
                  onClick={() => {
                    setLinks((current) =>
                      current.filter(
                        (link) =>
                          !(
                            link.sourceId === from.id && link.targetId === to.id
                          ),
                      ),
                    );
                    dropFromTask(sourceTable);
                  }}
                >
                  删除
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {conditionSource && sourceDatasource && (
        <ConditionEditor
          datasourceId={sourceDatasource.id}
          sourceTable={conditionSource}
          targetDatasourceId={targetDatasource?.id}
          mapping={tables.find((t) => t.sourceTable === conditionSource)}
          condition={
            tables.find((t) => t.sourceTable === conditionSource)?.condition
          }
          onSave={(condition) =>
            onTables(
              tables.map((t) =>
                t.sourceTable === conditionSource ? { ...t, condition } : t,
              ),
            )
          }
          onClose={() => setConditionSource("")}
        />
      )}
      {drawer && (
        <FieldMappingModal
          node={
            drawer.mode === "detail"
              ? drawerNode
              : nodes.find((node) => node.id === drawer.sourceId)
          }
          otherNode={
            drawer.mode === "pair"
              ? nodes.find((node) => node.id === drawer.targetId)
              : undefined
          }
          datasource={
            drawer.mode === "detail"
              ? drawerNode?.side === "source"
                ? sourceDatasource
                : targetDatasource
              : sourceDatasource
          }
          targetDatasource={targetDatasource}
          cdc={cdc}
          cdcOptions={
            drawer.mode === "pair"
              ? tables.find(
                  (t) =>
                    t.sourceTable ===
                    `${nodes.find((n) => n.id === drawer.sourceId)?.schema}.${nodes.find((n) => n.id === drawer.sourceId)?.name}`,
                )?.cdc
              : undefined
          }
          onCdcOptions={(options) => {
            if (drawer.mode !== "pair") return;
            const n = nodes.find((n) => n.id === drawer.sourceId);
            onTables(
              tables.map((t) =>
                t.sourceTable === `${n?.schema}.${n?.name}`
                  ? { ...t, cdc: options }
                  : t,
              ),
            );
          }}
          columns={
            drawer.mode === "pair" ? pairColumns(drawer.sourceId) : undefined
          }
          onColumns={(columns) =>
            drawer.mode === "pair" && writePair(drawer.sourceId, columns)
          }
          onClose={() => setDrawer(null)}
        />
      )}
    </div>
  );
}

function splitNode(
  table: TableMapping,
  index: number,
  incremental = false,
): MapNode[] {
  const from = splitTable(table.sourceTable);
  const to = splitTable(table.targetTable);
  return [
    {
      id: nodeId("source", from.schema, from.name),
      side: "source",
      schema: from.schema,
      name: from.name,
      x: 28,
      y: 20 + index * ROW_GAP,
    },
    {
      id: nodeId("target", to.schema, to.name),
      side: "target",
      schema: to.schema,
      name: to.name,
      x: incremental ? 640 : 300,
      y: 20 + index * ROW_GAP,
    },
  ];
}

function initialLinks(tables: TableMapping[]): MapLink[] {
  return tables.map((table) => {
    const from = splitTable(table.sourceTable);
    const to = splitTable(table.targetTable);
    return {
      sourceId: nodeId("source", from.schema, from.name),
      targetId: nodeId("target", to.schema, to.name),
    };
  });
}

/**
 * 右侧抽屉：未配对显示对象详情，已配对显示源/目标双联字段列表并支持拖拽匹配。
 */
function MappingDrawer({
  mode,
  node,
  otherNode,
  datasource,
  targetDatasource,
  columns,
  onColumns,
  onClose,
}: {
  mode: "detail" | "pair";
  node?: MapNode;
  otherNode?: MapNode;
  datasource?: Datasource;
  targetDatasource?: Datasource;
  columns?: ColumnMapping[];
  onColumns: (next: ColumnMapping[]) => void;
  onClose: () => void;
}) {
  const [sourceColumns, setSourceColumns] = useState<ObjectColumn[]>([]);
  const [targetColumns, setTargetColumns] = useState<ObjectColumn[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [drag, setDrag] = useState("");
  const [active, setActive] = useState(0);

  const targetNode = mode === "pair" ? otherNode : node;
  const targetSource = mode === "pair" ? targetDatasource : undefined;

  useEffect(() => {
    if (!node || !datasource) {
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    setError("");
    void Promise.all([
      objectColumns(
        datasource.id,
        node.schema,
        node.name,
        node.side === "target",
      ),
      targetNode && targetSource
        ? objectColumns(
            targetSource.id,
            targetNode.schema,
            targetNode.name,
            true,
          ).catch(() => [] as ObjectColumn[])
        : Promise.resolve([] as ObjectColumn[]),
    ])
      .then(([source, target]) => {
        if (!alive) return;
        setSourceColumns(source ?? []);
        setTargetColumns(target ?? []);
      })
      .catch((failure) => alive && setError((failure as Error).message))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [datasource?.id, node?.id, targetNode?.id, targetSource?.id, mode]);

  useEffect(() => {
    if (!columns || columns.length === 0) return;
    const index = columns.findIndex((column) => !column.ignored);
    setActive(index < 0 ? 0 : index);
  }, [columns?.length]);

  const mapped = useMemo(() => {
    const map = new Map<string, string>();
    for (const column of columns ?? [])
      if (!column.ignored && column.targetColumn)
        map.set(column.targetColumn.toUpperCase(), column.sourceColumn);
    return map;
  }, [columns]);

  const kind = mode === "detail" ? (node?.side ?? "source") : "source";

  return (
    <div className="om-drawer-mask" onClick={onClose}>
      <aside
        className="om-drawer"
        role="dialog"
        aria-label={
          mode === "detail"
            ? `对象详情 ${node?.name ?? ""}`
            : `字段映射 ${node?.name ?? ""}`
        }
        onClick={(event) => event.stopPropagation()}
      >
        <header className="om-drawer-h">
          <div>
            <b className="mono">
              {mode === "pair"
                ? `${node?.schema}.${node?.name} → ${otherNode?.schema}.${otherNode?.name}`
                : `${node?.schema}.${node?.name}`}
            </b>
            <span className="small-muted">
              {mode === "pair"
                ? `已配置 ${(columns ?? []).filter((column) => !column.ignored).length} 列`
                : `${kind === "source" ? "源对象" : "目标对象"} · ${
                    sourceColumns.length
                  } 列`}
            </span>
          </div>
          <button type="button" className="btn sm" onClick={onClose}>
            关闭
          </button>
        </header>

        {mode === "detail" && (
          <div className="om-drawer-body">
            {loading && <p className="small-muted">正在读取列信息…</p>}
            {error && <div className="notice danger">{error}</div>}
            <div className="om-detail-meta">
              <span>
                估算行数：
                {typeof node?.rows === "number"
                  ? node.rows.toLocaleString()
                  : "—"}
              </span>
              <span>列数：{sourceColumns.length}</span>
            </div>
            <table className="tbl">
              <thead>
                <tr>
                  <th>列名</th>
                  <th>类型</th>
                  <th>长度</th>
                  <th>可空</th>
                </tr>
              </thead>
              <tbody>
                {sourceColumns.map((column) => (
                  <tr key={column.name}>
                    <td className="mono">{column.name}</td>
                    <td>{column.type}</td>
                    <td>{column.size ?? "—"}</td>
                    <td>{column.nullable === false ? "否" : "是"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {mode === "pair" && (
          <div className="om-drawer-body">
            {loading && <p className="small-muted">正在读取两侧字段…</p>}
            {error && <div className="notice danger">{error}</div>}
            <div className="om-drawer-tip">
              勾选源字段决定是否迁移；把左侧字段拖到右侧目标字段即可匹配，也可直接修改目标列名。
            </div>
            <div className="om-columns">
              <div className="om-columns-pane">
                <div className="om-columns-h">源字段</div>
                <div className="om-columns-list">
                  {(columns ?? []).map((column, index) => (
                    <div
                      key={column.sourceColumn}
                      className={`om-column ${column.ignored ? "ignored" : ""} ${
                        active === index ? "on" : ""
                      }`}
                      draggable={!column.ignored}
                      onDragStart={() => setDrag(column.sourceColumn)}
                      onClick={() => setActive(index)}
                    >
                      <input
                        type="checkbox"
                        aria-label={`迁移 ${column.sourceColumn}`}
                        checked={!column.ignored}
                        onChange={(event) =>
                          onColumns(
                            (columns ?? []).map((item, i) =>
                              i === index
                                ? { ...item, ignored: !event.target.checked }
                                : item,
                            ),
                          )
                        }
                      />
                      <span className="mono">{column.sourceColumn}</span>
                      <input
                        className="om-column-target"
                        aria-label={`目标列 ${node?.schema}.${node?.name}.${column.sourceColumn}`}
                        value={column.targetColumn}
                        placeholder="目标列"
                        onChange={(event) =>
                          onColumns(
                            (columns ?? []).map((item, i) =>
                              i === index
                                ? { ...item, targetColumn: event.target.value }
                                : item,
                            ),
                          )
                        }
                      />
                    </div>
                  ))}
                </div>
              </div>

              <div className="om-columns-pane">
                <div className="om-columns-h">目标字段</div>
                <div className="om-columns-list">
                  {targetColumns.map((column) => {
                    const mappedBy = mapped.get(column.name.toUpperCase());
                    return (
                      <div
                        key={column.name}
                        className={`om-column target ${mappedBy ? "matched" : ""}`}
                        onDragOver={(event) => event.preventDefault()}
                        onDrop={(event) => {
                          event.preventDefault();
                          if (!drag) return;
                          onColumns(
                            (columns ?? []).map((item) =>
                              item.sourceColumn === drag
                                ? {
                                    ...item,
                                    targetColumn: column.name,
                                    ignored: false,
                                  }
                                : item,
                            ),
                          );
                          setDrag("");
                        }}
                      >
                        <span className="mono">{column.name}</span>
                        <span className="om-col-map">
                          {mappedBy ? `← ${mappedBy}` : column.type}
                        </span>
                      </div>
                    );
                  })}
                  {targetColumns.length === 0 && (
                    <p className="small-muted" style={{ padding: 10 }}>
                      目标对象尚不可读，可直接在左侧填写目标列名
                    </p>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}
      </aside>
    </div>
  );
}
