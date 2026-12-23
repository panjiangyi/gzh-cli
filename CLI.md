# weixin-mp 命令行

一次性执行后退出。不生成图片。封面请传入已经做好的图片，生成图片由别的工具负责。

形式：`weixin-mp <对象> <动作> [账号] [内容]`

账号写在动作后面。省略账号时使用配置里的 default。内容可以是文件路径，也可以是文字本身。

## 公众号

```bash
weixin-mp accounts
weixin-mp accounts add <账号名> --app-id <AppID> --secret-env <环境变量名> [--name 显示名] [--default]
weixin-mp accounts remove <账号名>
weixin-mp accounts default <账号名>
weixin-mp token [账号]
```

添加账号时，密钥从环境变量读取，不要写在命令行里。`accounts` 列表不显示密钥。

## 草稿

```bash
weixin-mp draft add [账号] <文章文件或文章内容> --cover <封面图>
weixin-mp draft list [账号]
weixin-mp draft get [账号] <草稿ID>
weixin-mp draft update [账号] <草稿ID> [文章文件或文章内容] [--title 标题] [--cover 封面图]
weixin-mp draft remove [账号] <草稿ID>
weixin-mp draft images [账号] --title 标题 --content 文字 --image-media-ids id1,id2
```

`draft add` 只进草稿箱。没写 `--title` 时，用文章的第一个标题，否则用文件名。

## 发布

```bash
weixin-mp publish [账号] <文章文件或文章内容> --cover <封面图> [--method free|mass]
weixin-mp publish [账号] --draft <草稿ID> [--method free|mass]
weixin-mp articles [账号]
```

`publish` 会真正发表。默认 `--method free`，`--method mass` 为群发。

## 图片和转换

```bash
weixin-mp material add [账号] <图片> [--type thumb|image]
weixin-mp image upload [账号] <图片>
weixin-mp convert <Markdown文件或Markdown内容>
```

## 旧写法

`--app <账号>` 以及 `draft`、`draft-add`、`drafts`、`get-draft`、`update-draft`、`delete-draft`、`add-material`、`upload-image` 仍可用。

`weixin-mp-curl` 仍处理旧的 `/mpapi/` 请求，但 `generate-cover` 会直接报错，不再生成图片。
