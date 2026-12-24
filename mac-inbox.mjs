import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { api, open, printable, seal, validId, validTopic, waitResult } from "./protocol.mjs";
import { publicId, senderKey, signed } from "./sessions.mjs";
import { runCli } from "./cli.mjs";
import { agents } from "./agents.mjs";

export async function request(c, key, op, fields = {}) {
	const id = randomUUID();
	const task = { ...fields, action: "mac-inbox-v1", created: Date.now(), op };
	await api(c, "/jobs/" + id, { request: seal(c, "request/" + id, signed(key, id, task)) });
	const { result } = await waitResult(c, id, AbortSignal.timeout(op === "pull" ? 85000 : 30000));
	const response = open(c, "result/" + id, result);
	if (!response.ok) throw Error(printable(response.text));
	const data = JSON.parse(response.text);
	if (op === "check" && data?.version !== 1) throw Error("Windows 未启用反向收件");
	if (op === "reply" && data?.ack !== fields.id) throw Error("回执不匹配");
	if (op === "pull" && data?.message !== null) {
		const m = data?.message;
		if (!validId(m?.id) || !validTopic(m.topic) || typeof m.body !== "string" ||
			!m.body.trim() || Buffer.byteLength(m.body) > 16384) throw Error("消息格式错误");
	}
	return data;
}

export async function draft(db, cwd, msg, run = runCli) {
	const previous = db.prepare("SELECT thread FROM threads WHERE topic=?").get(msg.topic);
	return run({
		cwd, message: msg.body, thread: previous?.thread,
		sandbox: "read-only", profile: { agent: "codex", model: agents.get("codex").defaultModel },
		show: () => "off",
		remember: id => db.prepare("INSERT OR REPLACE INTO threads VALUES(?,?)").run(msg.topic, id),
	});
}

async function prompt(db, cwd, msg) {
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	rl.on("SIGINT", () => process.exit(130));
	rl.once("close", () => { if (!closing) process.exit(0); });
	let closing = false;
	try {
		console.log("\nWindows", msg.topic, msg.id, new Date(msg.created).toLocaleString());
		console.log(JSON.stringify(printable(msg.body)));
		for (;;) {
			let text = (await rl.question("输入回复，/codex 只读拟稿，/skip 拒绝，/quit 保留并退出 > ")).trim();
			if (text === "/quit") return null;
			if (text === "/skip") return "Mac 端已拒绝本条请求。";
			if (text === "/codex") {
				console.log("Codex 将读取本机可访问的内容并使用本机账号。工作目录", cwd);
				if (await rl.question("仅本轮授权，输入 yes 继续 > ") !== "yes") continue;
				try {
					text = await draft(db, cwd, msg);
					console.log("草稿", JSON.stringify(printable(text)));
					if (await rl.question("将以上草稿回传 Windows？输入 yes 发送 > ") !== "yes") continue;
				} catch (e) { console.error(printable(e.message)); continue; }
			}
			if (text.trim() && Buffer.byteLength(text) <= 16384) return text;
			console.log("请输入非空回复，最多 16 KiB。");
		}
	} finally { closing = true; rl.close(); }
}

export function setup(db) {
	db.exec(`CREATE TABLE IF NOT EXISTS threads(topic TEXT PRIMARY KEY,thread TEXT);
		CREATE TABLE IF NOT EXISTS replies(id TEXT PRIMARY KEY, text TEXT, sent INTEGER DEFAULT 0);`);
}

export async function cycle(db, rpc, answer) {
	let row = db.prepare("SELECT id,text FROM replies WHERE sent=0 ORDER BY rowid LIMIT 1").get();
	if (!row) {
		const { message } = await rpc("pull");
		if (!message) return true;
		const prior = db.prepare("SELECT text FROM replies WHERE id=?").get(message.id);
		const text = prior?.text ?? await answer(message);
		if (!text) return false;
		db.prepare("INSERT OR IGNORE INTO replies(id,text) VALUES(?,?)").run(message.id, text);
		row = { id: message.id, text };
	}
	await rpc("reply", row);
	db.prepare("UPDATE replies SET sent=1 WHERE id=?").run(row.id);
	console.log("Windows 已确认回复", row.id);
	return true;
}

async function main() {
	const cmd = process.argv[2];
	if (!["check", "listen"].includes(cmd)) throw Error("node mac-inbox.mjs check | listen");
	const dir = resolve(process.env.RELAY_DIR || join(homedir(), ".home-relay"));
	const c = JSON.parse(readFileSync(join(dir, "sender.json"), "utf8"));
	const key = senderKey(dir);
	const pinned = readFileSync(join(import.meta.dirname, "mac-public.txt"), "utf8").trim();
	if (publicId(key) !== pinned) throw Error("与已配对的 Mac 公钥不一致，请核对 RELAY_DIR");
	const rpc = (op, fields) => request(c, key, op, fields);
	await rpc("check");
	console.log("Windows 已确认加密连接。");
	if (cmd === "check") return;
	if (!process.stdin.isTTY || !process.stdout.isTTY) throw Error("收件需要交互终端");
	const cwd = join(homedir(), "HomeRelayInbox");
	mkdirSync(cwd, { recursive: true, mode: 0o700 });
	const lock = new DatabaseSync(join(dir, "mac-inbox-lock.sqlite"));
	const db = new DatabaseSync(join(dir, "mac-inbox.sqlite"));
	try {
		lock.exec("BEGIN IMMEDIATE");
		setup(db);
		console.log("等待 Windows 消息。Ctrl+C 退出。");
		let delay = 2000;
		for (;;) {
			try {
				if (!await cycle(db, rpc, msg => prompt(db, cwd, msg))) break;
				delay = 2000;
			} catch (e) {
				if (e.status === 401 || e.status === 403 || e.code === "ERR_SQLITE_ERROR") throw e;
				console.error(printable(e.message), "稍后重试");
				await sleep(delay);
				delay = Math.min(60000, delay * 2);
			}
		}
	} finally { db.close(); lock.close(); }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
	main().catch(e => { console.error(printable(e.message)); process.exitCode = 1; });
