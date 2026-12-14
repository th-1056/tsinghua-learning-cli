# tsinghua-learning-cli

清华大学网络学堂（learn.tsinghua.edu.cn）的命令行工具和 MCP 服务。在终端里查作业、公告、课程文件，增量下载课件和附件；也能作为 MCP 服务接入 Claude Code、Codex 等 AI agent，让 agent 帮你查截止时间、读课件、总结公告。

> 非官方工具，与清华大学无关。只访问你本人账号有权限的内容，请遵守学校的相关规定，不要传播课程资料。

## 功能

- **登录**：支持统一认证的二次认证（微信、短信、TOTP）。完成一次后本机被登记为受信任设备，之后静默登录。凭据存进系统凭据库（Windows 凭据管理器 / macOS 钥匙串 / Linux Secret Service），不写任何明文文件。
- **查询**：学期、课程、课程文件、作业（截止时间、剩余时间、提交与成绩）、公告。课程参数支持名称缩写，比如 `抽代` 能匹配“抽象代数”。所有查询都能输出 `--json`。
- **下载**：课程文件、作业附件（题目、参考答案、我的提交、批改）、公告附件。增量下载，已下载且没更新的自动跳过；老师更新了文件、而你本地改过（比如做了批注）时，另存新版本，不覆盖你的文件。
- **MCP 服务**：9 个工具，包括查询、下载、读取已下载文档的文本（PDF 按页、pptx 按幻灯片、docx、ipynb、纯文本）。

## 安装

需要 Node.js 20 或更高版本。

```bash
npm install -g tsinghua-learning-cli
```

装好后任何终端里都能直接用 `thu` 命令。升级用同一条命令，卸载用 `npm uninstall -g tsinghua-learning-cli`。

从源码安装（想改代码时用）：

```bash
git clone https://github.com/th-1056/tsinghua-learning-cli.git
cd tsinghua-learning-cli
npm install
npm run build        # 编译到 dist/
npm link             # 把 thu 命令指向这个目录，之后改完代码重新 build 即可生效
```

## 登录

```bash
thu login
```

依次输入学号和统一认证密码。如果服务器要求二次认证，选择验证方式并输入验证码，程序会把本机登记为受信任设备（会占用一个受信任设备名额，名额满了需要先到 id.tsinghua.edu.cn 的账号设置里删除旧设备）。之后所有命令和 MCP 服务都会静默登录。

`thu logout` 删除本机保存的凭据。

## 常用命令

```bash
thu courses                     # 本学期课程
thu hw -p                       # 还没交、还能交的作业，按截止时间排序
thu hw 抽代 --show <作业ID>      # 作业说明、附件、批改意见
thu notices -u                  # 未读公告
thu notices 统计 --show <公告ID> # 公告全文
thu files 抽代 --new            # 抽象代数的新文件
thu files -k 习题               # 所有课程里名字含“习题”的文件
```

各命令都支持 `-s <学期>`（如 `2025-2026-1`）、`-n <条数>`、`--json`，用 `thu <命令> --help` 查看全部选项。

## 下载

```bash
thu dl --dry-run                # 预览本学期全部课程文件
thu dl 抽代                     # 下载抽象代数的课程文件
thu dl -t hw 抽代               # 抽象代数的作业附件
thu dl -t all --new             # 所有新内容：未读文件、未交作业的附件、未读公告的附件
thu dl --id <文件ID>            # 指定文件
```

默认下载到 `~/Downloads/网络学堂`，可以用 `-o <目录>` 或环境变量 `THU_DOWNLOAD_DIR` 修改。目录结构：

```
<学期>/<课程>/<分类>/<文件名>              课程文件
<学期>/<课程>/作业/<作业标题>/<附件>        作业附件（答案-、我的提交-、批改- 前缀区分）
<学期>/<课程>/公告附件/<公告标题>/<附件>    公告附件
```

增量信息记在下载根目录的 `.thu-download.json` 里。

## 作为 MCP 服务使用

先在终端完成 `thu login`，然后把服务注册到 agent。下面的写法直接调用全局命令 `thu`；从源码运行的话，把 `thu` 换成 `node /path/to/tsinghua-learning-cli/dist/cli.js`。

Claude Code：

```bash
claude mcp add --scope user thu-learn -- thu mcp
```

Codex（`~/.codex/config.toml`）：

```toml
[mcp_servers.thu-learn]
command = "thu"
args = ["mcp"]
```

其他支持 `mcpServers` JSON 配置的客户端：

```json
{
  "mcpServers": {
    "thu-learn": { "command": "thu", "args": ["mcp"] }
  }
}
```

Windows 上全局命令实际是 `thu.cmd`。有些客户端不经过 shell 直接启动进程，会报找不到 `thu`，这时用 `cmd /c` 包一层：Claude Code 写成 `claude mcp add --scope user thu-learn -- cmd /c thu mcp`；JSON/TOML 配置写成 `command = "cmd"`、`args = ["/c", "thu", "mcp"]`。

| 工具 | 作用 |
|---|---|
| `list_semesters` / `list_courses` | 学期、课程 |
| `list_files` | 课程文件 |
| `list_homework` / `get_homework` | 作业列表、作业详情 |
| `list_notices` / `get_notice` | 公告列表、公告全文 |
| `download` | 下载到本机下载目录 |
| `read_document` | 读取已下载文档的文本，没下载的会先下载 |

安全设计：

- 工具参数里没有密码，凭据只从系统凭据库读取。未登录时工具会提示用户在终端运行 `thu login`。
- 对网络学堂只读，不提供提交作业等写操作。
- `read_document` 只能读下载目录里的文件。

## 开发

```bash
npm run build      # 编译 TypeScript 到 dist/
npm run dev -- hw  # 不编译直接运行
npm publish        # 发布到 npm（发布前会自动 build）
```

MCP 客户端运行的是 `dist/` 里的代码，改完源码要重新 `npm run build`。

## 致谢

- 网络学堂接口封装使用 [thu-learn-lib](https://github.com/Harry-Chen/thu-learn-lib)（MIT）。
- 统一认证二次认证、登记受信任设备的接口行为，参考了 [thu-info-app](https://github.com/thu-info-community/thu-info-app) 的公开实现来了解（该项目采用 Business Source License 1.1）。本仓库没有包含其代码。

## 许可

[MIT](LICENSE)
