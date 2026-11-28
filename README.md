# HGDB Agent Suite

面向瀚高数据库（HighGo Database）的数据库评估与迁移工作台。以 DSH（DeepSeek Harness）插件形式交付，提供一个本地 Web 界面、一个受管 Java 服务，以及四个领域 Agent。

工作台覆盖四类工作：异构数据库 SQL/DDL 改写、数据迁移、实例监控与巡检。源库支持 MySQL、Oracle、SQL Server、PostgreSQL（含 HGDB），共 16 个改写方向。

![总览页](screenshots/01-overview.png)

---

## 一、它做什么

| 能力 | 说明 | 是否连接数据库 |
|---|---|---|
| SQL/DDL 改写 | 四库 16 方向候选生成，含类型、表/索引/约束、查询、表达式、视图、序列、标量函数 | 可离线，粘贴文本即可 |
| 结构发布 | 改写结果落到目标库，带同名对象保护与幂等校验 | 是 |
| 数据迁移 | 全量 / 条件增量 / 实时 CDC，引擎为 SeaTunnel Zeta Local | 是 |
| 监控 | 连接数、TPS、SQL 耗时、锁等待、复制积压、WAL 生成量 | 是（只读采样） |
| 巡检 | 周期性健康报告，含证据快照 | 是（只读） |
| Agent | Orchestrator / Monitor / Inspection / Rewrite 四个预设，只读作答 | 经上述接口 |

改写引擎不执行 SQL，只产出候选与诊断。是否落到目标库由「结构发布」单独控制，且需要人工复核。

---

## 二、安装

### 2.1 环境要求

| 依赖 | 版本 | 说明 |
|---|---|---|
| Node.js | 24.9+ | DSH Host 运行时 |
| pnpm | 10+ | 包管理 |
| JDK | Corretto 17 | 平台与迁移引擎共用；版本由 `contracts/jdk.lock.json` 锁定 |

目录结构：本工程与官方 Harness 同级。

```
workspace/
├── deepseek-harness/     # 官方 Harness，不修改
└── hgdb-agent-suite/     # 本工程
```

### 2.2 从源码构建

按顺序执行，前一步失败不要继续：

```bash
# 1. Harness
cd deepseek-harness
pnpm install --frozen-lockfile
pnpm run build

# 2. 后端（Java 17）
cd ../hgdb-agent-suite
./scripts/build-java.sh test package

# 3. 插件前端
cd dsh-plugin
pnpm install --frozen-lockfile
pnpm run build
pnpm run typecheck
pnpm test

# 4. 注册插件并启动
cd ..
./scripts/install-plugin.sh
./scripts/start.sh
```

`build-java.sh test package` 会跑完整后端测试。只想快速出包可加 `-DskipTests`。

### 2.3 启动

```bash
./scripts/start.sh
```

终端会打印一行登录链接：

```
dsh web: http://192.168.x.x:3080/?token=xxxxxxxx
```

打开该链接，登录后从左侧选择「HGDB 工作台」。

> **令牌是一次性的**：链接里的 `token` 由 Host 每次启动随机生成，不会写入源码或日志文件。重启后必须使用新链接，直接刷新旧链接会被拒绝。

停止服务在启动终端按 `Ctrl+C`，Java 进程随之退出，`.data` 下的持久化数据保留。

### 2.4 从插件市场安装

市场安装没有源码检出，因此 JDK 通过 `contracts/jdk.lock.json` 锁定，构建时复制为 `dist/jdk.lock.json` 随包分发。

JDK 解析顺序：

1. 环境变量 `HGDB_JAVA_BIN`
2. 随包运行时
3. 受管缓存 `HGDB_JDK_CACHE`
4. 开发检出 `.runtime/`
5. 系统 JDK 17

前三级都会校验 JDK `release` 文件里的 `IMPLEMENTOR_VERSION`，不一致时标记 `exact=false` 并在工作台显示。全部找不到时不阻断插件加载，总览页会出现「安装运行时」按钮，点击后按当前平台下载并校验 SHA256。

支持平台：`darwin-arm64`、`darwin-x64`、`linux-arm64`、`linux-x64`、`win32-x64`。其他平台需显式设置 `HGDB_JAVA_BIN`。

### 2.5 卸载插件与数据

**在插件页移除插件不会删除用户数据**，这是有意设计：插件装在 profile 的 `node_modules` 下，数据在 `~/.hgdb/data`，两者互不引用。升级、卸载重装都不该丢数据源和任务历史。

需要连数据一起清理时用 `scripts/uninstall-plugin.sh`。之所以是脚本而不是 `package.json` 钩子：**pnpm 不执行卸载生命周期脚本**（对 pnpm 11.28.5 实测，`preuninstall` / `postuninstall` 均不触发），插件清单也没有可声明的卸载钩子字段。

```bash
# 只移除插件，数据保留（默认）
scripts/uninstall-plugin.sh

# 插件 + 数据一起清理
scripts/uninstall-plugin.sh --purge-data

# 保留 credential.key，只清业务库与运行时缓存
scripts/uninstall-plugin.sh --purge-data --keep-credentials

# 插件已在界面里删掉，只清数据
scripts/uninstall-plugin.sh --data-only
```

几条硬约束，脚本按它们实现：

- **数据先进废纸篓，绝不直接 `rm`**，误操作可从 Finder「放回原处」还原。
- **服务在运行就拒绝执行**。JVM 启动命令是 `java -Xmx1024m -jar <dataDir>/runtime/<sha256>.jar`，jar 名是内容摘要而非固定文件名，脚本按这个形态识别进程。强行删除会让数据库文件在写入中损坏。
- **插件移除失败时不动数据**。半删插件 + 清空数据是最坏状态，所以插件这步失败即中止。
- **`platform.db` 与其 `-wal`/`-shm` 作为一个整体删除**。只删主库会丢掉最新未 checkpoint 的事务。
- **`credential.key` 决定密码能否解密**。数据源密码以 `enc:v1:` 密文落库，密钥只存在这个文件里；删掉它，重装后所有已存密码都解不开，需要重新录入。

清理范围：`platform.db`(+wal/shm)、`runtime/`、`hgdb-java.log`、`service.lock`、`credential.key`（可选保留）、`~/.hgdb/jdk`。

---

## 三、页面说明

固定 8 个页签，没有二级菜单。

### 3.1 总览

![总览页](screenshots/01-overview.png)

顶部五个指标：数据源总量、结构迁移任务总量、改写任务总量、巡检报告总量、告警事件总量。

中间「任务动态」按三个桶分组：**未改写**（尚无改写记录）、**结构迁移未执行**（计划就绪但未跑）、**失败任务**（改写与迁移的失败并集）。三个桶都以 `deployment_plan` 的 `REWRITE_BATCH` 为统计口径，与任务列表同源，不会出现指标卡与列表数字对不上的情况。

下方依次是近 7 天告警趋势、需要关注（未关闭告警 / 失败任务 / 手册）、资产与任务结构（按库类型分布）、平台任务健康画像（结构迁移成功率）、原库改写批量任务成败。

### 3.2 数据源

![数据源页](screenshots/02-datasource.png)

两个子页签：**数据源管理**、**驱动管理**。

表格列：名称、类型、环境、主机/数据库、状态、监控/巡检开关、操作。

操作列四个动作：

- **测试** — 建立一次真实连接，成功后才标记为已验证
- **编辑** — 打开编辑弹窗，勾选「是否采集服务器指标」会展开 SSH 配置区
- **删除** — 二次确认后移除
- **监控 / 巡检开关** — 控制该实例是否进入采样与巡检范围

新增数据源点右上角「＋ 新增数据源」，弹窗内选择类型后填写主机、端口、库名、账号密码。密码以 AES-256-GCM 密文落库（`enc:v1:` 前缀），接口只写不读，列表与详情都不回显。

### 3.3 监控

![监控页](screenshots/03-monitor.png)

顶部选择实例与时间窗口（15 分钟 / 1 小时 / 6 小时 / 24 小时 / 7 天），右侧可刷新、配置告警规则、导出报告、发起 AI 诊断。

「01 核心性能趋势」八个指标卡：连接使用率、TPS、平均 SQL 耗时、慢 SQL、锁等待、缓存命中率、复制积压、活动告警。计数器类指标标注为差分速率，无基线时如实留空而不是补零。

「02 SQL 性能画像」按 `pg_stat_statements` 汇总：Top 5 高耗时 SQL、SQL 语句耗时分布、调用次数 Top、瞬时文件增长。Top 榜按累计总耗时排序，因此不提供 P95——该视图不记录单次执行耗时分布。

「03 性能洞察」是活动会话的堆叠面积图，按等待类别（CPU、锁等待、IO、客户端、IPC 等）拆解，用于定位某段时间的性能瓶颈来源。

再往下还有锁等待与会话、主备复制与 WAL、容量与存储、主机资源、数据库对象与维护健康、备份与恢复六个区块，可用上方页签直接跳到对应明细。

数据来源是真实采样。主机指标需要该数据源开启「采集服务器指标」并配置 SSH。

### 3.4 巡检

![巡检页](screenshots/04-inspection.png)

左侧选实例与报告版本，右侧是报告目录（19 个章节）与正文，按时间倒序，失败的报告会明确标注「失败」而不是隐藏。

右上角是**总体健康分**（0–100），由性能、配置、容量、安全、可用性、稳定性六个维度聚合。有采样证据的维度计入平均，未采集的维度不参与计算，不使用 0 分占位——否则「没采到」会被误读成「很差」。

「综合可视化」是一组可增删的图表，共 8 张：维度问题分布、扣分排行、六维健康雷达、章节状态分布、采集覆盖、问题章节、章节健康分、总体健康分。默认只放结论最靠前的四张，其余从右上角**添加图表**里按需挑；每张卡右上角的 × 把它移出总览，「恢复默认布局」一键回到初始四张。选择记在本地，刷新与导出都沿用同一份布局。上图是把总体健康分仪表盘加进总览后的样子。

报告正文包含检查项、证据快照、风险分级。报告留存周期在配置中心调整。

### 3.5 SQL 改写

在线改写：选好源库与目标库类型后粘贴 SQL 即可，右侧直接给出目标库候选。

![在线改写](screenshots/05-rewrite-online.png)

上图是一次真实改写的结果：`TOP 100` 转为 `LIMIT`、`ISNULL` 转为 `COALESCE`、`GETDATE()` 转为 `CURRENT_TIMESTAMP`，标识符统一加引号并补上 `DROP VIEW IF EXISTS`。左侧原文、右侧候选，可以手工继续修改。

批量改写按库对象来，先选数据源、加载对象、勾选要改写的表或视图：

![批量改写](screenshots/05-rewrite-batch.png)

- **在线改写** — 左侧选源库类型与目标库类型（四库 16 方向），中间粘贴 SQL，点「改写」（或 `⌘↵`）。右侧显示目标候选、结构检查、命中的规则、诊断信息。
- **数据库批量改写** — 每批脚本总长不超过 500000 字符；Agent 工具通道另限 1–20 项。失败项独立保存，导出时只包含已通过目标语法校验的版本，并附 manifest 清单。

改写结果要落到目标库时，走「结构迁移任务」——按冻结顺序逐对象执行，同名对象不覆盖：

![结构迁移任务](screenshots/09-migration-list.png)

每个任务标明来源改写任务、目标库与目标模式、对象数量、状态与创建时间。点「报告」看逐对象的执行顺序与结果，点「执行」按冻结顺序整体提交。已有同名对象时整批失败而不是部分成功，避免目标库停在半迁移状态。

改写不需要连接数据库。但要注意：**目标语法通过不等于数据库语义通过**。不理解的类型、索引或约束属性会直接阻断候选，不会静默降级。

### 3.6 同步

![同步页](screenshots/06-sync.png)

内嵌「瀚高同步技术专家」面板，分四步：工作台概览、项目信息、需求分析报告、同步方案。

这是纯前端知识库面板，**不调用工作台接口、不连接数据库、不执行同步**。用于迁移前的方案论证与风险评估，产出是文档而不是任务。

真正的数据迁移任务在「迁移」页（不在顶部导航，从总览的迁移链接进入）。

### 3.7 Agent

![Agent 页](screenshots/07-agent.png)

四个原生预设：

| 预设 | 职责 |
|---|---|
| HGDB Orchestrator | 统一入口，按问题分派给下列助手并汇总证据 |
| Monitor Agent | 负载趋势、连接会话、锁等待、告警归因 |
| Inspection Agent | 巡检报告解读、证据复核、风险分级 |
| Rewrite Agent | 改写候选解释、规则溯源 |

四个预设都是**只读**。它们读取已有接口数据并作答，不提交发布、不执行 DDL、不修改任务。能力口径以各卡片实际调用为准。

### 3.8 配置中心

![配置中心页](screenshots/08-settings.png)

左侧「数据保留周期」：监控原始负载、监控聚合负载、告警事件与通知历史、巡检报告与关联证据、SQL 改写导出记录、数据同步运行日志。

右侧「采集与清理策略」：核心指标采集周期、SQL 采集周期、连接使用率告警阈值、日常/按周期清理执行时间、清理失败自动重试、告警规则阈值（锁等待会话数、空闲事务会话数、长事务持续时间等）。

所有纳入监控或巡检的实例共用这套配置。清理前可用「预览清理范围」确认影响，不会直接删。

---

## 四、使用路径

### 4.1 只做 SQL 改写（不连数据库）

最快的一条路，不需要任何数据源：

1. 打开「SQL 改写」
2. 选源库类型与目标库类型
3. 粘贴 SQL，`⌘↵` 改写
4. 看右侧候选与诊断，人工修订
5. 保存版本（原文、候选、修订分别留档）

### 4.2 完整评估流程

1. **数据源** — 新增数据源 → 点「测试」验证连通
2. **SQL 改写** — 批量导入待改写对象，生成候选
3. **结构发布** — 选目标数据源 → 生成发布计划 → 执行
4. **监控** — 打开监控开关，观察目标库负载
5. **巡检** — 打开巡检开关，定期出报告

### 4.3 数据迁移：先出方案

迁移的前置工作是方案论证，而不是急着建任务。这一步在「同步」页签完成，产出是文档与风险清单：

![同步页](screenshots/06-sync.png)

1. 打开「同步」，进入「瀚高同步技术专家」
2. **项目信息** — 填写源库类型、目标库、数据量级与业务窗口
3. **需求分析报告** — 面板会梳理迁移范围、对象类型分布与关键约束
4. **同步方案** — 给出模式建议（全量 / 条件增量 / 实时 CDC）、类型映射要点、风险项与处置建议

这一整套是内嵌知识库驱动的只读面板，不调用接口、不连接数据库、不产生任务。它的价值在于**把该想清楚的事情先想清楚**：哪些表必须全量、哪些可以增量、哪些对象类型会阻断、时间窗口够不够。

方案确认后再进入实施阶段。实施相关的能力口径以 `GET /api/v1/sync/capabilities` 的 `implementedModes` 为准，界面与文档都不自行推断。

---

## 五、注意细节

### 5.1 密码与凭据

密码有三种放法，按安全程度排序：

```bash
# 最推荐：启动 Host 前用交互式终端读入，不进命令历史
read -r -s -p 'Database password: ' HGDB_DB_TEST_PASSWORD
export HGDB_DB_TEST_PASSWORD
./scripts/start.sh
```

zsh 写法：

```bash
read -r -s 'HGDB_DB_TEST_PASSWORD?Database password: '
```

其次是在工作台录入，以 AES-256-GCM 密文存储，密钥 `credential.key`（0600，仅属主可读）默认生成在数据目录，可用 `HGDB_CREDENTIAL_KEY` 覆盖。

**不要**把密码写进命令行参数、源码、SQL 文件或聊天。命令行的 `ps` 输出对同机其他用户可见。

更换或丢失 `credential.key` 会导致已有密码无法解密，必须在界面重新录入。

### 5.2 环境变量改动要重启

新增或修改环境变量后必须重启 Host。Java 进程继承的是 Host 启动那一刻的环境，运行中改环境变量不生效。

可覆盖的变量：`HGDB_JAVA_BIN`、`HGDB_JAR_PATH`、`HGDB_DATA_DIR`、`HGDB_JDK_CACHE`、`HGDB_SEATUNNEL_HOME`、`DSH_HOME`。编译时用 `HGDB_JAVA_HOME` 指定 JDK 17。

### 5.3 数据目录

默认 `.data`，位于 npm 包之外。包含 SQLite 元数据、审计记录、运行中任务的证据、加密密钥。

**不要删除 `.data`**。任务证据和审计记录不可重建。需要备份时在服务停止后整体复制。

### 5.4 修改代码后的构建顺序

只改前端：

```bash
cd dsh-plugin && pnpm run build && pnpm test
```

只改后端：

```bash
./scripts/build-java.sh -q -o -pl hgdb-boot -am -DskipTests package
```

两者都改，按 2.2 的完整顺序。构建完必须重启 Host——**已启动的 JVM 用的是它启动时校验过的 JAR 副本**，不会热加载新包。

改插件前端后还要注意：`dsh-plugin/dist` 不在版本控制内，`git switch` 到其他分支后不会自动更新。切换分支后要重新 `pnpm run build`，否则跑的是上一个分支的产物。

### 5.5 进程看护与残留

Host 以监督者身份管理 JVM。健康运行后异常退出会按 1s、2s、4s 退避自动重启，默认最多 5 次，超限转为 `FAILED`，工作台会出现「重启本地服务」按钮。

启动阶段就失败的情况（JAR 摘要不符、JDK 缺失、就绪超时）**不自动重试**，避免坏安装无意义空转。

若启动提示「数据目录已有运行中的服务」，说明有残留 JVM 仍持有 `.data/service.lock`：

```bash
lsof -nP .data/service.lock
```

定位进程后终止即可，再重新启动。

整机重启后仍需手动执行 `./scripts/start.sh`。登录链接含临时令牌，只有启动终端能打印，做成后台自启无法安全交付该链接。

### 5.6 能力口径只有一个来源

迁移模式、可执行状态、限制参数，唯一权威是运行时接口：

```bash
curl -H 'X-HGDB-Request: 1' <base>/hgdb/api/v1/sync/capabilities
```

界面、文档、Agent 回答都不得自行推断能力。若文档与接口冲突，以接口为准。

### 5.7 已知边界

- **四库方向未实连验收**：MySQL、Oracle、SQL Server、PostgreSQL 之间的迁移尚未跑真实数据库连实验证，各方向仍为 `UNVERIFIED`。
- **结构发布仅支持 PostgreSQL/HGDB 目标**：MySQL、Oracle、SQL Server 的 JDBC 已引入，但不等于支持向这三库发布改写 DDL。
- **同名对象不覆盖**：目标已存在对象时返回 `409 OBJECT_ALREADY_EXISTS`，不会替换、删除或静默跳过。需要人工决定。
- **跨输入项依赖未实现**：批量改写里，A 项的表依赖 B 项的索引时不会自动串联，需放进同一输入项。
- **TLS 与专用认证**：按真实数据库配置另行适配，本版不提供关闭证书校验的开关。

---

## 六、验证

后端全量测试与打包：

```bash
./scripts/build-java.sh -q -o test package
```

前端类型检查与测试：

```bash
cd dsh-plugin
pnpm run build
pnpm run typecheck
pnpm test
```

JAR 内容校验（防止 BOM 静默覆盖锁定版本）：

```bash
python3 scripts/verify-jar.py
```

针对运行中服务的冒烟测试，把启动终端里的完整登录链接放进 `HGDB_DSH_URL`：

```bash
node scripts/smoke-profile.mjs
unset HGDB_DSH_URL
```

冒烟只写入少量候选与审计元数据，不连接数据库、不执行 DDL。
