// Local outbound messages. Only the original, verified Mac can pull and reply.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { printable, validId, validTopic } from "./protocol.mjs";

export function mailbox(store) {
	const db = new DatabaseSync(join(store, "mac-mail.sqlite"));
	db.exec(`PRAGMA busy_timeout=3000;
		CREATE TABLE IF NOT EXISTS mail (
			id TEXT PRIMARY KEY, topic TEXT, body TEXT, created INTEGER,
			delivered INTEGER, reply TEXT, answered INTEGER);
		CREATE TABLE IF NOT EXISTS contact (op TEXT PRIMARY KEY, seen INTEGER);`);
	return db;
}

export function enqueue(db, topic, body) {
	if (!validTopic(topic) || typeof body !== "string" || !body.trim() ||
		Buffer.byteLength(body) > 16384) throw Error("需要话题和消息，消息上限 16 KiB");
	const id = randomUUID();
	db.prepare("INSERT INTO mail(id,topic,body,created) VALUES(?,?,?,?)")
		.run(id, topic, body, Date.now());
	return id;
}

export async function exchange(store, task, signal) {
	const db = mailbox(store);
	try {
		db.prepare("INSERT OR REPLACE INTO contact VALUES(?,?)").run(task.op, Date.now());
		if (task.op === "check") return { version: 1 };
		if (task.op === "reply") {
			const saved = db.prepare(`UPDATE mail SET reply=?,answered=coalesce(answered,?)
				WHERE id=? AND delivered IS NOT NULL AND (reply IS NULL OR reply=?)`)
				.run(task.text, Date.now(), task.id, task.text);
			if (!saved.changes) throw Error("消息不存在或已有不同的回复");
			return { ack: task.id };
		}
		if (task.op !== "pull") throw Error("未知收件操作");
		// Re-offer the oldest message until the Mac's durable reply is acknowledged.
		const next = db.prepare(`UPDATE mail SET delivered=coalesce(delivered,?)
			WHERE rowid=(SELECT rowid FROM mail WHERE reply IS NULL ORDER BY rowid LIMIT 1)
			RETURNING id,topic,body,created`);
		const end = Date.now() + 45000;
		while (!signal.aborted && Date.now() < end) {
			const row = next.get(Date.now());
			if (row) return { message: row };
			await sleep(750, undefined, { signal }).catch(() => {});
		}
		return { message: null };
	} finally { db.close(); }
}

async function main() {
	const [cmd, arg, ...rest] = process.argv.slice(2);
	const key = readFileSync(join(import.meta.dirname, "Start-Full.cmd"), "utf8")
		.match(/set "SENDER=([\w-]{43})"/i)?.[1];
	if (!key) throw Error("没有找到已配对的 Mac");
	const store = join(process.env.LOCALAPPDATA, "HomeCodexRelay", "supervisor-" + key);
	const db = mailbox(store);
	try {
		if (cmd === "chat") {
			console.log(enqueue(db, arg, rest.length ? rest.join(" ") : readFileSync(0, "utf8")));
		} else if (cmd === "status") {
			const file = join(store, "last-sse-ready.json");
			if (existsSync(file)) {
				const { pid, readyAt } = JSON.parse(readFileSync(file, "utf8"));
				console.log("上次 SSE 就绪", new Date(readyAt).toLocaleString(), "Supervisor PID", pid);
			}
			const contacts = db.prepare("SELECT * FROM contact ORDER BY seen DESC").all();
			if (!contacts.length) console.log("尚未收到 Mac 反向连接");
			for (const r of contacts) console.log(r.op, new Date(r.seen).toLocaleString());
			console.log("未回复", db.prepare("SELECT count(*) n FROM mail WHERE reply IS NULL").get().n);
		} else if (cmd === "history" && validTopic(arg)) {
			for (const m of db.prepare("SELECT * FROM mail WHERE topic=? ORDER BY rowid").all(arg))
				console.log(m.id, printable(m.body), "→", printable(m.reply ?? "等待回复"));
		} else if (cmd === "cancel" && validId(arg)) {
			if (!db.prepare("DELETE FROM mail WHERE id=? AND delivered IS NULL").run(arg).changes)
				throw Error("消息不存在或已交付，无法撤回");
			console.log("已撤回");
		} else if (["get","wait"].includes(cmd) && validId(arg)) {
			const end = Date.now() + (cmd === "wait" ? 300000 : 0);
			for (;;) {
				const m = db.prepare("SELECT * FROM mail WHERE id=?").get(arg);
				if (!m) throw Error("未找到消息");
				if (m.reply || Date.now() >= end) {
					console.log(printable(m.reply ?? (m.delivered ? "已交给中转，等待 Mac 回复" : "本机排队中")));
					break;
				}
				await sleep(1000);
			}
		} else throw Error("node mac-mail.mjs status | chat 话题 消息 | get/wait/cancel ID | history 话题");
	} finally { db.close(); }
}
if (import.meta.main) main().catch(e => { console.error(printable(e.message)); process.exitCode = 1; });
