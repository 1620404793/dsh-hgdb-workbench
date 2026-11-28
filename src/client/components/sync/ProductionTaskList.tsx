import { Overlay } from "./Overlay.tsx";
import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { Datasource } from "../../api.ts";
import { request, requestKey as key } from "../../api.ts";
import { formatDateTime } from "../../display.ts";
import {
  listTasks,
  getTask,
  deleteTask,
  executePreparedTask,
  type TaskDetail,
  type TaskPage,
  type PrecheckResult,
} from "../../syncClient.ts";
import { useStreamEvent, useStreamState } from "../../eventStream.ts";
import {
  ExecutionDrawer,
  Pager,
  Progress,
  qs,
  type EvidenceRow,
  type PageResult,
} from "./SyncEvidence.tsx";
/** 迁移模式 → 列表「类型」列展示。键与 TaskDetail.mode 一致，后端不再额外下发。 */
const MODE_CHIPS: Record<string, { label: string; tone: string }> = {
  FULL: { label: "全量", tone: "mode-full" },
  CONDITION_INCREMENTAL: { label: "条件增量", tone: "mode-incr" },
  CDC: { label: "实时 CDC", tone: "mode-cdc" },
};
/**
 * 可恢复执行：此时只能暂停/恢复/取消，不能编辑、重跑或删除。
 *
 * <p>`INTERRUPTED` 必须在集合里，否则一条中断待恢复的任务会被当成「已结束」：
 * 菜单只给删除、不给恢复，用户唯一能做的就是把已经跑成了一半的任务删掉重来。
 */
const ACTIVE = new Set([
  "PREPARING",
  "RUNNING",
  "STREAMING",
  "QUEUED",
  "VERIFYING",
  "PAUSED",
  "INTERRUPTED",
]);
/** 操作菜单项；separator 只画一条分隔线，不参与点击。 */
type MenuItem = {
  id: string;
  label?: string;
  separator?: boolean;
  danger?: boolean;
  primary?: boolean;
  onSelect?: () => void;
};
/**
 * 状态展示层：把后端状态码收敛成用户能一眼分辨的 8 种。
 *
 * <p>为什么单独一层而不是直接改 `labels`：`t.status` 还被用来决定菜单项
 * （`PAUSED` 才有「恢复」）、拦截重跑（`UNKNOWN_OUTCOME` 要求先核对）。
 * 把展示和后端码混在一起改，等于让「停止」这个新标签承担 `PAUSED` 与
 * `UNKNOWN_OUTCOME` 两种完全不同的后续动作，菜单必然出错。
 *
 * <p>**草稿与就绪的分界是「能不能执行」，不是「有没有预检过」**：
 * 列表执行走 `executePreparedTask`，它只校验计划、不校验 `config_status`，
 * 所以 `DRAFT`（保存后尚未预检）的任务完全可以直接跑。把它显示成「草稿」
 * 会让用户以为一条配好的 CDC 任务还不能用——实测截图里三条 CDC 就是这样。
 * <ul>
 *   <li>DRAFT / READY → **就绪**：配置完整、可执行；只是前者还没点过预检；</li>
 *   <li>PRECHECK_FAILED → **草稿**：预检发现阻断项，配置还不完整，
 *       前端会拦下执行并要求先修；</li>
 *   <li>VERIFYING → **运行中**：产品执行链从不写这个相位，留着只会让用户
 *       偶尔看到一个没有对应动作的状态；</li>
 *   <li>PAUSED / UNKNOWN_OUTCOME → **停止**（橙色）：一个是用户按停，
 *       一个是异常中断，都需要人介入；区别写在悬停提示里；</li>
 *   <li>SUCCEEDED 绿、FAILED 红、RUNNING/STREAMING/QUEUED 蓝、CANCELLED 橙。</li>
 * </ul>
 */
type StatusView = { label: string; tone: string; title?: string };

const STATUS_VIEW: Record<string, StatusView> = {
  DRAFT: {
    label: "就绪",
    tone: "brand",
    title: "配置已保存且可执行，尚未开始第一次运行",
  },
  READY: {
    label: "就绪",
    tone: "brand",
    title: "预检通过，可以执行",
  },
  PRECHECK_FAILED: {
    label: "草稿",
    tone: "ghost",
    title: "预检发现阻断项，配置不完整、暂不可执行；请按提示修正后重新预检",
  },
  QUEUED: { label: "排队中", tone: "brand", title: "已提交，等待执行器认领" },
  PREPARING: { label: "运行中", tone: "brand", title: "正在展开范围并编译执行计划" },
  RUNNING: { label: "运行中", tone: "brand" },
  VERIFYING: { label: "运行中", tone: "brand", title: "正在校验行数与内容" },
  STREAMING: { label: "持续同步中", tone: "brand" },
  PAUSED: {
    label: "停止",
    tone: "warn",
    title: "已在对象边界暂停，可随时恢复并接着跑；已完成的对象不会重做",
  },
  /**
   * 中断待恢复：进程/服务中断，但对象级证据显示没有在途写入，可以安全续跑。
   *
   * <p>与 PAUSED 一样是「停止」，因为它对用户的含义相同——**还能继续**。
   * 只有真正无法判断目标端提交量的情况（下面的 UNKNOWN_OUTCOME）才另作处理。
   */
  INTERRUPTED: {
    label: "停止",
    tone: "warn",
    title: "执行被中断。已按对象进度核对，没有在途写入，恢复会跳过已完成对象接着跑。",
  },
  UNKNOWN_OUTCOME: {
    label: "停止",
    tone: "warn",
    title: "执行中断且无法确认目标端已提交多少。请先在目标库核对数据，再重新执行。",
  },
  CANCELLED: { label: "已取消", tone: "warn", title: "已按用户请求停止；已提交的数据不会自动恢复" },
  SUCCEEDED: { label: "成功", tone: "ok" },
  FAILED: { label: "失败", tone: "danger" },
};

/** 未知码不隐藏：直接显示原始码，避免把新状态静默画成「草稿」。 */
export function statusView(status: string): StatusView {
  return STATUS_VIEW[status] ?? { label: status, tone: "ghost" };
}

/**
 * 状态筛选下拉：一个选项对应一组后端码。
 *
 * <p>与展示层同源，所以「就绪」既能筛出 DRAFT，也能筛出已预检的 READY——
 * 否则用户按看到的标签筛选会漏掉一半同类任务。
 */
const STATUS_FILTERS: { value: string; label: string }[] = [
  { value: "DRAFT,READY", label: "就绪" },
  { value: "PRECHECK_FAILED", label: "草稿" },
  { value: "QUEUED", label: "排队中" },
  { value: "PREPARING,RUNNING,VERIFYING", label: "运行中" },
  { value: "STREAMING", label: "持续同步中" },
  { value: "PAUSED,INTERRUPTED,UNKNOWN_OUTCOME", label: "停止" },
  { value: "CANCELLED", label: "已取消" },
  { value: "SUCCEEDED", label: "成功" },
  { value: "FAILED", label: "失败" },
];

/** 执行历史表用的状态文案；与任务状态同源，避免两处漂移。 */
const labels: Record<string, string> = {
  ...Object.fromEntries(
    Object.entries(STATUS_VIEW).map(([code, view]) => [code, view.label]),
  ),
};
/**
 * 进度条颜色跟随状态结论。
 *
 * <p>失败红、停止/已取消橙、其余保持蓝色。只让状态徽标变色是不够的：
 * 进度条是视觉重心，一条「橙色停止」配「蓝色进度条」会让两个颜色互相抵消。
 */
function progressTone(status: string): "brand" | "ok" | "warn" | "danger" {
  if (status === "FAILED") return "danger";
  if (
    status === "PAUSED" ||
    status === "INTERRUPTED" ||
    status === "UNKNOWN_OUTCOME" ||
    status === "CANCELLED"
  )
    return "warn";
  if (status === "SUCCEEDED") return "ok";
  return "brand";
}

export function ProductionTaskList({
  sources,
  onEdit,
  onNew,
  refreshToken,
}: {
  sources: Datasource[];
  onEdit: (t: TaskDetail) => void;
  onNew: () => void;
  refreshToken?: number;
}) {
  const [page, setPage] = useState(0),
    [size, setSize] = useState(10),
    [keyword, setKeyword] = useState(""),
    [status, setStatus] = useState(""),
    [mode, setMode] = useState(""),
    [data, setData] = useState<TaskPage>(),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [tick, bump] = useState(0),
    [progress, setProgress] = useState<Record<string, EvidenceRow>>({}),
    [drawer, setDrawer] = useState<{
      taskId: string;
      /** 空串表示「已提交执行、尚未拿到 executionId」，抽屉先显示准备中。 */
      executionId: string;
      report: boolean;
      mode?: string;
      /** 提交被拒的原因；有值时抽屉显示失败态而不是一直「准备中」。 */
      submitError?: string;
      /** 失败后重新提交同一份确认；由抽屉的「重新执行」按钮触发。 */
      retry?: () => void;
    }>(),
    [confirm, setConfirm] = useState<{
      task: TaskDetail;
      check: {
        targetActions: NonNullable<TaskDetail["config"]>["tables"];
        findings: NonNullable<PrecheckResult["findings"]>;
        /** 惰性全量范围：`tables` 为空，对象数只能在执行期展开后得知。 */
        scope?: NonNullable<TaskDetail["config"]>["scope"];
        /** 同名对象的默认处置；惰性范围没有逐表 targetAction 时靠它提示风险。 */
        defaultAction?: string | null;
        /** 就绪计划的指纹；缺席表示本次执行会现场编译计划。 */
        planHash?: string;
      };
    }>(),
    [actionConfirm, setActionConfirm] = useState<{
      task: TaskDetail;
      action: "delete" | "cancel" | "acknowledge";
    }>(),
    [history, setHistory] = useState<TaskDetail>(),
    [executions, setExecutions] = useState<PageResult>(),
    [historyPage, setHistoryPage] = useState(0),
    [historySize, setHistorySize] = useState(10),
    /**
     * 打开中的操作菜单。用 fixed 定位：表格容器可滚动且裁切溢出，
     * absolute 挂在单元格里会在滚动或末行时被切掉。
     */
    [menu, setMenu] = useState<{ task: TaskDetail; x: number; y: number }>(),
    /**
     * 批量选择：只存 taskId。
     *
     * <p>存 id 而不是整个任务对象，是因为列表刷新（翻页、筛选、实时事件）
     * 会重建 items；按 id 保留选择，刷新后仍能对上，且不会拿旧对象做删除。
     * 运行中的任务不可选 —— 后端要求先取消执行才能删除，把它们放进批量
     * 删除只会得到一个必然失败的操作。
     */
    [selected, setSelected] = useState<Set<string>>(new Set()),
    [bulkDelete, setBulkDelete] = useState(false);

  /** 菜单开合：点击外部、滚动、改变窗口大小都关闭，避免飘在错位坐标上。 */
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(undefined);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    window.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", close);
    return () => {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", close);
    };
  }, [menu]);

  // 有写操作在途时收起菜单：否则用户可能对着已失效的行再次提交。
  useEffect(() => {
    if (busy) setMenu(undefined);
  }, [busy]);

  /**
   * 把菜单贴到按钮下方；下方空间不足时向上翻转，避免超出视口。
   * 宽度按菜单固定宽 172px 计算，坐标 clamp 到视口内，窄屏和横向滚动都不会出界。
   */
  function openMenu(event: React.MouseEvent<HTMLButtonElement>, t: TaskDetail) {
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    const MENU_W = 172;
    // 菜单项数量随任务阶段变化，高度只能渲染后才知道；这里用稳定上界估算是否翻转。
    const MENU_H = menuItems(t).reduce(
      (h, item) => h + (item.separator ? 9 : 34),
      10,
    );
    const below = window.innerHeight - rect.bottom;
    const flip = below < MENU_H && rect.top > MENU_H;
    const y = flip ? rect.top - MENU_H - 4 : rect.bottom + 4;
    const x = Math.min(
      Math.max(8, rect.right - MENU_W),
      Math.max(8, window.innerWidth - MENU_W - 8),
    );
    setMenu({ task: t, x, y: Math.max(8, y) });
  }
  /**
   * 当前页可选中的任务 id。
   *
   * <p>「全选」只作用于这一页，而不是整个筛选结果：列表是服务端分页的，
   * 一次只能看到一页；跨页全选会让操作者删除自己从没见过的任务。
   */
  const selectableIds = (data?.items ?? [])
    .filter(isSelectable)
    .map((t) => t.taskId);
  const live = useStreamState();
  useStreamEvent("sync.task", (raw) => {
    const e = raw as EvidenceRow;
    if (e.eventType === "CDC_PROGRESS" && e.cdc) {
      setProgress((p) => ({
        ...p,
        [e.taskId]: { ...p[e.taskId], cdc: e.cdc },
      }));
      return;
    }
    if (e.progress) setProgress((p) => ({ ...p, [e.taskId]: e.progress }));
    if (e.type !== "OBJECT_PROGRESS") bump((n) => n + 1);
  });
  useEffect(() => {
    let alive = true;
    void listTasks({ page, pageSize: size, keyword, status, mode })
      .then(async (r) => {
        if (!alive) return;
        setData(r);
        setPage(r.page);
        const results = await Promise.all(
          r.items
            .filter((t) => t.latestExecution && !t.legacy)
            .map(
              async (t) =>
                [
                  t.taskId,
                  await request<EvidenceRow>(
                    `/sync/tasks/${t.taskId}/executions/${t.latestExecution!.executionId}/progress`,
                  ),
                ] as const,
            ),
        );
        if (alive)
          setProgress((p) => ({ ...p, ...Object.fromEntries(results) }));
      })
      .catch((e) => alive && setError(e.message));
    return () => {
      alive = false;
    };
  }, [page, size, keyword, status, mode, refreshToken, tick, live]);
  /*
   * 终结兜底轮询：列表里只要还有「认为自己在跑」的任务，就定期重拉。
   *
   * <p>与执行详情同样的根因：刷新原先完全靠 SSE，任务结束后不再推送，
   * 行上的状态与进度条就停在上一个快照，看起来永远在迁移中。这里按
   * 进度数据里的 running 判定，全部收敛后自动停表，不会长期空转。
   */
  const anyRunning = Object.values(progress ?? {}).some(
    (p) => p?.running === true,
  );
  useEffect(() => {
    if (!anyRunning) return;
    const timer = window.setInterval(() => bump((n) => n + 1), 2000);
    return () => window.clearInterval(timer);
  }, [anyRunning]);
  useEffect(() => {
    let alive = true;
    if (history)
      void request<PageResult>(
        `/sync/tasks/${history.taskId}/executions?${qs(historyPage, historySize)}`,
      )
        .then((r) => {
          if (alive) {
            setExecutions(r);
            setHistoryPage(r.page);
          }
        })
        .catch((e) => setError(e.message));
    return () => {
      alive = false;
    };
  }, [history?.taskId, historyPage, historySize, tick]);
  /**
   * 统一写操作的忙碌态与错误展示。
   *
   * <p>{@code onError} 让调用方拿到失败原因做就地呈现（例如执行详情抽屉），
   * 而不只是落一个被遮罩盖住的列表横幅。不传时行为与原来完全一致。
   */
  async function run(action: () => Promise<void>, onError?: (message: string) => void) {
    setBusy(true);
    setError("");
    try {
      await action();
      bump((n) => n + 1);
    } catch (e) {
      const message = (e as Error).message;
      setError(message);
      onError?.(message);
    } finally {
      setBusy(false);
    }
  }

  /** 只允许选择可删除的行：运行中的任务必须先取消执行。 */
  function isSelectable(t: TaskDetail): boolean {
    return !ACTIVE.has(t.status) && !t.legacy && !t.reconciliationPending;
  }

  function toggleOne(taskId: string) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  }

  /**
   * 批量删除。
   *
   * <p>逐条调用既有的单任务删除接口，而不是新造一个批量端点：后端没有批量
   * 删除，逐条执行也不需要它。单条失败不中止其余 —— 已经删掉的不能因为
   * 后面一条失败就回滚，所以把失败数汇总后一次报出，让操作者知道哪几条没
   * 删掉、要自己重试。
   *
   * <p>选择在开始前就快照下来：删除过程中列表会刷新，边遍历边读 state 会
   * 拿到已经变化的集合。
   */
  async function deleteSelected() {
    const ids = [...selected];
    if (ids.length === 0) return;
    setBulkDelete(false);
    setBusy(true);
    setError("");
    const failed: string[] = [];
    try {
      for (const id of ids) {
        try {
          await deleteTask(id);
        } catch (e) {
          failed.push(`${id}: ${(e as Error).message}`);
        }
      }
    } finally {
      setSelected(new Set());
      setBusy(false);
      bump((n) => n + 1);
    }
    if (failed.length > 0)
      setError(
        `批量删除完成 ${ids.length - failed.length} 条，失败 ${failed.length} 条：\n${failed.join("\n")}`,
      );
  }
  async function prepare(t: TaskDetail) {
    const fresh = await getTask(t.taskId);
    const prepared = fresh.executionPlan;
    // 只有真正 BLOCKING 的项才拦执行。APPROVAL / INFO 是「需要人知道」而不是
    // 「不能跑」——把它们的文案拼成一大段塞进提示弹窗，用户看到的是一屏读不完的
    // 描述（如 TARGET_OVERWRITE_* 逐表各两行），却没有任何可执行的下一步动作。
    const findings = prepared?.findings ?? [];
    const blocking = findings.filter((f) => f.severity === "BLOCKING");
    if (blocking.length > 0) {
      setError(
        `有 ${blocking.length} 项必须先解决才能执行：\n` +
          blocking.map((f) => `${f.code}：${f.message}`).join("\n"),
      );
      return;
    }
    if (!prepared?.planHash) {
      /*
       * 没有预制计划不能拦执行。
       *
       * <p>保存路径已不再编译计划（`preparedSave` 只写配置，秒级返回），所以
       * 任何「保存后还没执行过」的任务在这里都拿不到 planHash。原来的
       * `setError("请编辑并保存任务以生成执行计划")` 是一个死循环：按提示
       * 编辑并保存，保存仍然不产生计划，再点执行还是同一句话——用户被永久
       * 挡在第一次执行之外。
       *
       * <p>后端 `execute` 对 `PLAN_REQUIRED/PLAN_INVALID/PLAN_STALE` 有兜底：
       * 缺计划时用同一份 draft 现场 `freeze` 一次并 `record` 落库，与预检
       * 走完全相同的编译链路。这里只需放行，不带 planHash 提交，让它走那条
       * 现编译路径。编译期的真实阻断项会由后端以业务错误返回，比前端猜更准。
       */
      setConfirm({
        task: fresh,
        check: {
          targetActions: fresh.config?.tables ?? [],
          findings,
          scope: fresh.config?.scope ?? null,
          defaultAction: fresh.config?.target?.defaultAction ?? null,
        },
      });
      return;
    }
    const check = {
      targetActions: fresh.config?.tables ?? [],
      findings,
      scope: fresh.config?.scope ?? null,
      defaultAction: fresh.config?.target?.defaultAction ?? null,
      planHash: prepared.planHash,
    };
    setConfirm({ task: fresh, check });
  }
  async function lifecycle(t: TaskDetail, action: string) {
    const e = t.latestExecution;
    if (!e) return;
    await request(
      `/sync/tasks/${t.taskId}/executions/${e.executionId}/${action}`,
      "POST",
      action === "cancel" ? {} : { expectedRevision: t.revision },
      key(),
    );
  }
  /**
   * 确认已核对，解除待核对锁，随后重新发起执行。
   *
   * <p>两步是分开的语义：acknowledge 只清标记、不动历史记录；prepare 才是新建
   * 一次执行。CDC 不能「续跑」（依赖日志位点且位点通常没落库），所以这里走
   * 重新执行而不是 resume。
   */
  async function acknowledgeReconcile(t: TaskDetail) {
    const e = t.latestExecution;
    if (!e) return;
    await request(
      `/sync/tasks/${t.taskId}/executions/${e.executionId}/acknowledge`,
      "POST",
      { expectedRevision: t.revision },
      key(),
    );
    await prepare({ ...t, reconciliationPending: false });
  }
  function open(t: TaskDetail, report: boolean) {
    if (t.latestExecution)
      setDrawer({
        taskId: t.taskId,
        mode: t.mode,
        executionId: t.latestExecution.executionId,
        report,
      });
    else setError("任务尚未执行");
  }

  /**
   * 该在「总体进度」列展示的进度值。
   *
   * <p>只要有执行记录就展示它的进度：执行发生过、行数也核了，
   * 再把进度藏起来（或显示草稿）会让用户以为「点了执行没反应」。
   * 配置在执行后又改过这件事，由「修订 / 执行次数」列表达，
   * 不拿它来否决进度的真实性。
   */
  function executionProgress(t: TaskDetail): number | undefined {
    if (!t.latestExecution) return undefined;
    return progress[t.taskId]?.progressPercent as number | undefined;
  }

  /**
   * 按任务所处阶段只给出当前真正可执行的动作。
   *
   * <p>不可用项直接不渲染，而不是置灰：置灰的菜单会让人反复点击确认「为什么不能点」，
   * 而这里每一项都能成功执行。规则与后端状态机一一对应——
   * 运行中只能暂停/恢复、取消、看详情与历史；未运行时可编辑、执行、看报告、删除。
   */
  function menuItems(t: TaskDetail): MenuItem[] {
    const active = ACTIVE.has(t.status);
    const hasExecution = !!t.latestExecution;
    const items: MenuItem[] = [];
    if (t.editable)
      items.push({
        id: "edit",
        label: "编辑",
        onSelect: () => void run(async () => onEdit(await getTask(t.taskId))),
      });
    if (!active && !t.legacy && !t.reconciliationPending)
      items.push({
        id: "run",
        label: "执行",
        primary: true,
        onSelect: () => void run(() => prepare(t)),
      });
    /*
     * 待核对时必须给出解锁入口。
     *
     * <p>上一版只在 reconciliationPending 为真时隐藏「执行」，却没有提供任何
     * 可以清除该标记的动作，任务于是彻底没有可用按钮——实测 12 条 CDC 任务
     * （8 个异构方向）全部卡死在这个状态。核对要靠人判断目标端到底写了多少，
     * 但「确认已经核对完」这个动作必须可点。
     *
     * <p>文案说清后果：确认后是重新执行（新建一次执行），不是在旧记录上续跑。
     * CDC 尤其如此——它依赖日志位点，位点通常没落库，所以不能续跑。
     */
    if (!active && !t.legacy && t.reconciliationPending)
      items.push({
        id: "acknowledge",
        label: "已核对，重新执行",
        primary: true,
        onSelect: () => setActionConfirm({ task: t, action: "acknowledge" }),
      });
    // 详情与报告都在 operation 里常驻。
    //
    // <p>原先详情依赖 `latestExecution` 才出现，导致「点了执行 → 详情菜单里没有详情」
    // 这段空窗期，用户找不到任何入口看刚才那次执行。现在只要不是从未执行过的草稿
    // 就给出详情入口；真的还没有执行记录时由 open() 自己提示，菜单不承担拦截职责。
    const everExecuted = !!t.latestExecution || t.executionCount > 0;
    if (hasExecution || everExecuted) {
      if (items.length) items.push({ id: "sep-1", separator: true });
      items.push({ id: "detail", label: "详情", onSelect: () => open(t, false) });
      // 报告是终态产物，执行未结束时数据不完整，不提供入口。
      if (!active && hasExecution)
        items.push({ id: "report", label: "报告", onSelect: () => open(t, true) });
    }
    items.push({
      id: "history",
      label: "历史",
      onSelect: () => {
        setHistory(t);
        setHistoryPage(0);
      },
    });
    if (active) {
      items.push({ id: "sep-2", separator: true });
      /*
       * 「停止」可能是用户按的暂停，也可能是中断后自动落到的暂停位。
       * 两者都能恢复，但中断的场景没有在途写入，按钮文案要说清会「接着跑」，
       * 否则用户不敢点——他不知道自己会重头再来还是从断点继续。
       *
       * <p>`INTERRUPTED` 必须算可恢复：它和 PAUSED 是同一个恢复通道，只是来源不同。
       * 只认 PAUSED 会让一条中断任务显示成「暂停」按钮，点下去反而调 pause——
       * 本该继续的任务被再次按停。
       */
      const resumable = t.status === "PAUSED" || t.status === "INTERRUPTED";
      items.push({
        id: "pause",
        label: resumable ? "恢复" : "暂停",
        primary: resumable,
        onSelect: () => void run(() => lifecycle(t, resumable ? "resume" : "pause")),
      });
      items.push({
        id: "cancel",
        label: "取消执行",
        danger: true,
        onSelect: () => setActionConfirm({ task: t, action: "cancel" }),
      });
    } else {
      items.push({ id: "sep-3", separator: true });
      items.push({
        id: "delete",
        label: "删除",
        danger: true,
        onSelect: () => setActionConfirm({ task: t, action: "delete" }),
      });
    }
    return items;
  }
  return (
    <div className="card v3-task-list">
      <div className="card-b">
        <div className="v3-toolbar">
          <input
            placeholder="检索任务名称"
            aria-label="搜索"
            value={keyword}
            onChange={(e) => {
              setKeyword(e.target.value);
              setPage(0);
            }}
          />
          <select
            aria-label="任务类型"
            value={mode}
            onChange={(e) => {
              setMode(e.target.value);
              setPage(0);
            }}
          >
            <option value="">全部类型</option>
            {Object.entries(MODE_CHIPS).map(([m, chip]) => (
              <option key={m} value={m}>
                {chip.label}
              </option>
            ))}
          </select>
          <select
            aria-label="任务状态"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              setPage(0);
            }}
          >
            <option value="">全部状态</option>
            {STATUS_FILTERS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
          <span className="hint">{live ? "进度实时连接" : "进度连接中"}</span>
        </div>
        {/* 批量操作条只在有选择时出现：常驻会占掉一行，而绝大多数时候用户
            并不在批量删除。它同时是「已选几条」的唯一提示。 */}
        {selected.size > 0 && (
          <div className="v3-bulk" role="status" aria-live="polite">
            <span className="v3-bulk-count">已选 {selected.size} 条</span>
            <button
              type="button"
              className="btn sm sy-flat-btn"
              onClick={() => setSelected(new Set())}
              disabled={busy}
            >
              取消选择
            </button>
            <button
              type="button"
              className="btn danger sm sy-flat-btn"
              onClick={() => setBulkDelete(true)}
              disabled={busy}
            >
              删除所选
            </button>
          </div>
        )}
        <div className="tblwrap">
          <table className="tbl v3-table">
            <thead>
              <tr>
                {/* 选择列：表头是全选/全不选，只覆盖当前页可删除的行。 */}
                <th className="col-check">
                  <input
                    type="checkbox"
                    aria-label="全选可删除任务"
                    checked={
                      selectableIds.length > 0 &&
                      selectableIds.every((id) => selected.has(id))
                    }
                    ref={(node) => {
                      // 部分选中显示为 indeterminate，避免「没全选却像全选」。
                      if (node)
                        node.indeterminate =
                          selected.size > 0 &&
                          !selectableIds.every((id) => selected.has(id));
                    }}
                    disabled={busy || selectableIds.length === 0}
                    onChange={(e) =>
                      setSelected(
                        e.target.checked ? new Set(selectableIds) : new Set(),
                      )
                    }
                  />
                </th>
                {[
                  "任务",
                  "类型",
                  "源 → 目标",
                  "状态",
                  "总体进度",
                  "修订 / 执行次数",
                  "更新时间",
                  "操作",
                ].map((s) => (
                  <th key={s} className={s === "操作" ? "col-ops" : undefined}>
                    {s}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data?.items?.map((t) => {
                const active = ACTIVE.has(t.status);
                const modeChip = MODE_CHIPS[t.mode];
                return (
                  <tr key={t.taskId} className={selected.has(t.taskId) ? "is-selected" : undefined}>
                    <td className="col-check">
                      <input
                        type="checkbox"
                        aria-label={`选择 ${t.name}`}
                        checked={selected.has(t.taskId)}
                        disabled={busy || !isSelectable(t)}
                        title={isSelectable(t) ? undefined : "运行中的任务需先取消执行才能删除"}
                        onChange={() => toggleOne(t.taskId)}
                      />
                    </td>
                    <td title={t.name}>
                      <b>{t.name}</b>
                    </td>
                    <td>
                      {modeChip ? (
                        <span className={`chip ${modeChip.tone}`}>
                          {modeChip.label}
                        </span>
                      ) : (
                        <span className="hint">{t.mode || "—"}</span>
                      )}
                    </td>
                    <td
                      title={`${t.sourceDatasourceId} → ${t.targetDatasourceId}`}
                    >
                      {sources.find((d) => d.id === t.sourceDatasourceId)
                        ?.type ?? "—"}{" "}
                      →{" "}
                      {sources.find((d) => d.id === t.targetDatasourceId)
                        ?.type ?? "—"}
                    </td>
                    <td>
                      {(() => {
                        const view = statusView(t.status);
                        return (
                          <span className={`chip ${view.tone}`} title={view.title}>
                            {view.label}
                          </span>
                        );
                      })()}
                    </td>
                    <td>
                      {t.mode === "CDC" ? (
                        /**
                         * CDC 的进度列。
                         *
                         * <p>只有真正在流式同步时才说「持续同步」；执行已结束
                         * （待核对 / 已取消 / 失败）时不能再显示持续同步，否则
                         * 用户会以为一个已经终止的执行还在跑。终态统一按对象
                         * 进度展示，和报告页口径一致。
                         */
                        (() => {
                          const cdcPhase = progress[t.taskId]?.cdc?.phase;
                          const ended =
                            t.status === "UNKNOWN_OUTCOME" ||
                            t.status === "CANCELLED" ||
                            t.status === "FAILED" ||
                            t.status === "SUCCEEDED" ||
                            // 暂停的 CDC 没有在持续同步：把 PAUSED 算进终止态，
                            // 否则一条已暂停的流会一直显示「持续同步中」。
                            t.status === "PAUSED";
                          if (cdcPhase === "STREAMING" && !ended)
                            return <span className="chip brand">持续同步中</span>;
                          if (ended)
                            return (
                              <Progress
                                value={executionProgress(t)}
                                tone={progressTone(t.status)}
                              />
                            );
                          return (
                            <span className="chip ghost">
                              {cdcPhase ?? "等待运行指标"}
                            </span>
                          );
                        })()
                      ) : (
                        /**
                         * 进度只对「本次配置」有意义。
                         *
                         * <p>已终态且配置在执行之后又保存过时，这次进度描述的是旧配置的执行，
                         * 与左侧状态（DRAFT/READY）不是同一件事。两者同时出现就是用户看到的
                         * 「100% 却是草稿」——所以这种情况不展示进度，只留状态。
                         */
                        <Progress
                          value={executionProgress(t)}
                          tone={progressTone(t.status)}
                        />
                      )}
                    </td>
                    <td>
                      r{t.revision} / {t.executionCount}
                    </td>
                    <td>{formatDateTime(t.lastSavedAt)}</td>
                    <td className="col-ops">
                      <button
                        type="button"
                        className={`icon-btn${menu?.task.taskId === t.taskId ? " on" : ""}`}
                        aria-label={`${t.name} 的操作`}
                        aria-haspopup="menu"
                        aria-expanded={menu?.task.taskId === t.taskId}
                        disabled={busy}
                        onClick={(e) => openMenu(e, t)}
                      >
                        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                          <circle cx="3" cy="8" r="1.4" fill="currentColor" />
                          <circle cx="8" cy="8" r="1.4" fill="currentColor" />
                          <circle cx="13" cy="8" r="1.4" fill="currentColor" />
                        </svg>
                      </button>
                    </td>
                  </tr>
                );
              })}
              {!data?.items?.length && (
                <tr>
                  {/* The empty row spans the data columns plus the selection
                      column, so the placeholder stays centered. */}
                  <td colSpan={9}>暂无迁移任务</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <Pager
          data={data}
          page={page}
          size={size}
          onPage={setPage}
          onSize={setSize}
        />
      </div>
      {/*
        菜单必须 Portal 到 body。任务卡片带 transform（动画残留的单位阵），
        这会创建新的包含块，使 position:fixed 相对卡片而不是视口定位，
        坐标会整体偏移卡片左边距（实测偏 305px），菜单就跑出屏幕。
      */}
      {menu &&
        createPortal(
          <div
            className="tmenu-portal"
            role="menu"
            aria-label={`${menu.task.name} 的操作`}
            style={{ left: menu.x, top: menu.y }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            {menuItems(menu.task).map((item) =>
              item.separator ? (
                <div key={item.id} className="sep" role="separator" />
              ) : (
                <button
                  key={item.id}
                  type="button"
                  role="menuitem"
                  className={`mi${item.danger ? " danger" : ""}`}
                  disabled={busy}
                  onClick={() => {
                    setMenu(undefined);
                    item.onSelect?.();
                  }}
                >
                  {item.label}
                </button>
              ),
            )}
          </div>,
          document.body,
        )}
      {/* 批量删除确认：逐条执行，所以文案说清「各自独立」，并复述条数。 */}
      {bulkDelete && (
        <Overlay onClose={() => !busy && setBulkDelete(false)}>
          <div className="v3-mask">
            <section
              className="v3-modal"
              role="dialog"
              aria-modal="true"
              aria-label="批量删除任务"
            >
              <header>
                <h3>删除 {selected.size} 个任务</h3>
              </header>
              <div className="v3-body">
                <p className="small-muted">
                  任务从列表移除，执行审计保留。逐条执行，某一条失败不影响其余。
                </p>
              </div>
              <footer>
                <button
                  className="btn"
                  onClick={() => setBulkDelete(false)}
                  disabled={busy}
                >
                  取消
                </button>
                <button
                  className="btn danger"
                  disabled={busy}
                  onClick={() => void deleteSelected()}
                >
                  {busy ? "删除中…" : `确认删除 ${selected.size} 个`}
                </button>
              </footer>
            </section>
          </div>
        </Overlay>
      )}
      {actionConfirm && (
        <Overlay onClose={() => !busy && setActionConfirm(undefined)}>
          <div className="v3-mask">
            <section
              className="v3-modal"
              role="dialog"
              aria-modal="true"
              aria-label={
                actionConfirm.action === "delete" ? "删除任务" : "取消执行"
              }
            >
              <header>
                <h3>
                  {actionConfirm.action === "delete"
                    ? "删除任务"
                    : actionConfirm.action === "acknowledge"
                      ? "已核对，重新执行"
                      : "取消执行"}
                </h3>
              </header>
              <div className="v3-body">
                <p>{actionConfirm.task.name}</p>
                <p className="small-muted">
                  {actionConfirm.action === "delete"
                    ? "任务从列表移除，执行审计保留。"
                    : actionConfirm.action === "acknowledge"
                      ? "上次执行中断，无法确认目标端已写入多少。确认已核对目标数据后，将解除锁定并新建一次执行；原执行记录保留。"
                      : "停止当前执行，已写入数据保留。"}
                </p>
              </div>
              <footer>
                <button
                  className="btn"
                  disabled={busy}
                  onClick={() => setActionConfirm(undefined)}
                >
                  返回
                </button>
                <button
                  className={actionConfirm.action === "acknowledge" ? "btn primary" : "btn danger"}
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      if (actionConfirm.action === "delete")
                        await deleteTask(actionConfirm.task.taskId);
                      else if (actionConfirm.action === "acknowledge")
                        await acknowledgeReconcile(actionConfirm.task);
                      else await lifecycle(actionConfirm.task, "cancel");
                      setActionConfirm(undefined);
                    })
                  }
                >
                  {actionConfirm.action === "delete"
                    ? "确认删除"
                    : actionConfirm.action === "acknowledge"
                      ? "确认已核对并解锁"
                      : "确认取消"}
                </button>
              </footer>
            </section>
          </div>
        </Overlay>
      )}
      {/* 列表上方不再渲染错误/提示横幅：报错与提示统一走弹窗。 */}
      {error && (
        <Overlay onClose={() => setError("")}>
          <div className="v3-mask">
            <section
              className="v3-modal"
              role="alertdialog"
              aria-modal="true"
              aria-label="提示"
              style={{ width: "min(560px, 94vw)" }}
            >
              <header>
                <h3>提示</h3>
              </header>
              <div
                className="v3-body"
                /* 弹窗本体用 alertdialog，正文再标一个 alert 作为播报区域：
                   读屏软件会即时朗读错误文本，而不需要用户先导航到弹窗。 */
                role="alert"
                aria-live="assertive"
                style={{ whiteSpace: "pre-wrap" }}
              >
                {error}
              </div>
              <footer>
                <button className="btn primary" onClick={() => setError("")}>
                  知道了
                </button>
              </footer>
            </section>
          </div>
        </Overlay>
      )}
      {confirm &&
        (() => {
          /*
           * 惰性全量范围：全量模式 + 选中 Schema/全库 + 尚未展开出对象。
           *
           * <p>此时 `config.tables` 是空数组，直接数它会在确认弹窗里显示
           * 「0 个对象」——对象数明明不是 0，用户会以为配置丢了。真实清单
           * 只在执行期展开，所以这里改为说明范围，不编造数字。
           */
          const scope = confirm.check.scope;
          const lazyScope =
            confirm.task.mode === "FULL" &&
            confirm.check.targetActions.length === 0 &&
            !!scope &&
            scope.kind !== "SELECTED";
          const lazyScopeLabel =
            scope?.kind === "DATABASE"
              ? "按整个数据库执行"
              : `按 ${scope?.namespaces.length ?? 0} 个 Schema 执行`;
          const replacesTarget =
            lazyScope && confirm.check.defaultAction === "DROP_RECREATE";
          return (
            <Overlay onClose={() => setConfirm(undefined)}>
              <div className="v3-mask">
                <section
                  className="v3-modal"
                  role="dialog"
                  aria-modal="true"
                  aria-label="确认执行"
                >
                  <header>
                    <h3>确认执行 · {confirm.task.name}</h3>
                  </header>
                  <div className="v3-body">
                    <p>
                      源 → 目标：
                      {
                        sources.find(
                          (s) => s.id === confirm.task.sourceDatasourceId,
                        )?.name
                      }{" "}
                      →{" "}
                      {
                        sources.find(
                          (s) => s.id === confirm.task.targetDatasourceId,
                        )?.name
                      }
                    </p>
                    <p>
                      {lazyScope
                        ? lazyScopeLabel
                        : `${confirm.check.targetActions.length} 个对象`}{" "}
                      · 配置 r
                      {confirm.task.revision}
                    </p>
                    {lazyScope && (
                      <p className="small-muted">
                        对象清单在点「确认执行」后按所选范围展开并编译计划，因此这里
                        不显示数量；执行记录里能看到实际处理的对象。
                      </p>
                    )}
                    {confirm.check.targetActions.some(
                      (a) => a.condition?.rollback?.enabled,
                    ) && (
                      <div className="notice danger">
                        将先删除目标增量范围，再迁移。源范围零行时也会删除；迁移失败或取消不会自动恢复被删数据。
                      </div>
                    )}
                    {replacesTarget && (
                      <div className="notice danger">
                        同名目标表将被删除重建，原数据不保留。范围是执行期展开的，
                        无法在确认前逐表核对，请确保目标 Schema 中没有需要保留的表。
                      </div>
                    )}
                    {confirm.check.targetActions.some(
                      (a) =>
                        a.targetAction === "DROP_RECREATE" ||
                        a.targetAction === "OVERWRITE_RECREATE",
                    ) && (
                      <div className="notice danger">
                        包含删除重建目标对象；原数据将被删除。执行前已绑定目标结构快照。
                      </div>
                    )}
                    {confirm.check.findings
                      .filter(
                        (f) =>
                          f.severity === "APPROVAL" || f.severity === "WARNING",
                      )
                      .map((f, i) => (
                        <p key={i}>{f.message}</p>
                      ))}
                  </div>
                  <footer>
                    <button
                      className="btn"
                      onClick={() => setConfirm(undefined)}
                    >
                      取消
                    </button>
                    <button
                      className="btn primary"
                      disabled={busy}
                      onClick={() => {
                        /*
                         * 先开抽屉，再发请求。
                         *
                         * <p>大范围任务提交时要现场冻结计划（展开范围、读两端元数据、
                         * 编译映射），HTTP 可能几十秒不返回。原来只有拿到响应才
                         * `setDrawer`，这段时间界面上除了按钮变灰什么都没有——用户
                         * 看到的就是「点了没反应」，进而重复点击或以为失败。
                         *
                         * <p>改成乐观打开：立刻进入执行详情抽屉并显示「准备中」，
                         * 响应回来后再把 executionId 补上，抽屉自动开始拉取证据。
                         * 执行失败时 executor 也会把错误带回来，在抽屉里就地展示，
                         * 不再依赖被遮罩盖住的列表区横幅。
                         */
                        const { taskId, revision, mode } = confirm.task;
                        const pendingPlanHash = confirm.check.planHash;
                        setConfirm(undefined);
                        /*
                         * 提交动作抽成可重放的闭包：抽屉的「重新执行」按钮复用它。
                         * 失败时把原因写回 drawer.submitError，让抽屉就地变成失败态——
                         * 否则 error 只落在被遮罩盖住的列表区，用户看到的是永远转圈的「准备中」。
                         */
                        const submit = () => {
                          setDrawer({
                            taskId,
                            executionId: "",
                            report: false,
                            mode,
                            retry: submit,
                          });
                          void run(
                            async () => {
                              const r = await executePreparedTask(
                                taskId,
                                revision,
                                pendingPlanHash,
                              );
                              setDrawer({
                                taskId,
                                executionId: r.executionId,
                                report: false,
                                mode,
                              });
                            },
                            (message) =>
                              setDrawer((current) =>
                                current && current.taskId === taskId
                                  ? { ...current, submitError: message }
                                  : current,
                              ),
                          );
                        };
                        submit();
                      }}
                    >
                      确认执行
                    </button>
                  </footer>
                </section>
              </div>
            </Overlay>
          );
        })()}
      {drawer && (
        <ExecutionDrawer
          {...drawer}
          onRetry={drawer.retry}
          onClose={() => setDrawer(undefined)}
        />
      )}
      {history && (
        <Overlay onClose={() => setHistory(undefined)}>
          <div className="v3-mask">
            <section className="v3-modal" role="dialog" aria-label="执行历史">
              <header>
                <h3>{history.name} · 执行历史</h3>
                <button className="btn" onClick={() => setHistory(undefined)}>
                  关闭
                </button>
              </header>
              <div className="v3-body">
                <table className="tbl v3-table">
                  <thead>
                    <tr>
                      <th>序次</th>
                      <th>状态</th>
                      <th>开始</th>
                      <th>结果</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {executions?.items.map((e) => (
                      <tr key={e.executionId}>
                        <td>{e.executionOrdinal}</td>
                        <td>{labels[e.status] ?? e.status}</td>
                        <td>{formatDateTime(e.startedAt)}</td>
                        <td title={e.resultMessage}>
                          {e.resultMessage ?? "—"}
                        </td>
                        <td>
                          <button
                            className="btn sm"
                            onClick={() => {
                              setDrawer({
                                taskId: history.taskId,
                                mode: history.mode,
                                executionId: e.executionId,
                                report: true,
                              });
                              setHistory(undefined);
                            }}
                          >
                            报告
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <Pager
                  data={executions}
                  page={historyPage}
                  size={historySize}
                  onPage={setHistoryPage}
                  onSize={setHistorySize}
                />
              </div>
            </section>
          </div>
        </Overlay>
      )}
    </div>
  );
}
