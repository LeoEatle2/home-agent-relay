import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { adapters } from "./agents.mjs";
import { validId } from "./protocol.mjs";

const execute = promisify(execFile);
const clients = new Map([["codex", ["Codex", "ChatGPT"]], ...adapters]);
export class AgentFailure extends Error {}

async function windows(request) {
	if (process.platform !== "win32")
		throw new AgentFailure("需要已登录的交互式 Windows 桌面");
	const path = join(
		process.env.SystemRoot,
		"System32",
		"WindowsPowerShell",
		"v1.0",
		"powershell.exe",
	);
	const script = fileURLToPath(new URL("./desktop.ps1", import.meta.url));
	const job = execute(
		path,
		["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-File", script],
		{
			windowsHide: true,
			timeout: 60000,
			maxBuffer: 1024 * 1024,
			cwd: fileURLToPath(new URL(".", import.meta.url)),
		},
	);
	job.child.stdin.on("error", () => {});
	job.child.stdin.end(
		`${Buffer.from(JSON.stringify(request)).toString("base64")}\n`,
	);
	try {
		const result = JSON.parse((await job).stdout.trim().replace(/^\uFEFF/, ""));
		if (!result.ok)
			throw new AgentFailure(
				`桌面端：${result.error || "无法确认提交"}。不会自动重试。`,
			);
		return result;
	} catch (err) {
		if (err instanceof AgentFailure) throw err;
		throw new AgentFailure(
			"桌面自动化不可用或响应超时，请检查窗口及任务状态，不要重复提交",
		);
	}
}

export async function desktopAgents() {
	if (process.platform !== "win32") return [];
	try {
		const { agents } = await windows({
			action: "probe",
			clients: Object.fromEntries(clients),
		});
		return agents.filter((name) => clients.has(name));
	} catch {
		return [];
	}
}

// The client keeps its own conversation IDs. Read only the ID whose first
// message starts with our random marker in this workspace. Never edit history.
export function codexThread(
	id,
	cwd,
	home = process.env.CODEX_HOME || join(homedir(), ".codex"),
) {
	if (!validId(id)) return;
	let db;
	try {
		db = new DatabaseSync(join(home, "state_5.sqlite"), { readOnly: true });
		const rows = db
			.prepare(
				"SELECT id FROM threads WHERE archived=0 AND originator='Codex Desktop' AND (cwd=? COLLATE NOCASE OR ? IS NULL) AND first_user_message GLOB ? LIMIT 2",
			)
			.all(cwd ?? null, cwd ?? null, `HAR-${id} *`);
		if (rows.length === 1 && validId(rows[0].id)) return rows[0].id;
	} catch {
		// Other client schemas can still continue a visibly matching conversation.
	} finally {
		db?.close();
	}
}

// The client can virtualize long responses. Prefer the final message from
// the exact marked turn when the local desktop history exposes that index.
export function desktopTurn(
	nativeId,
	jobId,
	home = process.env.CODEX_HOME || join(homedir(), ".codex"),
) {
	if (!validId(nativeId) || !validId(jobId)) return;
	let db;
	try {
		db = new DatabaseSync(join(home, "thread_history_1.sqlite"), {
			readOnly: true,
		});
		const row = db
			.prepare(`SELECT t.status, json_extract(a.item_json,'$.text') AS text
    FROM thread_turns t JOIN thread_items u ON u.thread_id=t.thread_id AND u.item_id=t.first_user_item_id
    LEFT JOIN thread_items a ON a.thread_id=t.thread_id AND a.item_id=t.final_agent_item_id AND a.item_type='agentMessage'
    WHERE t.thread_id=? AND u.item_type='userMessage' AND instr(u.item_json,?)>0
    ORDER BY t.rollout_ordinal DESC LIMIT 1`)
			.get(nativeId, `BEGIN-${jobId}`);
		if (!row) return;
		if (
			row.status === "completed" &&
			typeof row.text === "string" &&
			row.text.trim()
		) {
			const text = row.text
				.trim()
				.replace(new RegExp(`^BEGIN-${jobId}\\s*`), "")
				.replace(new RegExp(`\\s*END-${jobId}$`), "")
				.trim();
			if (text) return { text };
		}
		if (row.status === "inProgress") return { busy: true, pending: true };
		if (["failed", "interrupted"].includes(row.status)) return { failed: true };
	} catch {
		// Legacy clients require the marked UI response instead.
	} finally {
		db?.close();
	}
}

// A single foreground client must never be driven by two workers at once.
const pending = new Map();
let waiting = 0;
let background = 0;
export function desktopActivity() {
	return { waiting, background };
}
async function lockWindow(agent, link = false) {
	const previous = pending.get(agent);
	const slot = Promise.withResolvers();
	pending.set(agent, { promise: slot.promise, link });
	if (previous) {
		if (!link) waiting++;
		await previous.promise;
		if (!link) waiting--;
	}
	return () => {
		slot.resolve();
		if (pending.get(agent)?.promise === slot.promise) pending.delete(agent);
	};
}

// A CLI deep link must not switch away from a composer during UI submission.
// CLI inference never waits for the desktop.
export async function openCodexThread(show) {
	if (pending.get("codex")?.link === false) return "manual";
	const release = await lockWindow("codex", true);
	try {
		return await show();
	} finally {
		release();
	}
}

export async function runDesktop(
	opts,
	driver = windows,
	history = driver === windows
		? { thread: codexThread, turn: desktopTurn }
		: undefined,
) {
	const { topic, jobId, cwd, message, thread, remember, profile } = opts;
	const agent = profile?.agent ?? "codex";
	if (
		!profile ||
		!clients.has(agent) ||
		!validId(jobId) ||
		(thread != null && !validId(thread))
	)
		throw new AgentFailure("只允许已签名的桌面任务");
	if (
		agent === "codex" &&
		(profile.access !== "full" ||
			profile.model !== "gpt-6.3-astra" ||
			!["persistent", "high"].includes(profile.effort))
	)
		throw new AgentFailure(
			"当前桌面适配只接受完全访问、gpt-6.3-astra 和 persistent 或 high，不能保证其他参数",
		);
	const release = await lockWindow(agent);
	const index = agent === "codex" ? history : undefined;
	let detached = false;
	try {
		const id = thread ?? randomUUID();
		const req = {
			action: thread ? "follow" : "new",
			agent,
			processes: clients.get(agent),
			nativeId: thread ? index?.thread(id) : undefined,
			topic,
			cwd,
			message,
			id,
			jobId,
		};
		if (agent === "codex") req.effort = profile.effort;
		const receipt = await driver(req);
		if (receipt.id !== id || receipt.jobId !== jobId || !receipt.submitted)
			throw new AgentFailure("客户端未确认对应话题，未自动重试");
		remember(id);
		let lastBusy = Date.now();
		for (;;) {
			if (index) {
				req.nativeId ??= index.thread(id);
				const turn = req.nativeId && index.turn(req.nativeId, jobId);
				if (turn?.failed)
					throw new AgentFailure("桌面端报告该轮失败或中断，未重发");
				if (turn?.text) return turn.text;
				// Only release after matching BOTH the native thread and this turn.
				// The next task may change the window. Never read its UI as our result.
				if (turn?.busy && !detached) {
					detached = true;
					background++;
					release();
				}
				if (detached) {
					if (turn?.busy) lastBusy = Date.now();
					if (Date.now() - lastBusy > 120000)
						throw new AgentFailure(
							"两分钟内未能读取已确认的 Codex 会话，请检查原会话。未取消或重发",
						);
					await new Promise((r) => setTimeout(r, 3000));
					continue;
				}
			}
			const result = await driver({
				...req,
				action: "result",
				message: undefined,
			});
			if (result.id !== id || result.jobId !== jobId)
				throw new AgentFailure("客户端话题或消息不匹配，已停止等待");
			if (result.pending !== true) {
				if (typeof result.text !== "string" || !result.text.trim())
					throw new AgentFailure("未获取客户端回复");
				return result.text;
			}
			if (result.busy) lastBusy = Date.now();
			if (Date.now() - lastBusy > 120000)
				throw new AgentFailure(
					"客户端连续两分钟未显示运行状态或可验证回复，请检查原会话。没有取消或重发任务。",
				);
			await new Promise((r) => setTimeout(r, 3000));
		}
	} finally {
		if (detached) background--;
		else release();
	}
}
