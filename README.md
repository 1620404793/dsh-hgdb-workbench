# dsh-hgdb-workbench

DeepSeek Harness 内嵌的 HGDB 数据库工作台。

发行来源固定为 feature_hg。本仓保存发行说明、平台信息和制品校验记录，安装包通过 Releases 附件提供。

## 安装

从 Releases 下载与 Harness 宿主 OS/CPU 一致的 `.tgz` 与 `.sha256` 文件，核对 SHA256。桌面版在“插件 → 添加插件”输入安装包绝对路径，安装后启用并按提示重启。

命令行也可以使用 `dsh plugin --profile <profile> add /absolute/path/<package>.tgz`。

包名为 `dsh-hgdb-workbench`。旧版 `dsh-hgdb-agent-suite` 用户先移除旧插件，保留 `~/.hgdb/data` 后再安装新包。不要同时启用两个名称的插件。数据文件与 `credential.key` 应成对保留。

## 平台

Java 服务统一使用 Java 17，JDK 按 darwin-arm64、darwin-x64、linux-arm64、linux-x64、win32-x64 分包。当前为手动选包，未提供自动平台下载安装。macOS ARM64 已有本地验证，其他平台当前仅完成制品检查。Windows ARM64 和 Linux musl/Alpine 未纳入当前原生运行时清单。Windows 正常停机仍需专项验证。

平台声明和制品校验见 `platforms.json`、`release.json`；附件尚未上传时，不存在可下载的已发布版本。

## 发行范围

安装包随附 JDK、Java 服务和锁定的 SeaTunnel 运行时，程序安装不依赖开发检出。当前按平台离线包发行，尚未提供 npm 单入口或 Git 仓库直接安装入口。

## 许可

公开可下载不等于授予开源许可。自有应用沿用安装包中的许可元数据，第三方组件遵循各自许可。具体许可与声明保留在安装包内。
