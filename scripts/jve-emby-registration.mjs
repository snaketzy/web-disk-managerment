import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

process.umask(0o077);
const store = new DatabaseSync(join(process.env.STATE_DIRECTORY || "/var/lib/jve-emby-registration", "invites.db"));
store.exec(`
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS invites (
    id TEXT NOT NULL UNIQUE,
    hash TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'ready' CHECK (state IN ('ready', 'pending', 'used', 'revoked'))
  );
`);
const digest = (value) => createHash("sha256").update(value).digest("hex");
const now = () => Math.floor(Date.now() / 1000);
const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function normalizeCode(value) {
  if (typeof value !== "string") return "";
  const raw = value.replace(/[\s-]/g, "");
  if (!/^[A-Za-z0-9]{16}$/.test(raw)) return "";
  const code = raw.toUpperCase();
  return [...code].every((char) => alphabet.includes(char)) ? code : "";
}

const [command, arg] = process.argv.slice(2);
if (command === "issue") {
  const hours = Number(arg ?? 24);
  if (!Number.isInteger(hours) || hours < 1 || hours > 168) throw new Error("有效期必须为 1–168 小时");
  const id = randomBytes(8).toString("hex");
  const code = Array.from(randomBytes(16), (byte) => alphabet[byte & 31]).join("");
  store.prepare("INSERT INTO invites (id, hash, expires_at) VALUES (?, ?, ?)").run(id, digest(code), now() + hours * 3600);
  console.log(`编号: ${id}\n邀请码: ${code.match(/.{4}/g).join("-")}\n有效期: ${hours} 小时`);
  store.close();
} else if (command === "revoke") {
  const result = store.prepare("UPDATE invites SET state = 'revoked' WHERE id = ? AND state = 'ready'").run(arg ?? "");
  console.log(result.changes ? "邀请码已撤销" : "没有可撤销的邀请码");
  process.exitCode = result.changes ? 0 : 1;
  store.close();
} else if (command === "serve") {
  const key = readFileSync(join(process.env.CREDENTIALS_DIRECTORY, "emby-api-key"), "utf8").trim();
  if (!key) throw new Error("缺少 Emby API key");
  const hold = store.prepare("UPDATE invites SET state = 'pending' WHERE hash = ? AND state = 'ready' AND expires_at > ?");
  const finish = store.prepare("UPDATE invites SET state = ? WHERE hash = ? AND state = 'pending'");
  let active = 0;

  function reply(res, status, body) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  }

  createServer({ requestTimeout: 10000, headersTimeout: 5000 }, async (req, res) => {
    if (req.url !== "/_jve/emby/register") return reply(res, 404, { error: "接口不存在" });
    if (req.method !== "POST") return reply(res, 405, { error: "只接受 POST 请求" });
    if (req.headers.origin !== "https://emby.jve.asia") return reply(res, 403, { error: "请求来源无效" });
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] || "")) {
      return reply(res, 415, { error: "请求格式无效" });
    }

    let input;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 2048) return reply(res, 413, { error: "请求内容过长" });
        chunks.push(chunk);
      }
      input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return reply(res, 400, { error: "请求内容无效" });
    }
    const username = typeof input?.username === "string" ? input.username.trim() : "";
    const password = typeof input?.password === "string" ? input.password : "";
    const code = normalizeCode(input?.invite);
    if (!/^[\p{L}\p{N}_.-]{2,32}$/u.test(username)) {
      return reply(res, 400, { error: "用户名须为 2–32 位字母、数字、汉字或 _ . -" });
    }
    if (password.length < 8 || Buffer.byteLength(password) > 72 || !password.trim() || /[\u0000-\u001f\u007f]/.test(password)) {
      return reply(res, 400, { error: "密码至少 8 个字符、最多 72 字节，不得含控制字符" });
    }
    if (!code) {
      return reply(res, 400, { error: "邀请码无效、已过期或已使用" });
    }
    if (active >= 4) return reply(res, 429, { error: "注册请求较多，请稍后再试" });
    const hash = digest(code);
    try {
      if (!hold.run(hash, now()).changes) {
        return reply(res, 400, { error: "邀请码无效、已过期或已使用" });
      }
    } catch {
      console.error("Could not reserve invite");
      return reply(res, 503, { error: "注册服务暂不可用" });
    }
    active++;
    try {
      const result = await fetch("http://127.0.0.1:5177/Users/New", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Emby-Token": key },
        body: JSON.stringify({ Name: username, Password: password }),
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      if ([400, 401, 403, 404, 405, 409, 429].includes(result.status)) {
        await result.body?.cancel();
        finish.run("ready", hash);
        if (result.status === 409) return reply(res, 409, { error: "用户名可能已被使用，请换一个再试" });
        if (result.status === 400) return reply(res, 400, { error: "Emby 拒绝了用户名或密码，请修改后再试" });
        console.error(`Emby rejected registration: ${result.status}`);
        return reply(res, 503, { error: "注册服务暂不可用" });
      }
      if (!result.ok) {
        await result.body?.cancel();
        throw new Error("Unexpected upstream status");
      }
      const user = await result.json();
      if (!user.Id || user.Policy?.IsAdministrator !== false) throw new Error("Unexpected user response");
      finish.run("used", hash);
      return reply(res, 201, { ok: true });
    } catch {
      // Leave the code reserved when Emby may have created the account.
      console.error("Emby registration outcome could not be confirmed");
      return reply(res, 502, { error: "注册结果待确认，请尝试登录；如无法登录，请联系管理员" });
    } finally {
      active--;
    }
  }).listen(Number(process.env.JVE_REGISTRATION_PORT || 5182), "127.0.0.1");
} else {
  throw new Error("用法：issue [有效小时] | revoke <编号> | serve");
}
