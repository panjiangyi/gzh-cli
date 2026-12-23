import { Hono, type Context } from "hono";
import { readFileSync } from "fs";
import { join } from "path";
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
  getArticleStats,
  freePublish,
  massSend,
} from "./wechat-client.js";
import { markdownToWechatHtml } from "./markdown-converter.js";
import { generateImage, generateImageBuffer } from "./image-client.js";
import { writeFile, mkdir, unlink } from "fs/promises";
import { existsSync } from "fs";

interface WechatAccount {
  name: string;
  app_id: string;
  app_secret: string;
}

interface WechatAccounts {
  default: string;
  accounts: Record<string, WechatAccount>;
}

// Load accounts config
const accountsConfigPath = join(process.cwd(), "wechat-accounts.json");
let accountsConfig: WechatAccounts;
try {
  accountsConfig = JSON.parse(readFileSync(accountsConfigPath, "utf-8"));
} catch {
  accountsConfig = {
    default: "default",
    accounts: {
      default: {
        name: "Default",
        app_id: process.env.WEIXIN_APP_ID || "",
        app_secret: process.env.WEIXIN_APP_SECRET || "",
      },
    },
  };
}

const app = new Hono<{
  Variables: { bodyAppName: string };
}>();

// ---------- Rate Limiter for Image Generation ----------
const rateLimitMap = new Map<string, { count: number; resetTime: number }>();
const RATE_LIMIT_WINDOW = 60 * 1000; // 1 minute
const RATE_LIMIT_MAX = 1; // 1 request per window

function checkRateLimit(key: string): { allowed: boolean; remainingTime: number } {
  const now = Date.now();
  const record = rateLimitMap.get(key);

  if (!record || now > record.resetTime) {
    // Reset or new
    rateLimitMap.set(key, { count: 1, resetTime: now + RATE_LIMIT_WINDOW });
    return { allowed: true, remainingTime: 0 };
  }

  if (record.count >= RATE_LIMIT_MAX) {
    // Rate limited
    return { allowed: false, remainingTime: record.resetTime - now };
  }

  // Increment count
  record.count++;
  return { allowed: true, remainingTime: 0 };
}

// ---------- API Key Auth ----------

app.use("/mpapi/*", async (c, next) => {
  const key = c.req.header("X-API-Key") || c.req.query("api_key");
  const expectedKey = process.env.API_KEY;
  if (!expectedKey) {
    return c.json({ error: "API_KEY not configured" }, 500);
  }
  if (key !== expectedKey) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  await next();
});

// ---------- Extract app_name from body (Hono caches body, so handlers can re-read) ----------

app.use("/mpapi/*", async (c, next) => {
  if (c.req.method === "POST" || c.req.method === "PUT") {
    const ct = c.req.header("content-type") || "";
    try {
      if (ct.includes("application/json")) {
        const body = await c.req.json();
        if (body?.app_name) c.set("bodyAppName", body.app_name);
      } else if (ct.includes("multipart/form-data") || ct.includes("application/x-www-form-urlencoded")) {
        const body = await c.req.parseBody();
        if (body["app_name"]) c.set("bodyAppName", body["app_name"] as string);
      }
    } catch {
      // Body not readable or wrong format — ignore, fall back to query/default
    }
  }
  await next();
});

app.onError((err, c) => {
  console.error(err);
  return c.json({ error: err.message }, 500);
});

// ---------- Config from accounts ----------

function getConfig(c: Context) {
  const appName = c.req.query("app_name") || (c.get("bodyAppName") as string) || accountsConfig.default;
  const account = accountsConfig.accounts[appName];
  if (!account) {
    throw new Error(`app_name '${appName}' not found in wechat-accounts.json`);
  }
  if (!account.app_id || !account.app_secret) {
    throw new Error(`app_id and app_secret are required for '${appName}'`);
  }
  return { appId: account.app_id, appSecret: account.app_secret, appName };
}

async function resolveToken(c: Context) {
  const token = c.req.query("access_token");
  if (token) return token;
  const { appId, appSecret } = getConfig(c);
  return getAccessToken(appId, appSecret);
}

// ---------- GET/POST /mpapi/getaccesstoken ----------

app.on(["GET", "POST"], "/mpapi/getaccesstoken", async (c) => {
  const { appId, appSecret } = getConfig(c);
  const token = await getAccessToken(appId, appSecret);
  return c.json({ access_token: token });
});

// ---------- POST /mpapi/addmaterial ----------

app.post("/mpapi/addmaterial", async (c) => {
  const accessToken = await resolveToken(c);
  const body = await c.req.parseBody();
  const file = body["media"];

  if (!file || !(file instanceof File)) {
    return c.json({ error: "media file is required" }, 400);
  }

  const type = (body["type"] as string) || "thumb";
  const tmpDir = join(process.cwd(), ".tmp");
  if (!existsSync(tmpDir)) await mkdir(tmpDir, { recursive: true });
  const tmpPath = join(tmpDir, `upload_${Date.now()}_${file.name}`);
  const buffer = Buffer.from(await file.arrayBuffer());
  await writeFile(tmpPath, buffer);

  try {
    const result = await addMaterial(accessToken, tmpPath, type as "thumb");
    return c.json(result);
  } finally {
    if (existsSync(tmpPath)) await unlink(tmpPath);
  }
});

// ---------- POST /mpapi/uploadimage ----------

app.post("/mpapi/uploadimage", async (c) => {
  const accessToken = await resolveToken(c);
  const body = await c.req.parseBody();
  const file = body["media"];

  if (!file || !(file instanceof File)) {
    return c.json({ error: "media file is required" }, 400);
  }

  const buffer = Buffer.from(await file.arrayBuffer());
  const url = await uploadImageBuffer(accessToken, buffer, file.name);
  return c.json({ url });
});

// ---------- POST /mpapi/draftadd ----------

app.post("/mpapi/draftadd", async (c) => {
  const accessToken = await resolveToken(c);
  const contentType = c.req.header("content-type") || "";

  let title: string;
  let html: string;
  let thumbMediaId: string;
  let contentSourceUrl = "";
  let author = "";
  let digest = "";

  if (contentType.includes("multipart/form-data")) {
    const body = await c.req.parseBody();
    title = body["title"] as string;
    html = body["html"] as string;
    thumbMediaId = body["thumb_media_id"] as string;
    contentSourceUrl = (body["content_source_url"] as string) || "";
    author = (body["author"] as string) || "";
    digest = (body["digest"] as string) || "";
  } else {
    // application/x-www-form-urlencoded or JSON
    const body = contentType.includes("application/json")
      ? await c.req.json()
      : Object.fromEntries(new URLSearchParams(await c.req.text()));
    title = body.title;
    html = body.html;
    thumbMediaId = body.thumb_media_id;
    contentSourceUrl = body.content_source_url || "";
    author = body.author || "";
    digest = body.digest || "";
  }

  if (!html || !thumbMediaId) {
    return c.json({ error: "html and thumb_media_id are required" }, 400);
  }

  const mediaId = await addDraft(accessToken, {
    title: title || "Untitled",
    content: html,
    thumb_media_id: thumbMediaId,
    content_source_url: contentSourceUrl,
    author,
    ...(digest ? { digest } : {}),
  });

  return c.json({ media_id: mediaId });
});

// ---------- POST /mpapi/draftadd-images (图片消息/newspic) ----------

app.post("/mpapi/draftadd-images", async (c) => {
  const accessToken = await resolveToken(c);
  const contentType = c.req.header("content-type") || "";
  let title: string;
  let content: string;
  let image_media_ids: string[];
  let need_open_comment = 0;
  let only_fans_can_comment = 0;

  if (contentType.includes("application/json")) {
    const body = await c.req.json();
    title = body.title;
    content = body.content;
    image_media_ids = body.image_media_ids;
    need_open_comment = body.need_open_comment ?? 0;
    only_fans_can_comment = body.only_fans_can_comment ?? 0;
  } else {
    const body = await c.req.parseBody();
    title = body["title"] as string;
    content = body["content"] as string;
    const ids = body["image_media_ids"];
    image_media_ids = Array.isArray(ids)
      ? ids
      : typeof ids === "string"
      ? JSON.parse(ids)
      : [];
  }

  if (!title || !content || !Array.isArray(image_media_ids) || image_media_ids.length === 0) {
    return c.json({ error: "title, content, image_media_ids[] are required" }, 400);
  }

  const mediaId = await addImageDraft(accessToken, {
    title,
    content,
    image_media_ids,
    need_open_comment,
    only_fans_can_comment,
  });
  return c.json({ media_id: mediaId });
});

// ---------- POST /mpapi/draftupdate ----------

app.post("/mpapi/draftupdate", async (c) => {
  const accessToken = await resolveToken(c);
  const contentType = c.req.header("content-type") || "";

  let mediaId: string;
  let title: string;
  let html: string;
  let thumbMediaId: string;
  let author = "";
  let digest = "";

  if (contentType.includes("application/json")) {
    const body = await c.req.json();
    mediaId = body.media_id;
    title = body.title;
    html = body.content;
    thumbMediaId = body.thumb_media_id;
    author = body.author || "";
    digest = body.digest || "";
  } else {
    const body = Object.fromEntries(new URLSearchParams(await c.req.text()));
    mediaId = body.media_id;
    title = body.title;
    html = body.content;
    thumbMediaId = body.thumb_media_id;
    author = body.author || "";
    digest = body.digest || "";
  }

  if (!mediaId) {
    return c.json({ error: "media_id is required" }, 400);
  }

  await updateDraft(accessToken, {
    media_id: mediaId,
    title: title || undefined,
    content: html || undefined,
    thumb_media_id: thumbMediaId || undefined,
    author: author || undefined,
    digest: digest || undefined,
  });

  return c.json({ success: true });
});

// ---------- POST /mpapi/draftdelete ----------

app.post("/mpapi/draftdelete", async (c) => {
  const accessToken = await resolveToken(c);
  const contentType = c.req.header("content-type") || "";

  const body = contentType.includes("application/json")
    ? await c.req.json()
    : Object.fromEntries(new URLSearchParams(await c.req.text()));
  const mediaId = body.media_id;

  if (!mediaId) {
    return c.json({ error: "media_id is required" }, 400);
  }

  await deleteDraft(accessToken, mediaId);
  return c.json({ success: true });
});

// ---------- GET /mpapi/drafts ----------

app.get("/mpapi/drafts", async (c) => {
  const accessToken = await resolveToken(c);
  const offset = parseInt(c.req.query("offset") || "0");
  const count = parseInt(c.req.query("count") || "20");

  const result = await getDraftsList(accessToken, offset, count);
  return c.json(result);
});

// ---------- GET /mpapi/draft/:media_id ----------

app.get("/mpapi/draft/:media_id", async (c) => {
  const accessToken = await resolveToken(c);
  const mediaId = c.req.param("media_id");

  if (!mediaId) {
    return c.json({ error: "media_id is required" }, 400);
  }

  const result = await getDraftById(accessToken, mediaId);
  return c.json(result);
});

// ---------- GET /mpapi/articles ----------

app.get("/mpapi/articles", async (c) => {
  const accessToken = await resolveToken(c);
  const offset = parseInt(c.req.query("offset") || "0");
  const count = parseInt(c.req.query("count") || "20");

  const result = await getPublishedArticles(accessToken, offset, count);
  return c.json(result);
});

// ---------- POST /mpapi/publish ----------

app.post("/mpapi/publish", async (c) => {
  const accessToken = await resolveToken(c);
  const body = await c.req.json();
  const { media_id, method = "free" } = body;

  if (!media_id) {
    return c.json({ error: "media_id is required" }, 400);
  }

  if (method === "mass") {
    const msgId = await massSend(accessToken, media_id);
    return c.json({ msg_id: msgId, method: "mass" });
  } else {
    const publishId = await freePublish(accessToken, media_id);
    return c.json({ publish_id: publishId, method: "free" });
  }
});

// ---------- POST /mpapi/convert ----------

app.post("/mpapi/convert", async (c) => {
  const contentType = c.req.header("content-type") || "";
  let markdown: string;

  if (contentType.includes("application/json")) {
    const body = await c.req.json();
    markdown = body.markdown;
  } else {
    markdown = await c.req.text();
  }

  if (!markdown) {
    return c.json({ error: "markdown content is required" }, 400);
  }

  const html = markdownToWechatHtml(markdown);
  return c.json({ html });
});

// ---------- POST /mpapi/generate-cover ----------

app.post("/mpapi/generate-cover", async (c) => {
  // Rate limit check - use API key as identifier
  const key = c.req.header("X-API-Key") || c.req.query("api_key") || "anonymous";
  const rateLimit = checkRateLimit(key);
  if (!rateLimit.allowed) {
    return c.json(
      { error: `Rate limit exceeded, try again in ${Math.ceil(rateLimit.remainingTime / 1000)} seconds` },
      429
    );
  }

  const body = await c.req.json();
  const { prompt, size, quality, model } = body;

  if (!prompt) {
    return c.json({ error: "prompt is required" }, 400);
  }

  const images = await generateImage(prompt, { size, quality, model });
  return c.json({ images });
});
export default app;
