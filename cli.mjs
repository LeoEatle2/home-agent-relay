import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { agents } from "./agents.mjs";
import { validId } from "./protocol.mjs";

const exec = promisify(execFile);
const win = process.platform === "win32";
const isSession = (id) =>
	typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id);

export class AgentFailure extends Error {}
export class CancelledError extends Error {
	constructor(message = "任务已取消") {
		super(message);
	}
}

export function killTree(pid) {
	if (!Number.isSafeInteger(pid) || pid <= 0) return;
	if (win) {
		const taskkill = join(
			process.env.SystemRoot || "C:\\Windows",
			"System32",
			"taskkill.exe",
		);
		exec(taskkill, ["/PID", String(pid), "/T", "/F"], {
			windowsHide: true,
			timeout: 5000,
		}).catch(() => {});
		return;
	}
	try {
		process.kill(-pid, "SIGTERM");
	} catch {
		try {
			process.kill(pid, "SIGTERM");
		} catch {
			/* already exited */
		}
	}
	setTimeout(() => {
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				/* already exited */
			}
		}
	}, 1500).unref();
}

// Resolve on the worker, never from a message or from an Agent's working directory.
function binary(agent) {
	const meta = agents.get(agent);
	if (!meta) throw new AgentFailure(`不支持的 CLI Agent：${agent}`);
	const override = process.env[meta.envBin];
	const dirs = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute);
	const candidates = override
		? [override]
		: [
				...(agent === "kimi"
					? [join(homedir(), ".kimi-code", "bin", win ? "kimi.exe" : "kimi")]
					: []),
				...(agent === "claude"
					? [join(homedir(), ".local", "bin", win ? "claude.exe" : "claude")]
					: []),
				...dirs.flatMap((d) =>
					win && agent === "codex"
						? [
								join(d, "codex.exe"),
								join(d, "node_modules", "@openai", "codex", "bin", "codex.js"),
							]
						: win && agent === "claude"
							? [
									join(d, "claude.exe"),
									join(
										d,
										"node_modules",
										"@anthropic-ai",
										"claude-code",
										"cli.js",
									),
								]
							: [join(d, win ? `${agent}.exe` : agent)],
				),
			];
	const path = candidates.find(
		(f) => isAbsolute(f) && (!win || /\.(exe|m?js)$/i.test(f)) && existsSync(f),
	);
	if (!path)
		throw new AgentFailure(
			`找不到 ${agent} CLI，请检查本机安装和可执行文件路径`,
		);
	return /\.m?js$/i.test(path) ? [process.execPath, path] : [path];
}

export async function cliAgents() {
	const list = await Promise.all(
		[...agents.keys()].map(async (name) => {
			try {
				const [bin, ...args] = binary(name);
				const { stdout } = await exec(bin, [...args, "--version"], {
					timeout: 8000,
					windowsHide: true,
				});
				const version = stdout.match(/\d+\.\d+\.\d+[\w.-]*/)?.[0];
				if (version) return `${name}@${version}`;
			} catch {
				/* Unavailable CLI. Never substitute another agent. */
			}
		}),
	);
	return list.filter(Boolean);
}

const ps = () =>
	join(
		process.env.SystemRoot || "C:\\Windows",
		"System32",
		"WindowsPowerShell",
		"v1.0",
		"powershell.exe",
	);
const desktopOpts = { timeout: 12000, windowsHide: true };

export async function showDesktop(agent, id) {
	if (process.env.HOME_AGENT_SHOW === "off") return "disabled";
	if (agent === "codex") {
		if (!validId(id)) throw Error("invalid thread");
		const link = `codex://threads/${id}`;
		if (win)
			await exec(
				ps(),
				[
					"-NoProfile",
					"-NonInteractive",
					"-Command",
					`$ErrorActionPreference='Stop'; Start-Process -FilePath '${link}'`,
				],
				desktopOpts,
			);
		else if (process.platform === "darwin")
			await exec("/usr/bin/open", [link], desktopOpts);
		else return "manual";
		return "thread-open-requested";
	}
	if (agent === "kimi") {
		if (win) {
			const { stdout } = await exec(
				ps(),
				[
					"-NoProfile",
					"-NonInteractive",
					"-Command",
					`
     $ErrorActionPreference = 'Stop'
     $apps = @(Get-StartApps | Where-Object { $_.Name -match '^Kimi Code( Desktop)?$' })
     if ($apps.Count -ne 1) { 'manual'; exit }
     if (-not (Get-Process -Name 'KimiCode','Kimi Code' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 })) {
       Start-Process -FilePath (Join-Path $env:SystemRoot 'explorer.exe') -ArgumentList ('shell:AppsFolder\\' + $apps[0].AppID)
     }
     'shared-history'
   `,
				],
				desktopOpts,
			);
			return stdout.trim() === "shared-history" ? "shared-history" : "manual";
		}
		if (
			process.platform === "darwin" &&
			existsSync("/Applications/Kimi Code.app")
		) {
			await exec(
				"/usr/bin/open",
				["-g", "/Applications/Kimi Code.app"],
				desktopOpts,
			);
			return "shared-history";
		}
	}
	return "manual";
}

function problem(agent, error) {
	const detail = String(error?.stderr || error?.message || error || "");
	if (
		/invalid.grant|not logged in|login required|unauthorized|authorization grant|no (model|provider)|not authenticated|please (log|sign) in|401|未登录/i.test(
			detail,
		)
	)
		return new AgentFailure(
			`${agent} CLI 登录或模型提供方不可用，请在工作端确认授权`,
		);
	if (
		/session.*(locked|occupied|in use|held by)|会话.*占用/i.test(detail) ||
		(agent === "kimi" && error?.code === 4)
	)
		return new AgentFailure(
			"会话已被占用。请在原客户端释放后再续聊，未强制接管",
		);
	if (
		/model.*(not supported|unsupported|not found|does not exist)|reasoning.effort|invalid variant/i.test(
			detail,
		)
	)
		return new AgentFailure("CLI 或账号不支持指定模型或推理强度");
	return new AgentFailure(
		`${agent} CLI 未完成，检查工作端版本、登录及会话状态。未自动重试`,
	);
}

function attachProcess(child, { onProcess, signal }) {
	if (child.pid) onProcess?.(child.pid);
	let aborted = false;
	const onAbort = () => {
		aborted = true;
		if (child.pid) killTree(child.pid);
		else child.kill();
	};
	if (signal?.aborted) onAbort();
	else signal?.addEventListener("abort", onAbort, { once: true });
	const done = new Promise((resolve) => {
		child.once("error", () => resolve(-1));
		child.once("close", (code) => resolve(code ?? -1));
	});
	return {
		done,
		isAborted: () => aborted || Boolean(signal?.aborted),
		cleanup: () => signal?.removeEventListener("abort", onAbort),
	};
}

function spawnOptions(cwd, timeout = 0) {
	return {
		cwd,
		shell: false,
		detached: !win,
		windowsHide: true,
		stdio: ["pipe", "pipe", "pipe"],
		timeout,
	};
}

async function codex(
	{ cwd, sandbox, message, thread, remember, profile, onLog, onProcess, signal },
	display,
) {
	if (thread != null && !validId(thread))
		throw new AgentFailure("Codex 会话 ID 无效");
	const [bin, ...args] = binary("codex");
	args.push(
		"exec",
		"--ignore-user-config",
		"--skip-git-repo-check",
		"--sandbox",
		sandbox,
		"--json",
		"--model",
		profile.model,
	);
	if (profile.effort && profile.effort !== "default")
		args.push("-c", `model_reasoning_effort="${profile.effort}"`);
	if (thread) args.push("resume", thread);
	args.push("-");
	const child = spawn(
		bin,
		args,
		spawnOptions(cwd, profile.effort === "persistent" ? 0 : 3600000),
	);
	const proc = attachProcess(child, { onProcess, signal });
	child.stdin.on("error", () => {});
	child.stdin.end(message);
	let stderr = "",
		failure = "",
		reply,
		id,
		complete = false;
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => {
		stderr = (stderr + chunk).slice(-4096);
		for (const line of chunk.split(/\r?\n/))
			if (line.trim()) onLog?.(`[stderr] ${line}`);
	});
	try {
		for await (const line of createInterface({ input: child.stdout })) {
			if (!line.trim()) continue;
			let event;
			try {
				event = JSON.parse(line);
			} catch {
				onLog?.(line);
				continue;
			}
			if (event.type === "thread.started") {
				if (
					id ||
					!validId(event.thread_id) ||
					(thread && thread !== event.thread_id)
				)
					throw new AgentFailure("Codex 会话 ID 不匹配");
				id = event.thread_id;
				remember(id);
				onLog?.(`[thread] ${id}`);
			}
			if (event.type === "turn.failed") {
				failure = event.error?.message || "turn failed";
				onLog?.(`[failed] ${failure}`);
			}
			if (event.type === "item.completed") {
				const item = event.item;
				if (item?.type === "agent_message" && item.text) {
					reply = item.text;
					onLog?.(`[agent] ${item.text.slice(0, 400)}`);
				} else if (item?.type === "command_execution") {
					onLog?.(
						`[cmd] ${item.command || ""} (exit=${item.exit_code ?? "?"})`,
					);
				} else if (item?.type) {
					onLog?.(`[item] ${item.type}`);
				}
			}
			if (event.type === "turn.completed") {
				complete = true;
				onLog?.("[done] turn.completed");
			}
		}
	} catch (e) {
		if (child.pid) killTree(child.pid);
		if (proc.isAborted()) throw new CancelledError();
		throw e;
	} finally {
		proc.cleanup();
	}
	const code = await proc.done;
	if (proc.isAborted()) throw new CancelledError();
	if (code !== 0 || !id || !complete || !reply || failure)
		throw problem("codex", failure || stderr);
	// Opening the desktop link resumes the thread. Wait for exec to release its writer.
	display(id);
	return reply;
}

async function kimi(
	{ cwd, thread, message, profile, remember, onLog, onProcess, signal },
	display,
) {
	if (thread != null && !isSession(thread))
		throw new AgentFailure("Kimi 会话 ID 无效");
	const [bin, ...prefix] = binary("kimi");
	const execShort = async (args, timeout = 15000) => {
		const task = exec(bin, [...prefix, ...args], {
			cwd,
			windowsHide: true,
			shell: false,
			maxBuffer: 2 * 1024 * 1024,
			timeout,
		});
		task.child.stdin?.on("error", () => {});
		task.child.stdin?.end();
		return (await task).stdout;
	};
	const session = async () => {
		const rows = JSON.parse(
			await execShort([
				"session",
				"list",
				"--cwd",
				cwd,
				"--json",
				"--limit",
				"5",
			]),
		);
		if (!Array.isArray(rows))
			throw new AgentFailure("无法读取 Kimi Code 会话列表");
		if (thread) {
			const match = rows.find((r) => r?.id === thread);
			if (!match) throw new AgentFailure("找不到匹配的 Kimi Code 会话");
			return match.id;
		}
		if (rows.length > 1)
			throw new AgentFailure("目标目录存在多个 Kimi Code 会话，无法唯一确认");
		if (rows.length === 1 && !isSession(rows[0]?.id))
			throw new AgentFailure("Kimi Code 会话 ID 无效");
		return rows[0]?.id;
	};
	const beforeIds = new Set();
	if (!thread) {
		try {
			const existing = JSON.parse(
				await execShort([
					"session",
					"list",
					"--cwd",
					cwd,
					"--json",
					"--limit",
					"20",
				]),
			);
			if (Array.isArray(existing))
				for (const r of existing) if (r?.id) beforeIds.add(r.id);
		} catch {
			/* ignore pre-scan errors if no sessions yet */
		}
	} else {
		await session();
	}
	const findNewSession = async () => {
		const rows = JSON.parse(
			await execShort([
				"session",
				"list",
				"--cwd",
				cwd,
				"--json",
				"--limit",
				"20",
			]),
		);
		if (!Array.isArray(rows)) return;
		const fresh = rows.filter(
			(r) => r?.id && isSession(r.id) && !beforeIds.has(r.id),
		);
		if (fresh.length === 1) return fresh[0].id;
	};
	let active = true;
	const early = thread
		? undefined
		: setTimeout(async () => {
				try {
					const candidate = await findNewSession();
					if (active && candidate) {
						onLog?.(`[session] ${candidate}`);
						display(candidate);
					}
				} catch {
					/* wait for authoritative completion check */
				}
			}, 2500);
	const args = [
		...prefix,
		...(thread ? ["--session", thread] : []),
		...(profile?.model ? ["--model", profile.model] : []),
		`--prompt=${message}`,
	];
	const child = spawn(bin, args, spawnOptions(cwd, 0));
	const proc = attachProcess(child, { onProcess, signal });
	child.stdin.on("error", () => {});
	child.stdin.end();
	let stdout = "",
		stderr = "";
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		stdout += chunk;
		for (const line of chunk.split(/\r?\n/))
			if (line.trim()) onLog?.(line.slice(0, 400));
	});
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => {
		stderr = (stderr + chunk).slice(-4096);
		for (const line of chunk.split(/\r?\n/))
			if (line.trim()) onLog?.(`[stderr] ${line}`);
	});
	let code;
	try {
		code = await proc.done;
	} finally {
		active = false;
		clearTimeout(early);
		proc.cleanup();
	}
	if (proc.isAborted()) throw new CancelledError();
	const answer = stdout.trim();
	if (code !== 0) throw problem("kimi", { code, stderr });
	if (!answer) throw new AgentFailure("Kimi Code 未返回内容");
	const id = thread ? await session() : await findNewSession();
	if (!id || (thread && thread !== id))
		throw new AgentFailure(
			"Kimi Code 未返回匹配的会话 ID，请检查本地会话，勿重复提交",
		);
	remember(id);
	if (!thread) display(id);
	return answer.replace(/^• /, "");
}

async function claude(
	{ cwd, sandbox, message, thread, remember, profile, onLog, onProcess, signal },
	display,
) {
	if (thread != null && !isSession(thread))
		throw new AgentFailure("Claude 会话 ID 无效");
	const [bin, ...args] = binary("claude");
	args.push("-p", "--output-format", "stream-json", "--verbose");
	if (profile?.model) args.push("--model", profile.model);
	if (sandbox === "danger-full-access")
		args.push("--dangerously-skip-permissions");
	else if (sandbox === "read-only") args.push("--permission-mode", "plan");
	else if (sandbox === "workspace-write")
		args.push("--permission-mode", "acceptEdits");
	if (thread) args.push("--resume", thread);
	const child = spawn(bin, args, spawnOptions(cwd, 0));
	const proc = attachProcess(child, { onProcess, signal });
	child.stdin.on("error", () => {});
	child.stdin.end(message);
	let stderr = "",
		failure = "",
		reply,
		id,
		complete = false;
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => {
		stderr = (stderr + chunk).slice(-4096);
		for (const line of chunk.split(/\r?\n/))
			if (line.trim()) onLog?.(`[stderr] ${line}`);
	});
	try {
		for await (const line of createInterface({ input: child.stdout })) {
			if (!line.trim()) continue;
			let event;
			try {
				event = JSON.parse(line);
			} catch {
				onLog?.(line);
				continue;
			}
			if (event.session_id && !id && isSession(event.session_id)) {
				if (thread && thread !== event.session_id)
					throw new AgentFailure("Claude 会话 ID 不匹配");
				id = event.session_id;
				remember(id);
				onLog?.(`[session] ${id}`);
				if (!thread) display(id);
			}
			if (event.type === "assistant") {
				const parts = event.message?.content;
				if (Array.isArray(parts)) {
					for (const part of parts) {
						if (part?.type === "text" && part.text) {
							reply = part.text;
							onLog?.(`[agent] ${part.text.slice(0, 400)}`);
						} else if (part?.type === "tool_use" && part.name) {
							onLog?.(`[tool] ${part.name}`);
						}
					}
				}
			}
			if (event.type === "result") {
				if (event.is_error) {
					failure = event.result || event.error || "claude error";
					onLog?.(`[failed] ${failure}`);
				} else {
					if (typeof event.result === "string" && event.result.trim())
						reply = event.result;
					complete = true;
					onLog?.("[done] result");
				}
			}
		}
	} catch (e) {
		if (child.pid) killTree(child.pid);
		if (proc.isAborted()) throw new CancelledError();
		throw e;
	} finally {
		proc.cleanup();
	}
	const code = await proc.done;
	if (proc.isAborted()) throw new CancelledError();
	if (code !== 0 || !id || !complete || !reply || failure)
		throw problem("claude", failure || stderr);
	return reply;
}

const runners = new Map([
	["codex", codex],
	["kimi", kimi],
	["claude", claude],
]);

export async function runCli(opts) {
	const agent = opts.profile?.agent ?? "codex";
	const runner = runners.get(agent);
	if (!runner) throw new AgentFailure(`不支持的 CLI Agent：${agent}`);
	let shown;
	function display(id) {
		if (shown) return;
		if (agent === "codex") opts.onLog?.("[display] requesting " + id);
		shown ??= Promise.resolve()
			.then(() => (opts.show ?? showDesktop)(agent, id))
			.catch(() => "open-failed")
			.then(status => {
				if (agent === "codex") opts.onLog?.("[display] " + status);
				return status;
			});
	}
	try {
		const text = await runner(opts, display);
		if (shown) opts.displayed?.(await shown);
		return text;
	} catch (err) {
		if (err instanceof AgentFailure || err instanceof CancelledError) throw err;
		throw problem(agent, err);
	}
}
