# gzh-cli — 微信公众号发布命令行

`weixin-mp` 是一个一次性执行、执行完即退出的微信公众号命令行工具，用来管理多个公众号的素材、草稿和发布，不需要常驻的 HTTP 服务。
它同时兼容旧的 `/mpapi/` HTTP 接口写法：`weixin-mp curl ...`（或 `weixin-mp-curl ...`）会在本地直接执行原来发给 `/mpapi/*` 的 curl 请求。

- 不生成图片。封面请传入已经做好的图片。
- `draft add` 只写入草稿箱；`publish` 会真正发表，请谨慎使用。

## 环境要求

- Node.js 18 或更高版本
- npm
- bash（`bin/` 下的启动脚本是 bash 脚本）

## 安装

```bash
git clone https://github.com/panjiangyi/gzh-cli.git
cd gzh-cli
npm install

# 方式一：直接用项目里的脚本
./bin/weixin-mp --help

# 方式二：链接到 PATH（可选）
sudo ln -sf "$PWD/bin/weixin-mp" /usr/local/bin/weixin-mp
sudo ln -sf "$PWD/bin/weixin-mp" /usr/local/bin/wechat-mp
sudo ln -sf "$PWD/bin/weixin-mp-curl" /usr/local/bin/weixin-mp-curl

# 方式三：npm 全局链接（可选）
npm link
```

启动脚本会根据自身位置找到项目目录，所以用符号链接调用也可以。

## 配置公众号

复制示例文件，填入你自己的公众号信息：

```bash
cp wechat-accounts.example.json wechat-accounts.json
chmod 600 wechat-accounts.json
```

`wechat-accounts.json` 的格式：

```json
{
  "default": "account1",
  "accounts": {
    "account1": {
      "name": "示例公众号A",
      "app_id": "your_app_id",
      "app_secret": "your_app_secret"
    },
    "account2": {
      "name": "示例公众号B",
      "app_id": "your_app_id_2",
      "app_secret": "your_app_secret_2"
    }
  }
}
```

- `default`：不指定账号时使用的公众号。
- `accounts` 的 key 就是账号名（`app_name`），调用时用它选择公众号。

也可以用命令添加账号。密钥从环境变量读取，不会出现在命令行参数里：

```bash
export WX_ACCOUNT1_SECRET=...        # 你的 AppSecret
weixin-mp accounts add account1 --app-id <AppID> --secret-env WX_ACCOUNT1_SECRET --name 示例公众号A --default
```

账号文件的查找顺序：`--accounts <文件>` > 环境变量 `WEIXIN_ACCOUNTS_FILE` > 项目根目录下的 `wechat-accounts.json`。

也可以不建账号文件，直接传 `--app-id <AppID> --secret-env <存放 AppSecret 的环境变量名>`。

`wechat-accounts.json` 和 `.env` 已加入 `.gitignore`，不要把它们提交到仓库。

`.env`（可选）放在项目根目录，参考 `.env.example`：

| 变量 | 说明 |
|---|---|
| `API_KEY` | 仅旧 HTTP 服务 `/mpapi/*` 的鉴权用；命令行本身不需要 |
| `IMAGE_API_KEY` / `IMAGE_API_BASE_URL` / `IMAGE_MODEL` | 仅旧 HTTP 服务的文生图接口用；命令行不生成图片 |
| `PORT` | 仅旧 HTTP 服务用 |
| `WEIXIN_ACCOUNTS_FILE` | 账号配置文件路径 |
| `WEIXIN_MPAPI_HOSTS` | `weixin-mp curl` 额外视为旧 `/mpapi/` 请求的主机名，逗号分隔 |

调用微信接口的机器，其公网 IP 需要加入对应公众号后台的 IP 白名单。

## 用法

形式：`weixin-mp <对象> <动作> [账号] [内容]`

账号写在动作后面，省略时使用配置里的 `default`。内容可以是文件路径，也可以直接写文字。

### 公众号

```bash
weixin-mp accounts
weixin-mp accounts add <账号名> --app-id <AppID> --secret-env <环境变量名> [--name 显示名] [--default]
weixin-mp accounts remove <账号名>
weixin-mp accounts default <账号名>
weixin-mp token [账号]          # 检查能否获取 access_token，只显示长度
```

### 草稿

```bash
weixin-mp draft add [账号] <文章文件或文章内容> [--title 标题] [--cover 封面图|--cover-media-id ID] [--author 作者] [--digest 摘要]
weixin-mp draft list [账号]
weixin-mp draft get [账号] <草稿ID>
weixin-mp draft update [账号] <草稿ID> [文章文件或文章内容] [--title 标题] [--cover 封面图]
weixin-mp draft remove [账号] <草稿ID>
weixin-mp draft images [账号] --title 标题 --content 文字 --image-media-ids id1,id2
```

`draft add` 只进草稿箱。没写 `--title` 时，用文章的第一个标题，否则用文件名。

更新草稿时，如果只改标题或正文，请用 --digest 把原来的摘要一起传回去，否则微信可能用正文开头自动替换摘要。

### 发布

```bash
weixin-mp publish [账号] <文章文件或文章内容> --cover <封面图> [--method free|mass]
weixin-mp publish [账号] --draft <草稿ID> [--method free|mass]
weixin-mp articles [账号]
```

`publish` 会真正发表。默认 `--method free`（发布但不推送），`--method mass` 为群发。

### 图片和转换

```bash
weixin-mp material add [账号] <图片> [--type thumb|image]
weixin-mp image upload [账号] <图片>
weixin-mp convert <Markdown文件或Markdown内容>
```

### 旧写法与 curl 兼容

`--app <账号>` 以及 `draft-add`、`drafts`、`get-draft`、`update-draft`、`delete-draft`、`add-material`、`upload-image` 仍可用。

`weixin-mp curl ...` / `weixin-mp-curl ...` 接收和 curl 相同的参数。URL 路径含 `/mpapi/`，且主机是 `localhost`、`127.0.0.1`、端口为 3009，或主机名在 `WEIXIN_MPAPI_HOSTS` 中时，由命令行在本地执行；其他 URL 原样交给系统的 `curl`。

```bash
weixin-mp-curl -s -X POST "http://localhost:3009/mpapi/full-publish?app_name=account1" \
  -F 'title=测试文章' \
  -F 'markdown=@test-article.md' \
  -F 'cover=@./test-cover.jpg' \
  -F 'publish_method=draft'
```

`generate-cover` 在命令行模式下会直接报错，不再生成图片。

旧 `/mpapi/` 接口的详细说明见 [AGENT_GUIDE.md](AGENT_GUIDE.md)，命令一览见 [CLI.md](CLI.md)。

## 可选：旧 HTTP 服务

项目里保留了旧的常驻 HTTP 服务（`src/index.ts`、`src/routes.ts`），一般不需要启动：

```bash
npm run dev      # 或 npm run build && npm start
```

## 目录

| 路径 | 说明 |
|---|---|
| `bin/weixin-mp` | 命令行入口 |
| `bin/weixin-mp-curl` | curl 兼容入口 |
| `src/cli.ts` | 命令行实现 |
| `src/wechat-client.ts` | 微信接口封装 |
| `src/markdown-converter.ts` | Markdown 转微信内联样式 HTML |
| `src/index.ts`、`src/routes.ts`、`src/image-client.ts` | 旧 HTTP 服务 |
| `wechat-accounts.example.json` | 账号配置示例（占位值） |
| `.env.example` | 环境变量示例（占位值） |
| `test-publish.sh`、`test-article.md`、`test-cover.jpg` | 通过 curl 兼容入口测试写入草稿的脚本和素材（会真实调用微信接口） |
