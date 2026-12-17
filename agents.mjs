import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const validSession = (id) =>
	typeof id === "string" && /^[\w][\w.-]{0,127}$/.test(id);

// Claude Code and Qoder accept a caller-supplied UUID for a new session.
async function printSession({ run, thread, message }) {
	const id = thread ?? randomUUID();
	const text = await run(
		["-p", thread ? "--resume" : "--session-id", id],
		message,
	);
	return { id, text };
}

async function antigravity({ run, thread, message }) {
	const args = ["--output-format", "json", `--print=${message}`];
	if (thread) args.push("--conversation", thread);
	const result = JSON.parse(await run(args));
	if (result.status !== "SUCCESS") throw Error("Antigravity failed");
	return { id: result.conversation_id, text: result.response };
}

async function kimi({ run, thread, message, cwd }) {
	const args = [`--prompt=${message}`];
	if (thread) args.push("--session", thread);
	const text = await run(args);
	// Kimi Code's text output lacks the ID. Each task owns a fresh directory.
	const sessions = JSON.parse(
		await run(["session", "list", "--cwd", cwd, "--json", "--limit", "2"]),
	);
	if (!Array.isArray(sessions) || sessions.length !== 1)
		throw Error("Ambiguous Kimi session");
	return { id: sessions[0].id, text };
}

export const adapters = new Map([
	["claude", printSession],
	["qoder", printSession],
	["antigravity", antigravity],
	["kimi", kimi],
]);

export function agentBin(agent) {
	if (!adapters.has(agent)) return;
	const bin = process.env[`HOME_AGENT_${agent.toUpperCase()}_BIN`];
	if (!bin || !isAbsolute(bin) || !existsSync(bin)) return;
	if (process.platform === "win32" && !/\.(exe|m?js)$/i.test(bin)) return;
	return bin;
}

export class AgentFailure extends Error {}

export async function runAgent({
	cwd,
	profile: { agent },
	thread,
	message,
	remember,
}) {
	const bin = agentBin(agent);
	if (!bin) throw new AgentFailure(`工作端未启用 ${agent}`);
	if (thread != null && !validSession(thread))
		throw new AgentFailure("会话 ID 无效");
	const run = async (args, input = "") => {
		const js = /\.m?js$/i.test(bin);
		const task = execute(
			js ? process.execPath : bin,
			js ? [bin, ...args] : args,
			{
				cwd,
				shell: false,
				windowsHide: true,
				timeout: 3600000,
				maxBuffer: 4 * 1024 * 1024,
			},
		);
		task.child.stdin.on("error", () => {});
		task.child.stdin.end(input);
		return (await task).stdout.trimEnd();
	};
	try {
		const { id, text } = await adapters.get(agent)({
			run,
			cwd,
			thread,
			message,
		});
		if (
			!validSession(id) ||
			(thread && thread !== id) ||
			typeof text !== "string" ||
			!text.trim()
		)
			throw Error("Invalid response");
		remember(id);
		return text;
	} catch {
		// execFile errors may contain the full prompt, paths and stderr.
		throw new AgentFailure(
			`${agent} 未返回有效结果，请在工作端核对 CLI、登录与会话。未自动重跑。`,
		);
	}
}
