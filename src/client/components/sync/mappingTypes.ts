/** 目标方言类型映射与转换器推断：编辑器、画布与预检面板共用同一套规则。 */
export function mappedTargetType(sourceType: string, targetType?: string): string {
  const db = (targetType ?? "").toUpperCase();
  const raw = sourceType.trim();
  const base = raw.toLowerCase().replace(/\(.*/, "").trim();
  if (db === "MYSQL") {
    if (base === "uuid") return "CHAR(36)";
    if (base === "jsonb" || base === "json") return "JSON";
    if (base === "bytea") return "LONGBLOB";
    if (base === "bool" || base === "boolean") return "TINYINT(1)";
    if (base === "bigserial" || base === "int8") return "BIGINT";
    if (base === "serial" || base === "int4") return "INT";
    if (base === "smallserial" || base === "int2") return "SMALLINT";
    if (base === "timestamptz" || base === "timestamp with time zone") return "DATETIME(6)";
    if (base === "timestamp" || base === "timestamp without time zone") return "DATETIME(6)";
    if (base === "float8" || base === "double precision") return "DOUBLE";
    if (base === "float4" || base === "real") return "FLOAT";
    if (base === "varchar" || base === "character varying") return "VARCHAR(255)";
    if (base === "bpchar" || base === "char" || base === "character") return "CHAR(1)";
    if (base === "text") return "TEXT";
    return raw;
  }
  if (db === "HGDB" || db === "POSTGRESQL") {
    if (base === "bigserial") return "BIGINT";
    if (base === "serial") return "INTEGER";
    if (base === "smallserial") return "SMALLINT";
    return raw;
  }
  if (db === "ORACLE") {
    if (base === "uuid") return "VARCHAR2(36)";
    if (base === "jsonb" || base === "json") return "CLOB";
    if (base === "bytea") return "BLOB";
    if (base === "bool" || base === "boolean") return "NUMBER(1)";
    if (base === "bigserial" || base === "int8") return "NUMBER(19)";
    if (base === "serial" || base === "int4") return "NUMBER(10)";
    if (base === "smallserial" || base === "int2") return "NUMBER(5)";
    if (base === "timestamptz" || base === "timestamp with time zone")
      return "TIMESTAMP WITH TIME ZONE";
    if (base === "timestamp" || base === "timestamp without time zone") return "TIMESTAMP(6)";
    if (base === "float8" || base === "double precision") return "BINARY_DOUBLE";
    if (base === "float4" || base === "real") return "BINARY_FLOAT";
    if (base === "varchar" || base === "character varying") return "VARCHAR2(255)";
    return raw;
  }
  if (db === "SQLSERVER") {
    if (base === "uuid") return "UNIQUEIDENTIFIER";
    if (base === "jsonb" || base === "json") return "NVARCHAR(MAX)";
    if (base === "bytea") return "VARBINARY(MAX)";
    if (base === "bool" || base === "boolean") return "BIT";
    if (base === "bigserial" || base === "int8") return "BIGINT";
    if (base === "serial" || base === "int4") return "INT";
    if (base === "smallserial" || base === "int2") return "SMALLINT";
    if (base === "timestamptz" || base === "timestamp with time zone") return "DATETIMEOFFSET";
    if (base === "timestamp" || base === "timestamp without time zone") return "DATETIME2(6)";
    if (base === "float8" || base === "double precision") return "FLOAT";
    if (base === "float4" || base === "real") return "REAL";
    if (base === "text") return "NVARCHAR(MAX)";
    if (base === "varchar" || base === "character varying") return "NVARCHAR(255)";
    return raw;
  }
  return raw;
}

export function mappedConverter(sourceType: string, targetType: string): string {
  const source = sourceType.toUpperCase();
  const target = targetType.toUpperCase();
  const sourceTz =
    source.includes("TIMESTAMPTZ") ||
    source.includes("WITH TIME ZONE") ||
    source.includes("TIMESTAMP WITH");
  const targetTz =
    target.includes("TIME ZONE") ||
    target.startsWith("TIMESTAMPTZ") ||
    target.startsWith("DATETIMEOFFSET");
  if (sourceTz && !targetTz) return "OFFSET_TO_UTC_TIMESTAMP";
  if (
    (source.startsWith("BOOL") || source.endsWith("BOOL")) &&
    /^(TINYINT|SMALLINT|INT|INTEGER|BIGINT|NUMBER|NUMERIC|DECIMAL)/.test(target)
  )
    return "BOOLEAN_TO_INTEGER";
  return "IDENTITY";
}

export function splitQualified(value: string, fallbackSchema: string) {
  const text = value.trim();
  const dot = text.indexOf(".");
  return dot > 0
    ? { schema: text.slice(0, dot), name: text.slice(dot + 1) }
    : { schema: fallbackSchema, name: text };
}
