#!/usr/bin/env node
/**
 * One-shot WeChat Official Account CLI (weixin-mp).
 * Covers every capability of the old resident HTTP service (/mpapi/*),
 * does the work once and exits. No resident process is started.
 *
 * Account selection (never hardcoded):
 *   --app <name>                 key in the accounts config (default: config "default")
 *   --accounts <file>            accounts config path (or env WEIXIN_ACCOUNTS_FILE)
 *   --app-id <id> --secret-env <ENV_NAME>
 *                                credentials directly; the secret is read from the named
 *                                environment variable, never from the command line.
 */
import dotenv from "dotenv";
import { readFileSync, existsSync, statSync } from "fs";
import { readFile, writeFile, mkdir, unlink, chmod, rename } from "fs/promises";
import { join, resolve, dirname, basename } from "path";
import { fileURLToPath } from "url";
import { spawnSync } from "child_process";
import {
  getAccessToken,
  addMaterial,
  uploadImageBuffer,
  addDraft,
  addImageDraft,
  updateDraft,
  deleteDraft,
  getDraftsList,
  getDraftById,
  getPublishedArticles,
  freePublish,
  massSend,
} from "./wechat-client.js";
import { markdownToWechatHtml } from "./markdown-converter.js";

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
dotenv.config({ path: join(PROJECT_ROOT, ".env"), quiet: true } as any);

interface WechatAccount { name?: string; app_id: string; app_secret: string }
interface WechatAccounts { default?: string; accounts: Record<string, WechatAccount> }
type Args = Record<string, string | boolean> & { _cmd: string; _pos: string[] };

function accountsPath(args?: Args): string {
  if (args && typeof args.accounts === "string") return resolve(String(args.accounts));
  if (process.env.WEIXIN_ACCOUNTS_FILE) return resolve(process.env.WEIXIN_ACCOUNTS_FILE);
  return join(PROJECT_ROOT, "wechat-accounts.json");
}

function loadAccounts(args?: Args): WechatAccounts {
  const p = accountsPath(args);
  if (!existsSync(p)) return { accounts: {} };
  const cfg = JSON.parse(readFileSync(p, "utf-8"));
  if (!cfg.accounts || typeof cfg.accounts !== "object") cfg.accounts = {};
  return cfg;
}

function resolveAccount(sel: { app?: string; appId?: string; secretEnv?: string }, args?: Args): WechatAccount & { key: string } {
  if (sel.appId || sel.secretEnv) {
    if (!sel.appId || !sel.secretEnv) throw new Error("--app-id and --secret-env must be used together");
    const secret = process.env[sel.secretEnv];
    if (!secret) throw new Error("environment variable '" + sel.secretEnv + "' is not set (it must hold the app secret)");
    return { key: "(direct)", app_id: sel.appId, app_secret: secret };
  }
  const cfg = loadAccounts(args);
  const name = sel.app || cfg.default || "";
  const known = Object.keys(cfg.accounts).join(", ") || "(none)";
  if (!name) {
    throw new Error("no account specified: pass --app <name>, or --app-id <id> --secret-env <ENV>. Configured accounts: " + known);
  }
  const account = cfg.accounts[name];
  if (!account) {
    throw new Error("account '" + name + "' not found in " + accountsPath(args) + ". Configured accounts: " + known);
  }
  if (!account.app_id || !account.app_secret) throw new Error("app_id and app_secret are required for account '" + name + "'");
  return { ...account, key: name };
}

function accountFromArgs(args: Args) {
  return resolveAccount({
    app: typeof args.app === "string" ? args.app : undefined,
    appId: typeof args["app-id"] === "string" ? String(args["app-id"]) : undefined,
    secretEnv: typeof args["secret-env"] === "string" ? String(args["secret-env"]) : undefined,
  }, args);
}

async function tokenFor(args: Args): Promise<{ token: string; key: string }> {
  const acc = accountFromArgs(args);
  return { token: await getAccessToken(acc.app_id, acc.app_secret), key: acc.key };
}

function parseArgs(argv: string[]): Args {
  const out: Record<string, any> = {};
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      let key = a.slice(2);
      let val: string | boolean = true;
      const eq = key.indexOf("=");
      if (eq >= 0) { val = key.slice(eq + 1); key = key.slice(0, eq); }
      else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) { val = next; i++; }
      }
      out[key] = val;
    } else positionals.push(a);
  }
  out._cmd = positionals[0] || "";
  out._pos = positionals.slice(1);
  return out as Args;
}

const str = (v: any) => (v === undefined || v === true || v === false ? "" : String(v));
function out(obj: any) { console.log(JSON.stringify(obj, null, 2)); }

function usage(code = 1): never {
  console.log([
"weixin-mp — 微信公众号命令行（一次性执行后退出）。不生成图片，封面请传入已经做好的图片。",
"",
"形式: weixin-mp <对象> <动作> [账号] [内容]",
"账号写在动作后面。省略账号时使用配置里的 default。内容可以是文件路径，也可以是文字本身。",
"",
"公众号:",
"  accounts                                  列出已配置公众号，不显示密钥",
"  accounts add <账号名> --app-id <AppID> --secret-env <环境变量名> [--name 显示名] [--default]",
"  accounts remove <账号名>",
"  accounts default <账号名>",
"  token [账号]                              检查能否获取 access_token，只显示长度",
"",
"草稿:",
"  draft add [账号] <文章文件或文章内容> [--title 标题] [--cover 封面图|--cover-media-id ID] [--author 作者] [--digest 摘要]",
"  draft images [账号] --title 标题 --content 文字 --image-media-ids id1,id2",
"  draft list [账号] [--all]",
"  draft get [账号] <草稿ID> [--out 文件]",
"  draft update [账号] <草稿ID> [文章文件或文章内容] [--title 标题] [--cover 封面图]",
"  draft remove [账号] <草稿ID>",
"",
"发布:",
"  publish [账号] <文章文件或文章内容> [--title 标题] [--cover 封面图] [--method free|mass]",
"  publish [账号] --draft <草稿ID> [--method free|mass]",
"  articles [账号]                           已发布文章列表",
"",
"图片和转换:",
"  material add [账号] <图片> [--type thumb|image]",
"  image upload [账号] <图片>",
"  convert <Markdown文件或Markdown内容>",
"",
"兼容旧写法: --app <账号>，以及 draft、draft-add、drafts、get-draft、update-draft、delete-draft、add-material、upload-image。",
"旧脚本的 curl 兼容入口仍可用。generate-cover 不再提供。",
  ].join("\n"));
  process.exit(code);
}

async function readInput(input: string): Promise<string> {
  const p = resolve(input);
  if (existsSync(p) && statSync(p).isFile()) return readFile(p, "utf-8");
  return input;
}

async function replaceInlineImages(accessToken: string, html: string): Promise<string> {
  let result = html;
  const imgRegex = /<img[^>]+src=["']([^"']+)["'][^>]*>/gi;
  const srcs: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = imgRegex.exec(html)) !== null) {
    if (!m[1].includes("mmbiz.qpic.cn") && !srcs.includes(m[1])) srcs.push(m[1]);
  }
  for (const src of srcs) {
    try {
      let buf: Buffer;
      if (/^https?:\/\//i.test(src)) {
        const r = await fetch(src);
        if (!r.ok) continue;
        buf = Buffer.from(await r.arrayBuffer());
      } else if (existsSync(resolve(src))) {
        buf = await readFile(resolve(src));
      } else continue;
      const wxUrl = await uploadImageBuffer(accessToken, buf, "inline_" + Date.now() + ".jpg");
      result = result.split(src).join(wxUrl);
    } catch { /* skip failed images */ }
  }
  return result;
}

async function makeCoverMaterial(token: string, cover: string): Promise<{ media_id: string; url: string }> {
  if (!cover) throw new Error("cover image file is required; this command does not generate images");
  const tmpDir = join(PROJECT_ROOT, ".tmp");
  if (!existsSync(tmpDir)) await mkdir(tmpDir, { recursive: true });
  const buf: Buffer = await readFile(resolve(cover));
  const p = join(tmpDir, "cli_cover_" + Date.now() + "_" + process.pid + ".jpg");
  await writeFile(p, buf);
  try { return await addMaterial(token, p, "thumb"); }
  finally { if (existsSync(p)) await unlink(p); }
}

async function cmdDraft(args: Args) {
  const title = str(args.title);
  const md = str(args.markdown);
  const htmlIn = str(args.html);
  const method = str(args.method) || "draft";
  if (!title || (!md && !htmlIn)) throw new Error("--title and --markdown or --html are required");
  if (!["draft", "free", "mass"].includes(method)) throw new Error("--method must be draft|free|mass");
  if (args["cover-prompt"] !== undefined) throw new Error("image generation is not part of weixin-mp; pass an existing cover image with --cover");
  const cover = str(args.cover), coverId = str(args["cover-media-id"]);
  if (!cover && !coverId) throw new Error("--cover or --cover-media-id is required");
  const { token, key } = await tokenFor(args);
  let thumb = coverId;
  if (!thumb) thumb = (await makeCoverMaterial(token, cover)).media_id;
  let html = htmlIn ? await readInput(htmlIn) : markdownToWechatHtml(await readInput(md));
  html = await replaceInlineImages(token, html);
  const article: any = { title, content: html, thumb_media_id: thumb, author: str(args.author), content_source_url: str(args["source-url"]) };
  if (str(args.digest)) article.digest = str(args.digest);
  const draftMediaId = await addDraft(token, article);
  if (method === "draft") return out({ draft_media_id: draftMediaId, media_id: draftMediaId, method, app: key });
  if (method === "mass") return out({ draft_media_id: draftMediaId, msg_id: await massSend(token, draftMediaId), method, app: key });
  return out({ draft_media_id: draftMediaId, publish_id: await freePublish(token, draftMediaId), method, app: key });
}

async function cmdDraftAdd(args: Args) {
  const htmlIn = str(args.html), thumb = str(args["thumb-media-id"]);
  if (!htmlIn || !thumb) throw new Error("--html and --thumb-media-id are required");
  const { token, key } = await tokenFor(args);
  let html = await readInput(htmlIn);
  if (!args["no-inline-images"]) html = await replaceInlineImages(token, html);
  const article: any = { title: str(args.title) || "Untitled", content: html, thumb_media_id: thumb, author: str(args.author), content_source_url: str(args["source-url"]) };
  if (str(args.digest)) article.digest = str(args.digest);
  const media_id = await addDraft(token, article);
  out({ media_id, app: key });
}

async function cmdDraftImages(args: Args) {
  const title = str(args.title), content = str(args.content) ? await readInput(str(args.content)) : "";
  const ids = str(args["image-media-ids"]).split(",").map((s) => s.trim()).filter(Boolean);
  if (!title || !content || !ids.length) throw new Error("--title, --content and --image-media-ids are required");
  const { token, key } = await tokenFor(args);
  const media_id = await addImageDraft(token, {
    title, content, image_media_ids: ids,
    need_open_comment: Number(str(args["need-open-comment"]) || 0),
    only_fans_can_comment: Number(str(args["only-fans-can-comment"]) || 0),
  });
  out({ media_id, app: key });
}

function draftItem(g: any): any {
  if (g && Array.isArray(g.news_item)) return g.news_item[0] || {};
  if (g && g.content && Array.isArray(g.content.news_item)) return g.content.news_item[0] || {};
  return {};
}

async function cmdUpdateDraft(args: Args) {
  const fields: Record<string, any> = {};
  let mid = str(args["media-id"]) || str(args._pos[0]);
  if (str(args.payload)) {
    const p = JSON.parse(await readFile(resolve(str(args.payload)), "utf-8"));
    mid = mid || p.media_id;
    for (const k of ["title", "content", "thumb_media_id", "author", "digest", "content_source_url"]) {
      if (p[k] !== undefined && p[k] !== "") fields[k] = p[k];
    }
    if (p.html !== undefined) fields.content = p.html;
  }
  if (!mid) throw new Error("--media-id is required");
  if (args.title !== undefined) fields.title = str(args.title);
  if (str(args.html)) fields.content = await readInput(str(args.html));
  else if (str(args.markdown)) fields.content = markdownToWechatHtml(await readInput(str(args.markdown)));
  if (str(args["thumb-media-id"])) fields.thumb_media_id = str(args["thumb-media-id"]);
  const map: [string, string][] = [["author", "author"], ["digest", "digest"], ["source-url", "content_source_url"]];
  for (const [a, k] of map) if (args[a] !== undefined) fields[k] = str(args[a]);
  const newCover = str(args.cover);
  if (!Object.keys(fields).length && !newCover) throw new Error("nothing to update: give --payload, --title, --html/--markdown, --cover/--thumb-media-id, --author, --digest or --source-url");
  const { token, key } = await tokenFor(args);
  const cur: any = await getDraftById(token, mid);
  const it = draftItem(cur);
  let thumb = fields.thumb_media_id;
  if (newCover) thumb = (await makeCoverMaterial(token, newCover)).media_id;
  const merged: any = {
    media_id: mid,
    title: fields.title ?? it.title,
    content: fields.content ?? it.content,
    thumb_media_id: thumb || it.thumb_media_id,
    author: fields.author ?? it.author,
    digest: fields.digest ?? it.digest,
    content_source_url: fields.content_source_url ?? it.content_source_url,
  };
  if (merged.content) merged.content = await replaceInlineImages(token, merged.content);
  await updateDraft(token, merged);
  out({ success: true, media_id: mid, thumb_media_id: merged.thumb_media_id, app: key });
}

async function listDraftsRaw(token: string, offset: number, count: number): Promise<any> {
  const res = await fetch("https://api.weixin.qq.com/cgi-bin/draft/batchget?access_token=" + token, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ offset, count, no_content: 0 }),
  });
  const data: any = await res.json();
  if (data.errcode && data.errcode !== 0) throw new Error("WeChat API error: " + data.errcode + " - " + data.errmsg);
  return data;
}

async function cmdDrafts(args: Args) {
  const { token } = await tokenFor(args);
  const count = Number(str(args.count) || 20);
  let offset = Number(str(args.offset) || 0);
  if (!args.all) {
    if (args.full) return out(await listDraftsRaw(token, offset, count));
    return out(await getDraftsList(token, offset, count));
  }
  const items: any[] = [];
  let total = 0;
  while (true) {
    const d: any = args.full ? await listDraftsRaw(token, offset, count) : await getDraftsList(token, offset, count);
    total = d.total_count || 0;
    const got = (args.full ? d.item : d.items) || [];
    items.push(...got);
    if (got.length < count || items.length >= total) break;
    offset += count;
  }
  if (args.full) return out({ total_count: total, item_count: items.length, item: items });
  out({ total_count: total, items });
}

async function cmdGetDraft(args: Args) {
  const mediaId = str(args["media-id"]) || str(args._pos[0]);
  if (!mediaId) throw new Error("--media-id is required");
  const { token } = await tokenFor(args);
  const g: any = await getDraftById(token, mediaId);
  const text = JSON.stringify(g, null, 2);
  if (str(args.out)) {
    await writeFile(resolve(str(args.out)), text);
    const it = draftItem(g);
    console.log(JSON.stringify({ saved: str(args.out), media_id: mediaId, update_time: g.update_time, title: it.title }));
  } else console.log(text);
}

async function cmdDeleteDraft(args: Args) {
  const mediaId = str(args["media-id"]) || str(args._pos[0]);
  if (!mediaId) throw new Error("--media-id is required");
  const { token } = await tokenFor(args);
  await deleteDraft(token, mediaId);
  out({ success: true, media_id: mediaId });
}

async function cmdPublish(args: Args) {
  const mediaId = str(args["media-id"]);
  const method = str(args.method) || "free";
  if (!mediaId) throw new Error("--media-id is required");
  const { token } = await tokenFor(args);
  if (method === "mass") return out({ media_id: mediaId, msg_id: await massSend(token, mediaId), method });
  out({ media_id: mediaId, publish_id: await freePublish(token, mediaId), method: "free" });
}

async function cmdArticles(args: Args) {
  const rest = args._pos[0] === "list" ? args._pos.slice(1) : args._pos.slice(0);
  const articleRest = applyAccountPositional(args, rest, false);
  if (articleRest[0]) throw new Error("account '" + articleRest[0] + "' not found");
  const { token } = await tokenFor(args);
  out(await getPublishedArticles(token, Number(str(args.offset) || 0), Number(str(args.count) || 20)));
}

async function cmdAddMaterial(args: Args) {
  const file = str(args.file);
  if (!file) throw new Error("--file is required");
  const type = (str(args.type) || "thumb") as "thumb" | "image";
  const { token } = await tokenFor(args);
  out(await addMaterial(token, resolve(file), type));
}

async function cmdUploadImage(args: Args) {
  const file = str(args.file);
  if (!file) throw new Error("--file is required");
  const { token } = await tokenFor(args);
  out({ url: await uploadImageBuffer(token, await readFile(resolve(file)), "image.jpg") });
}


async function cmdConvert(args: Args) {
  const md = str(args.markdown) || args._pos.join("\n");
  if (!md) throw new Error("--markdown is required");
  out({ html: markdownToWechatHtml(await readInput(md)) });
}

async function cmdToken(args: Args) {
  const tokenRest = applyAccountPositional(args, args._pos.slice(0), false);
  if (tokenRest[0]) throw new Error("account '" + tokenRest[0] + "' not found");
  const { token, key } = await tokenFor(args);
  out({ app: key, ok: !!token, access_token_length: token.length });
}


function knownAccount(name: string, args: Args): boolean {
  if (!name) return false;
  const cfg = loadAccounts(args);
  return Object.prototype.hasOwnProperty.call(cfg.accounts, name);
}

function applyAccountPositional(args: Args, rest: string[], articleExpected: boolean): string[] {
  if (typeof args.app === "string" || typeof args["app-id"] === "string") return rest;
  if (rest.length >= 2) {
    if (!knownAccount(rest[0], args)) {
      const known = Object.keys(loadAccounts(args).accounts).join(", ") || "(none)";
      throw new Error("account '" + rest[0] + "' not found. Configured accounts: " + known);
    }
    args.app = rest[0];
    return rest.slice(1);
  }
  if (rest.length === 1 && knownAccount(rest[0], args) && !articleExpected) {
    args.app = rest[0];
    return [];
  }
  if (rest.length === 1 && knownAccount(rest[0], args) && articleExpected) {
    const p = resolve(rest[0]);
    if (!(existsSync(p) && statSync(p).isFile())) {
      args.app = rest[0];
      return [];
    }
  }
  return rest;
}

function titleFromArticle(text: string, source: string): string {
  const heading = text.match(/^#{1,3}\s+(.+)$/m);
  if (heading) return heading[1].trim();
  const htmlTitle = text.match(/<h1[^>]*>(.*?)<\/h1>/i);
  if (htmlTitle) return htmlTitle[1].replace(/<[^>]+>/g, "").trim();
  const p = resolve(source);
  if (source && existsSync(p) && statSync(p).isFile()) return basename(p).replace(/\.[^.]+$/, "");
  return "";
}

async function saveAccounts(args: Args, cfg: WechatAccounts) {
  const p = accountsPath(args);
  const tmp = p + ".tmp-" + process.pid;
  await writeFile(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, p);
  await chmod(p, 0o600);
}

async function cmdAccountsAdd(args: Args) {
  const name = str(args._pos[1]);
  const appId = str(args["app-id"]);
  const secretEnv = str(args["secret-env"]);
  if (!name) throw new Error("usage: weixin-mp accounts add <账号名> --app-id <AppID> --secret-env <环境变量名>");
  if (!appId) throw new Error("--app-id is required");
  if (!secretEnv) throw new Error("--secret-env is required; the secret is read from that environment variable");
  const secret = process.env[secretEnv];
  if (!secret) throw new Error("environment variable '" + secretEnv + "' is not set");
  const cfg = loadAccounts(args);
  if (cfg.accounts[name] && !args.force) throw new Error("account '" + name + "' already exists; pass --force to replace it");
  cfg.accounts[name] = { name: str(args.name) || name, app_id: appId, app_secret: secret };
  if (args.default || !cfg.default) cfg.default = name;
  await saveAccounts(args, cfg);
  out({ added: name, default: cfg.default || null, config: accountsPath(args) });
}

async function cmdAccountsRemove(args: Args) {
  const name = str(args._pos[1]);
  if (!name) throw new Error("usage: weixin-mp accounts remove <账号名>");
  const cfg = loadAccounts(args);
  if (!cfg.accounts[name]) throw new Error("account '" + name + "' not found");
  delete cfg.accounts[name];
  if (cfg.default === name) {
    const next = Object.keys(cfg.accounts)[0];
    if (next) cfg.default = next; else delete cfg.default;
  }
  await saveAccounts(args, cfg);
  out({ removed: name, default: cfg.default || null });
}

async function cmdAccountsDefault(args: Args) {
  const name = str(args._pos[1]);
  if (!name) throw new Error("usage: weixin-mp accounts default <账号名>");
  const cfg = loadAccounts(args);
  if (!cfg.accounts[name]) throw new Error("account '" + name + "' not found");
  cfg.default = name;
  await saveAccounts(args, cfg);
  out({ default: name });
}

async function prepareArticle(args: Args, source: string): Promise<{ title: string; html: string; source: string }> {
  const raw = await readInput(source);
  const looksHtml = /^\s*</.test(raw) || /\.html?$/i.test(source);
  const html = looksHtml ? raw : markdownToWechatHtml(raw);
  const title = str(args.title) || titleFromArticle(raw, source);
  if (!title) throw new Error("title is required: pass --title, or start the article with a Markdown heading");
  return { title, html, source };
}

async function createDraftFromArticle(args: Args, source: string, method: string) {
  const cover = str(args.cover), coverId = str(args["cover-media-id"]);
  if (!cover && !coverId) throw new Error("--cover or --cover-media-id is required; this command does not generate images");
  const prepared = await prepareArticle(args, source);
  const { token, key } = await tokenFor(args);
  let thumb = coverId;
  if (!thumb) thumb = (await makeCoverMaterial(token, cover)).media_id;
  let html = await replaceInlineImages(token, prepared.html);
  const article: any = { title: prepared.title, content: html, thumb_media_id: thumb, author: str(args.author), content_source_url: str(args["source-url"]) };
  if (str(args.digest)) article.digest = str(args.digest);
  const draftMediaId = await addDraft(token, article);
  if (method === "draft") return out({ draft_media_id: draftMediaId, media_id: draftMediaId, method, app: key });
  if (method === "mass") return out({ draft_media_id: draftMediaId, msg_id: await massSend(token, draftMediaId), method, app: key });
  return out({ draft_media_id: draftMediaId, publish_id: await freePublish(token, draftMediaId), method, app: key });
}

async function dispatchDraft(args: Args) {
  const sub = str(args._pos[0]);
  const known = ["add", "images", "list", "get", "update", "remove"];
  if (!known.includes(sub)) return await cmdDraft(args);
  let rest = args._pos.slice(1);
  if (sub === "add") {
    rest = applyAccountPositional(args, rest, true);
    if (!rest[0]) throw new Error("usage: weixin-mp draft add [账号] <文章文件或文章内容> --cover <封面图>");
    return await createDraftFromArticle(args, rest.join("\n"), "draft");
  }
  if (sub === "images") {
    rest = applyAccountPositional(args, rest, false);
    return await cmdDraftImages(args);
  }
  if (sub === "list") {
    rest = applyAccountPositional(args, rest, false);
    if (rest[0]) throw new Error("account '" + rest[0] + "' not found");
    return await cmdDrafts(args);
  }
  if (sub === "get" || sub === "remove") {
    rest = applyAccountPositional(args, rest, false);
    if (rest[0] && !args["media-id"]) args["media-id"] = rest[0];
    return sub === "get" ? await cmdGetDraft(args) : await cmdDeleteDraft(args);
  }
  rest = applyAccountPositional(args, rest, false);
  if (rest[0] && !args["media-id"]) {
    args["media-id"] = rest[0];
    rest = rest.slice(1);
  }
  if (rest[0] && !args.markdown && !args.html) args.markdown = rest.join("\n");
  return await cmdUpdateDraft(args);
}

async function dispatchPublish(args: Args) {
  let rest = args._pos.slice(0);
  const draftId = str(args.draft) || str(args["media-id"]);
  if (draftId) {
    rest = applyAccountPositional(args, rest, false);
    args["media-id"] = draftId;
    return await cmdPublish(args);
  }
  if (!rest.length && (args.markdown || args.html)) return await cmdPublish(args);
  rest = applyAccountPositional(args, rest, true);
  if (!rest[0]) {
    if (str(args["media-id"])) return await cmdPublish(args);
    throw new Error("usage: weixin-mp publish [账号] <文章文件或文章内容> --cover <封面图>");
  }
  const method = str(args.method) || "free";
  if (!["free", "mass"].includes(method)) throw new Error("--method must be free|mass");
  return await createDraftFromArticle(args, rest.join("\n"), method);
}

async function dispatchMaterial(args: Args) {
  const sub = str(args._pos[0]);
  if (sub !== "add") throw new Error("usage: weixin-mp material add [账号] <图片>");
  let rest = applyAccountPositional(args, args._pos.slice(1), true);
  if (rest[0] && !args.file) args.file = rest[0];
  return await cmdAddMaterial(args);
}

async function dispatchImage(args: Args) {
  const sub = str(args._pos[0]);
  if (sub !== "upload") throw new Error("usage: weixin-mp image upload [账号] <图片>");
  let rest = applyAccountPositional(args, args._pos.slice(1), true);
  if (rest[0] && !args.file) args.file = rest[0];
  return await cmdUploadImage(args);
}

function cmdAccounts(args: Args) {
  const cfg = loadAccounts(args);
  out({
    config: accountsPath(args),
    default: cfg.default || null,
    accounts: Object.entries(cfg.accounts).map(([key, a]) => ({ key, name: a?.name || "", has_app_id: !!a?.app_id, has_app_secret: !!a?.app_secret })),
  });
}

// ---------------- curl compatibility (for old scripts that called the HTTP service) ----------------

interface CurlReq { method?: string; url?: string; forms: string[]; data: string[]; output?: string; writeOut?: string }

function parseCurl(argv: string[]): CurlReq {
  const r: CurlReq = { forms: [], data: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "-X" || a === "--request") r.method = next();
    else if (a.startsWith("-X") && a.length > 2) r.method = a.slice(2);
    else if (a === "-F" || a === "--form") r.forms.push(next());
    else if (["-d", "--data", "--data-binary", "--data-raw", "--data-ascii"].includes(a)) r.data.push(next());
    else if (a === "-o" || a === "--output") r.output = next();
    else if (a === "-w" || a === "--write-out") r.writeOut = next();
    else if (["-H", "--header", "--max-time", "-m", "--connect-timeout", "-A", "--user-agent", "--retry", "-x", "--proxy"].includes(a)) next();
    else if (a === "--url") r.url = next();
    else if (!a.startsWith("-")) r.url = a;
  }
  return r;
}

async function readDataValue(v: string): Promise<string> {
  if (v.startsWith("@")) {
    if (v === "@-") return readFileSync(0, "utf-8");
    return readFile(v.slice(1), "utf-8");
  }
  return v;
}

function parseBody(text: string): Record<string, any> {
  const t = text.trim();
  if (t.startsWith("{")) { try { return JSON.parse(t); } catch { /* fallthrough */ } }
  return Object.fromEntries(new URLSearchParams(text));
}

async function handleMpapi(req: CurlReq): Promise<{ status: number; body: string }> {
  const u = new URL(req.url!);
  const path = u.pathname.replace(/^.*?\/mpapi\/?/, "").replace(/\/$/, "");
  const q = u.searchParams;
  const form: Record<string, string> = {};
  const files: Record<string, string> = {};
  for (const f of req.forms) {
    const eq = f.indexOf("=");
    if (eq < 0) continue;
    const k = f.slice(0, eq), v = f.slice(eq + 1);
    if (v.startsWith("@")) files[k] = v.slice(1).split(";")[0];
    else form[k] = v;
  }
  let bodyText = "";
  for (const d of req.data) { const v = await readDataValue(d); bodyText += (bodyText ? "&" : "") + v; }
  const body = bodyText ? parseBody(bodyText) : {};
  const src: any = { ...body, ...form };
  const appName = q.get("app_name") || src.app_name || undefined;
  const token = async () => {
    if (q.get("access_token")) return q.get("access_token")!;
    const acc = resolveAccount({ app: appName ? String(appName) : undefined });
    return getAccessToken(acc.app_id, acc.app_secret);
  };
  const J = (o: any, status = 200) => ({ status, body: JSON.stringify(o) });

  if (path === "getaccesstoken") {
    const acc = resolveAccount({ app: appName ? String(appName) : undefined });
    return J({ access_token: await getAccessToken(acc.app_id, acc.app_secret) });
  }
  if (path === "addmaterial") {
    if (!files.media) return J({ error: "media file is required" }, 400);
    const type = (form.type || q.get("type") || "thumb") as "thumb" | "image";
    return J(await addMaterial(await token(), resolve(files.media), type));
  }
  if (path === "uploadimage") {
    if (!files.media) return J({ error: "media file is required" }, 400);
    return J({ url: await uploadImageBuffer(await token(), await readFile(resolve(files.media)), "image.jpg") });
  }
  if (path === "draftadd") {
    if (files.html) src.html = await readFile(files.html, "utf-8");
    if (!src.html || !src.thumb_media_id) return J({ error: "html and thumb_media_id are required" }, 400);
    const media_id = await addDraft(await token(), {
      title: src.title || "Untitled", content: src.html, thumb_media_id: src.thumb_media_id,
      content_source_url: src.content_source_url || "", author: src.author || "",
      ...(src.digest ? { digest: src.digest } : {}),
    });
    return J({ media_id });
  }
  if (path === "draftadd-images") {
    let ids = src.image_media_ids;
    if (typeof ids === "string") { try { ids = JSON.parse(ids); } catch { ids = ids.split(","); } }
    if (!src.title || !src.content || !Array.isArray(ids) || !ids.length) return J({ error: "title, content, image_media_ids[] are required" }, 400);
    const media_id = await addImageDraft(await token(), { title: src.title, content: src.content, image_media_ids: ids, need_open_comment: src.need_open_comment ?? 0, only_fans_can_comment: src.only_fans_can_comment ?? 0 });
    return J({ media_id });
  }
  if (path === "draftupdate") {
    if (!src.media_id) return J({ error: "media_id is required" }, 400);
    await updateDraft(await token(), {
      media_id: src.media_id, title: src.title || undefined, content: src.content || src.html || undefined,
      thumb_media_id: src.thumb_media_id || undefined, author: src.author || undefined, digest: src.digest || undefined,
      content_source_url: src.content_source_url || undefined,
    });
    return J({ success: true });
  }
  if (path === "draftdelete") {
    if (!src.media_id) return J({ error: "media_id is required" }, 400);
    await deleteDraft(await token(), src.media_id);
    return J({ success: true });
  }
  if (path === "drafts") {
    return J(await getDraftsList(await token(), parseInt(q.get("offset") || "0"), parseInt(q.get("count") || "20")));
  }
  if (path.startsWith("draft/")) {
    const mediaId = decodeURIComponent(path.slice("draft/".length));
    if (!mediaId) return J({ error: "media_id is required" }, 400);
    return J(await getDraftById(await token(), mediaId));
  }
  if (path === "articles") {
    return J(await getPublishedArticles(await token(), parseInt(q.get("offset") || "0"), parseInt(q.get("count") || "20")));
  }
  if (path === "publish") {
    if (!src.media_id) return J({ error: "media_id is required" }, 400);
    if (src.method === "mass") return J({ msg_id: await massSend(await token(), src.media_id), method: "mass" });
    return J({ publish_id: await freePublish(await token(), src.media_id), method: "free" });
  }
  if (path === "convert") {
    const md = body.markdown || bodyText;
    if (!md) return J({ error: "markdown content is required" }, 400);
    return J({ html: markdownToWechatHtml(md) });
  }
  if (path === "generate-cover") {
    return J({ error: "image generation is not part of weixin-mp; generate the image with another tool, then pass the image file" }, 400);
  }
  if (path === "full-publish") {
    const md = files.markdown ? await readFile(files.markdown, "utf-8") : src.markdown;
    if (!md) return J({ error: "markdown is required" }, 400);
    const t = await token();
    let thumb = src.thumb_media_id;
    if (!thumb) {
      if (!files.cover) return J({ error: "cover file is required" }, 400);
      thumb = (await addMaterial(t, resolve(files.cover), "thumb")).media_id;
    }
    const html = await replaceInlineImages(t, markdownToWechatHtml(md));
    const media_id = await addDraft(t, { title: src.title || "Untitled", content: html, thumb_media_id: thumb, author: src.author || "", content_source_url: src.content_source_url || "" });
    const pm = src.publish_method || "draft";
    if (pm === "mass") return J({ draft_media_id: media_id, msg_id: await massSend(t, media_id), method: "mass" });
    if (pm === "free") return J({ draft_media_id: media_id, publish_id: await freePublish(t, media_id), method: "free" });
    return J({ draft_media_id: media_id, media_id, method: "draft" });
  }
  return J({ error: "unknown /mpapi/ endpoint: " + path }, 404);
}

function isMpapiUrl(url?: string): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    if (!/\/mpapi(\/|$)/.test(u.pathname)) return false;
    const h = u.hostname;
    // Optional extra hostnames (comma separated) that should be treated as old /mpapi/ requests,
    // e.g. WEIXIN_MPAPI_HOSTS=mp.example.com,api.example.com
    const extraHosts = (process.env.WEIXIN_MPAPI_HOSTS || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
    const hl = h.toLowerCase();
    if (extraHosts.some((x) => hl === x || hl.endsWith("." + x))) return true;
    if (hl === "localhost" || hl === "127.0.0.1") return true;
    return u.port === "3009";
  } catch { return false; }
}

async function cmdCurl(argv: string[]) {
  const req = parseCurl(argv);
  if (!isMpapiUrl(req.url)) {
    const p = spawnSync("curl", argv, { stdio: "inherit" });
    process.exit(p.status ?? 1);
  }
  let status = 200, body = "";
  try {
    const r = await handleMpapi(req);
    status = r.status; body = r.body;
  } catch (err: any) {
    status = 500;
    body = JSON.stringify({ error: err?.message || String(err) });
  }
  if (req.output) await writeFile(req.output, body);
  else process.stdout.write(body);
  if (req.writeOut) {
    process.stdout.write(req.writeOut.split("\\n").join("\n").split("%{http_code}").join(String(status)).split("%{size_download}").join(String(Buffer.byteLength(body))).split("%{time_total}").join("0"));
  }
}

async function main() {
  const rawArgv = process.argv.slice(2);
  if (rawArgv[0] === "curl") return cmdCurl(rawArgv.slice(1));
  const args = parseArgs(rawArgv);
  const cmd = args._cmd;
  if (!cmd || cmd === "help" || args.help || cmd === "-h") usage(cmd ? 0 : 1);
  try {
    switch (cmd) {
      case "draft": return await dispatchDraft(args);
      case "draft-add": return await cmdDraftAdd(args);
      case "draft-images": return await cmdDraftImages(args);
      case "update-draft": case "draft-update": return await cmdUpdateDraft(args);
      case "drafts": return await cmdDrafts(args);
      case "get-draft": case "draft-get": return await cmdGetDraft(args);
      case "delete-draft": return await cmdDeleteDraft(args);
      case "publish": return await dispatchPublish(args);
      case "articles": return await cmdArticles(args);
      case "add-material": return await cmdAddMaterial(args);
      case "upload-image": return await cmdUploadImage(args);
      case "material": return await dispatchMaterial(args);
      case "image": return await dispatchImage(args);
      case "generate-cover": throw new Error("image generation is not part of weixin-mp; generate the image with another tool");
      case "convert": return await cmdConvert(args);
      case "token": return await cmdToken(args);
      case "accounts": {
        const sub = str(args._pos[0]);
        if (!sub || sub === "list") return cmdAccounts(args);
        if (sub === "add") return await cmdAccountsAdd(args);
        if (sub === "remove") return await cmdAccountsRemove(args);
        if (sub === "default") return await cmdAccountsDefault(args);
        throw new Error("unknown accounts command '" + sub + "'");
      }
      default: usage();
    }
  } catch (err: any) {
    console.error(JSON.stringify({ error: err?.message || String(err) }));
    process.exit(1);
  }
}

main();
