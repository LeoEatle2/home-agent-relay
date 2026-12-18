import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { adapters } from "./agents.mjs";
import { validId } from "./protocol.mjs";

const execute = promisify(execFile);
const clients = new Map([["codex", ["Codex"]], ...adapters]);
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
		Buffer.from(JSON.stringify(request)).toString("base64") + "\n",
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

// A single foreground client must never be driven by two workers at once.
const pending = new Map();
export async function runDesktop(opts, driver = windows) {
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
			profile.effort !== "persistent")
	)
		throw new AgentFailure(
			"当前桌面适配只接受完全访问、gpt-6.3-astra 和 persistent，不能保证其他参数",
		);
	const previous = pending.get(agent) ?? Promise.resolve();
	const slot = Promise.withResolvers();
	pending.set(agent, slot.promise);
	await previous;
	try {
		const id = thread ?? randomUUID();
		const req = {
			action: thread ? "follow" : "new",
			agent,
			processes: clients.get(agent),
			topic,
			cwd,
			message,
			id,
			jobId,
		};
		const receipt = await driver(req);
		if (receipt.id !== id || receipt.jobId !== jobId || !receipt.submitted)
			throw new AgentFailure("客户端未确认对应话题，未自动重试");
		remember(id);
		for (;;) {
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
			await new Promise((r) => setTimeout(r, 3000));
		}
	} finally {
		slot.resolve();
		if (pending.get(agent) === slot.promise) pending.delete(agent);
	}
}
