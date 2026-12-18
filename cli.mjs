import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { AgentFailure, openCodexThread } from "./desktop.mjs";
import { validId } from "./protocol.mjs";

const exec = promisify(execFile);
const win = process.platform === "win32";
const isSession = (id) =>
	typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id);

// Resolve on the worker, never from a message or from an Agent's working directory.
function binary(agent) {
	const override =
		agent === "kimi" ? process.env.HOME_AGENT_KIMI_BIN : process.env.CODEX_BIN;
	const dirs = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute);
	const candidates = override
		? [override]
		: [
				...(agent === "kimi"
					? [join(homedir(), ".kimi-code", "bin", win ? "kimi.exe" : "kimi")]
					: []),
				...dirs.flatMap((d) =>
					win && agent === "codex"
						? [
								join(d, "codex.exe"),
								join(d, "node_modules", "@openai", "codex", "bin", "codex.js"),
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
		["codex", "kimi"].map(async (name) => {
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
		process.env.SystemRoot,
		"System32",
		"WindowsPowerShell",
		"v1.0",
		"powershell.exe",
	);
const desktopOpts = { timeout: 12000, windowsHide: true };
async function showDesktop(agent, id) {
	if (process.env.HOME_AGENT_SHOW === "off") return "disabled";
	if (agent === "codex") {
		return openCodexThread(async () => {
			if (!validId(id)) throw Error("invalid thread");
			const link = `codex://threads/${id}`;
			if (win)
				await exec(
					ps(),
					[
						"-NoProfile",
						"-NonInteractive",
						"-Command",
						`Start-Process -FilePath '${link}'`,
					],
					desktopOpts,
				);
			else if (process.platform === "darwin")
				await exec("/usr/bin/open", [link], desktopOpts);
			else return "manual";
			return "thread-open-requested";
		});
	}
	// Kimi Code Desktop shares local session history. Do not open the ordinary
	// Kimi client, force a session takeover, or click a guessed conversation.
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
	return "manual";
}

function problem(agent, error) {
	const detail = String(error.stderr || error.message || error);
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
		(agent === "kimi" && error.code === 4)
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

async function codex(
	{ cwd, sandbox, message, thread, remember, profile },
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
	if (profile.effort !== "default")
		args.push("-c", `model_reasoning_effort="${profile.effort}"`);
	if (thread) args.push("resume", thread);
	args.push("-");
	const child = spawn(bin, args, {
		cwd,
		shell: false,
		windowsHide: true,
		stdio: ["pipe", "pipe", "pipe"],
		timeout: profile.effort === "persistent" ? 0 : 3600000,
	});
	const done = new Promise((resolve) => {
		child.once("error", () => resolve(-1));
		child.once("close", resolve);
	});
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
	});
	try {
		for await (const line of createInterface({ input: child.stdout })) {
			if (!line.trim()) continue;
			const event = JSON.parse(line);
			if (event.type === "thread.started") {
				if (
					id ||
					!validId(event.thread_id) ||
					(thread && thread !== event.thread_id)
				)
					throw new AgentFailure("Codex 会话 ID 不匹配");
				id = event.thread_id;
				remember(id);
			}
			if (event.type === "turn.started" && id && !thread) display(id);
			if (event.type === "turn.failed")
				failure = event.error?.message || "turn failed";
			if (
				event.type === "item.completed" &&
				event.item?.type === "agent_message"
			)
				reply = event.item.text;
			if (event.type === "turn.completed") complete = true;
		}
	} catch (e) {
		child.kill();
		throw e;
	}
	if ((await done) !== 0 || !id || !complete || !reply || failure)
		throw problem("codex", failure || stderr);
	return reply;
}

async function kimi({ cwd, thread, message, remember }, display) {
	if (thread != null && !isSession(thread))
		throw new AgentFailure("Kimi 会话 ID 无效");
	const [bin, ...prefix] = binary("kimi");
	const run = async (args, timeout = 0) => {
		const task = exec(bin, [...prefix, ...args], {
			cwd,
			windowsHide: true,
			shell: false,
			maxBuffer: 8 * 1024 * 1024,
			timeout,
		});
		task.child.stdin?.on("error", () => {});
		task.child.stdin?.end();
		return (await task).stdout;
	};
	// Each signed topic has its own fresh directory. Reject ambiguous histories.
	const session = async () => {
		const rows = JSON.parse(
			await run(
				["session", "list", "--cwd", cwd, "--json", "--limit", "2"],
				15000,
			),
		);
		if (
			!Array.isArray(rows) ||
			rows.length > 1 ||
			(rows.length === 1 && !isSession(rows[0]?.id))
		)
			throw new AgentFailure("无法唯一确认 Kimi Code 会话");
		return rows[0]?.id;
	};
	if ((await session()) !== thread)
		throw new AgentFailure("Kimi Code 会话与工作目录不匹配，未发送");
	// Try to surface a long-running session once Kimi has indexed it.
	// Busy or delayed indices are checked again authoritatively at completion.
	let active = true;
	const early = thread
		? undefined
		: setTimeout(async () => {
				try {
					const candidate = await session();
					if (active && candidate) display(candidate);
				} catch {
					/* No UI side effects until a unique session is visible. */
				}
			}, 2500);
	let answer;
	try {
		answer = (
			await run([
				...(thread ? ["--session", thread] : []),
				`--prompt=${message}`,
			])
		).trim();
	} finally {
		active = false;
		clearTimeout(early);
	}
	if (!answer) throw new AgentFailure("Kimi Code 未返回内容");
	const id = await session();
	if (!id || (thread && thread !== id))
		throw new AgentFailure(
			"Kimi Code 未返回匹配的会话 ID，请检查本地会话，勿重复提交",
		);
	remember(id);
	if (!thread) display(id);
	return answer.replace(/^• /, "");
}

export async function runCli(opts) {
	const agent = opts.profile.agent ?? "codex";
	if (!["codex", "kimi"].includes(agent))
		throw new AgentFailure("不支持该 CLI");
	let shown;
	function display(id) {
		shown ??= Promise.resolve()
			.then(() => (opts.show ?? showDesktop)(agent, id))
			.catch(() => "open-failed");
	}
	try {
		const text = await (agent === "kimi" ? kimi : codex)(opts, display);
		if (shown) opts.displayed?.(await shown);
		return text;
	} catch (err) {
		if (err instanceof AgentFailure) throw err;
		throw problem(agent, err);
	}
}
