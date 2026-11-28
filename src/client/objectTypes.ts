/**
 * 对象类型的中文标签与展示顺序。
 *
 * <p>选择对象、改写报告、结构迁移报告三处都按类型展示；枚举值来自采集器的大写 kind，
 * 集中在这里避免同一类型在一处叫「表」、在另一处露出英文枚举。未知类型原样回显，
 * 不猜测一个看似合理的中文名。
 */
export const OBJECT_TYPE_LABELS: Record<string, string> = {
  SCHEMA: "模式",
  TABLE: "表",
  VIEW: "视图",
  "MATERIALIZED VIEW": "物化视图",
  "FOREIGN TABLE": "外部表",
  SEQUENCE: "序列",
  INDEX: "索引",
  CONSTRAINT: "约束",
  FUNCTION: "函数",
  PROCEDURE: "过程",
  TRIGGER: "触发器",
  TYPE: "类型",
  "TYPE BODY": "类型体",
  PACKAGE: "包",
  "PACKAGE BODY": "包体",
  SYNONYM: "同义词",
  EVENT: "事件",
  DOMAIN: "域",
  AGGREGATE: "聚合",
  EXTENSION: "扩展",
  COMMENT: "注释",
  GRANT: "授权",
  REVOKE: "授权",
  ALTER: "归属",
};

/** 类型展示顺序：与依赖阶段一致，未知类型排在末尾而不是打乱已知顺序。 */
const ORDER = Object.keys(OBJECT_TYPE_LABELS);

/** JDBC / 各库目录的同义写法，归一到大写规范名；与后端 DdlCollector.TYPE_ALIASES 对齐。 */
const ALIASES: Record<string, string> = {
  "BASE TABLE": "TABLE",
  "FOREIGN TABLE": "FOREIGN TABLE",
  MATERIALIZED_VIEW: "MATERIALIZED VIEW",
  MVIEW: "MATERIALIZED VIEW",
  PROC: "PROCEDURE",
  REF_CONSTRAINT: "CONSTRAINT",
  "FOREIGN KEY": "CONSTRAINT",
  "PRIMARY KEY": "CONSTRAINT",
  UNIQUE: "CONSTRAINT",
  CHECK: "CONSTRAINT",
};

export function normaliseObjectType(type: string | null | undefined): string {
  if (!type) return "";
  const key = type.trim().toUpperCase();
  return ALIASES[key] ?? key;
}

export function objectTypeLabel(type: string | null | undefined): string {
  const key = normaliseObjectType(type);
  if (!key) return "—";
  return OBJECT_TYPE_LABELS[key] ?? key;
}

/** 按依赖顺序排列类型键；未登记的类型按字母序追加。 */
export function sortObjectTypes(types: string[]): string[] {
  return [...types].sort((a, b) => {
    const ia = ORDER.indexOf(a);
    const ib = ORDER.indexOf(b);
    if (ia !== ib) return (ia < 0 ? ORDER.length : ia) - (ib < 0 ? ORDER.length : ib);
    return a.localeCompare(b);
  });
}

/**
 * 执行阶段的中文标签，与后端 {@code DeploymentOrder.Stage} 的 id 一一对应。
 *
 * <p>后端返回的是 stage 的英文 id（{@code table} / {@code attachment}），直接展示会与旁边的中文
 * 对象类型列不一致，也看不出这一阶段在整体顺序里的位置。
 */
export const STAGE_LABELS: Record<string, string> = {
  schema: "模式",
  type: "类型",
  sequence: "序列",
  table: "表",
  index: "索引",
  constraint: "约束",
  view: "视图",
  function: "函数",
  procedure: "存储过程",
  trigger: "触发器",
  attachment: "注释/授权",
  other: "其他",
};

export function stageLabel(stage: string | null | undefined): string {
  if (!stage) return "—";
  return STAGE_LABELS[String(stage).trim().toLowerCase()] ?? stage;
}