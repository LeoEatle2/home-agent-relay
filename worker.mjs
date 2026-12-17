import { execFileSync, spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createInterface as prompt } from "node:readline/promises";
import { DatabaseSync } from "node:sqlite";
import {
	api,
	hash,
	open,
	printable,
	seal,
	secret,
	validId,
	validTopic,
} from "./protocol.mjs";

function codexCommand() {
	if (process.env.CODEX_BIN) {
		const path = resolve(process.env.CODEX_BIN);
		if (/\.m?js$/i.test(path)) return [process.execPath, path];
		if (/\.(cmd|bat|ps1)$/i.test(path))
			throw Error("请设置 CODEX_BIN 指向 codex.exe 或 codex.js");
		return [path];
	}
	if (process.platform !== "win32") return ["codex"];
	const files = execFileSync(
		join(process.env.SystemRoot, "System32", "where.exe"),
		["codex"],
		{ encoding: "utf8" },
	)
		.trim()
		.split(/\r?\n/);
	for (const file of files) {
		if (/\.exe$/i.test(file)) return [file];
		const js = join(
			dirname(file),
			"node_modules",
			"@openai",
			"codex",
			"bin",
			"codex.js",
		);
		if (existsSync(js)) return [process.execPath, js];
	}
	throw Error("未找到 codex.exe，请指定 CODEX_BIN");
}

export async function runCodex({ cwd, sandbox, message, thread, remember }) {
	const [bin, ...args] = codexCommand();
	args.push(
		"exec",
		"--ignore-user-config",
		"--skip-git-repo-check",
		"--sandbox",
		sandbox,
		"--json",
	);
	if (thread) args.push("resume", thread);
	args.push("-");
	const child = spawn(bin, args, {
		cwd,
		shell: false,
		windowsHide: true,
		stdio: ["pipe", "pipe", "pipe"],
		timeout: 3600000,
	});
	const done = new Promise((resolve) => {
		child.once("error", () => resolve(-1));
		child.once("close", (code) => resolve(code));
	});
	child.stdin.on("error", () => {});
	child.stdin.end(message);
	child.stderr.resume();
	let reply,
		complete = false,
		started = false;
	try {
		for await (const line of createInterface({ input: child.stdout })) {
			if (!line.trim()) continue;
			const event = JSON.parse(line);
			if (event.type === "thread.started") {
				if (!validId(event.thread_id) || (thread && thread !== event.thread_id))
					throw Error("会话 ID 异常");
				remember(event.thread_id);
				started = true;
			}
			if (
				event.type === "item.completed" &&
				event.item?.type === "agent_message"
			)
				reply = event.item.text;
			if (event.type === "turn.completed") complete = true;
		}
	} catch (err) {
		child.kill();
		throw err;
	}
	if ((await done) !== 0 || !started || !complete || !reply)
		throw Error("Codex 未完成，请检查版本、登录和本地会话");
	return reply;
}

async function approve(topic, message, sandbox) {
	if (!process.stdin.isTTY) return false;
	const rl = prompt({ input: process.stdin, output: process.stdout });
	try {
		console.log(JSON.stringify(printable(message)));
		return (
			(await rl.question(
				`允许 [${topic}] 使用 ${sandbox} 执行？输入 yes 确认 > `,
			)) === "yes"
		);
	} finally {
		rl.close();
	}
}

export function worker(config, file, directory, options = {}) {
	const cwd = realpathSync(directory);
	const sandbox = options.write ? "workspace-write" : "read-only";
	if (options.write && options.auto) throw Error("写入模式必须在本机逐条确认");
	const lock = new DatabaseSync(`${file}.lock.sqlite`);
	try {
		lock.exec("BEGIN IMMEDIATE");
	} catch {
		lock.close();
		throw Error("该工作端已运行");
	}
	const db = new DatabaseSync(file);
	db.exec(`PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS topics (topic TEXT PRIMARY KEY, thread TEXT, cwd TEXT, sandbox TEXT);
    CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, claim TEXT, started INTEGER DEFAULT 0, result TEXT)`);
	async function execute(job) {
		let task;
		try {
			task = open(config, `request/${job.id}`, job.request);
		} catch {
			return { ok: false, text: "消息验证失败，未执行" };
		}
		const { topic, message, created } = task;
		if (
			!validTopic(topic) ||
			typeof message !== "string" ||
			!message.trim() ||
			!Number.isSafeInteger(created) ||
			Math.abs(Date.now() - created) > 86400000
		) {
			return { ok: false, text: "请求无效或超过 24 小时，未执行" };
		}
		const old = db.prepare("SELECT * FROM topics WHERE topic=?").get(topic);
		if (old && (old.cwd !== cwd || old.sandbox !== sandbox)) {
			return { ok: false, text: "工作目录或权限变化，请使用新话题" };
		}
		if (
			!options.auto &&
			!(await (options.approve ?? approve)(topic, message, sandbox))
		) {
			return { ok: false, text: "Windows 端未批准" };
		}
		const remember = (id) =>
			db
				.prepare("INSERT OR IGNORE INTO topics VALUES(?,?,?,?)")
				.run(topic, id, cwd, sandbox);
		const text = await (options.run ?? runCodex)({
			cwd,
			sandbox,
			thread: old?.thread,
			message,
			remember,
		});
		return {
			ok: true,
			text:
				Buffer.byteLength(JSON.stringify(text)) > 160000
					? `${text.slice(0, 24000)}\n[回复过长，已截断]`
					: text,
		};
	}
	async function step() {
		const job = await api(config, "/next");
		if (!job) return false;
		if (!validId(job.id)) throw Error("消息 ID 无效");
		const path = `/jobs/${job.id}`;
		db.prepare("INSERT OR IGNORE INTO receipts(id,claim) VALUES(?,?)").run(
			job.id,
			secret(),
		);
		const { claim, result: cached } = db
			.prepare("SELECT * FROM receipts WHERE id=?")
			.get(job.id);
		if (job.claim && job.claim !== hash(claim))
			throw Error("另一个工作端已领取此消息，请恢复原设备的本地数据库");
		await api(config, path, { claim });
		let result = cached;
		if (!result) {
			// Persist before calling Codex. After a crash the user checks the session instead of replaying a write.
			const first = db
				.prepare("UPDATE receipts SET started=1 WHERE id=? AND started=0")
				.run(job.id).changes;
			let answer = {
				ok: false,
				text: "上次执行中断，状态不明。请先检查本地会话，没有自动重跑。",
			};
			if (first) {
				try {
					answer = await execute(job);
				} catch (err) {
					console.error("本地执行失败", printable(err.message));
					answer = {
						ok: false,
						text: "Codex 执行出错，请查看 Windows 端。未自动重跑。",
					};
				}
			}
			result = seal(config, `result/${job.id}`, answer);
			db.prepare("UPDATE receipts SET result=? WHERE id=?").run(result, job.id);
		}
		await api(config, path, { claim, result });
		return true;
	}
	return {
		step,
		close: () => {
			db.close();
			lock.close();
		},
	};
}
