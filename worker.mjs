import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createInterface as prompt } from "node:readline/promises";
import { DatabaseSync } from "node:sqlite";
import { AgentFailure, adapters, agentBin, runAgent } from "./agents.mjs";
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
import {
	parseParallel,
	permissions,
	settings,
	trust,
	verified,
} from "./sessions.mjs";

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

export function cliVersion() {
	const [bin, ...args] = codexCommand();
	const output = execFileSync(bin, [...args, "--version"], {
		timeout: 10000,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	return output.match(/codex-cli [\w.-]+/)?.[0] || "unknown";
}

export async function runCodex({
	cwd,
	sandbox,
	message,
	thread,
	remember,
	profile,
}) {
	const [bin, ...args] = codexCommand();
	args.push(
		"exec",
		"--ignore-user-config",
		"--skip-git-repo-check",
		"--sandbox",
		sandbox,
		"--json",
	);
	if (profile) {
		args.push("--model", profile.model);
		if (profile.effort !== "default")
			args.push("-c", `model_reasoning_effort="${profile.effort}"`);
	}
	if (thread) args.push("resume", thread);
	args.push("-");
	const child = spawn(bin, args, {
		cwd,
		shell: false,
		windowsHide: true,
		stdio: ["pipe", "pipe", "pipe"],
		timeout: profile?.effort === "persistent" ? 0 : 3600000,
	});
	const done = new Promise((resolve) => {
		child.once("error", () => resolve(-1));
		child.once("close", (code) => resolve(code));
	});
	child.stdin.on("error", () => {});
	child.stdin.end(message);
	let failure = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => {
		failure = (failure + chunk).slice(-2048);
	});
	let reply,
		complete = false,
		started = false;
	try {
		for await (const line of createInterface({ input: child.stdout })) {
			if (!line.trim()) continue;
			const event = JSON.parse(line);
			if (event.type === "turn.failed")
				failure = String(event.error?.message || "");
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
	if ((await done) !== 0 || !started || !complete || !reply) {
		const reason =
			/model.*(not supported|unsupported|not found|does not exist)|reasoning.effort|invalid variant/i.test(
				failure,
			)
				? "CLI 或账号不支持指定模型或推理强度，请检查版本和模型列表"
				: /not logged in|login required|unauthorized/i.test(failure)
					? "请检查 Windows 上的 Codex 登录状态"
					: "Codex 未完成，请检查 Windows 上的 CLI、登录和本地会话";
		throw new CodexFailure(reason);
	}
	return reply;
}

class CodexFailure extends Error {}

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
	const trusted =
		options.trustedSender === undefined ? null : trust(options.trustedSender);
	if (trusted && (!options.auto || options.write))
		throw Error("签名执行模式必须独立启用");
	if (!trusted && options.parallel !== undefined)
		throw Error("并发设置需要签名模式");
	const initial =
		options.parallel === undefined
			? undefined
			: parseParallel(options.parallel);
	const running = new Map();
	const hints = new Map();
	let parallelApi = false;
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
	if (
		!db
			.prepare("PRAGMA table_info(topics)")
			.all()
			.some((c) => c.name === "session")
	)
		db.exec("ALTER TABLE topics ADD COLUMN session TEXT");
	let parallel = 1;
	function setLimit(value) {
		db.prepare("INSERT OR REPLACE INTO concurrency(owner,cap) VALUES(?,?)").run(
			options.trustedSender,
			String(value),
		);
		parallel = value;
	}
	if (trusted) {
		db.exec(
			"CREATE TABLE IF NOT EXISTS concurrency (owner TEXT PRIMARY KEY,cap TEXT NOT NULL)",
		);
		if (initial !== undefined) setLimit(initial);
		else
			parallel = parseParallel(
				db
					.prepare("SELECT cap FROM concurrency WHERE owner=?")
					.get(options.trustedSender)?.cap ?? "unlimited",
			);
	}
	const available = () =>
		parallel === "unlimited" ? Infinity : Math.max(0, parallel - running.size);
	function decode(job) {
		let task;
		try {
			task = open(config, `request/${job.id}`, job.request);
		} catch {
			return { ok: false, text: "消息验证失败，未执行" };
		}
		const controlled = task?.v !== undefined;
		if (controlled) {
			try {
				task = verified(trusted, job.id, task);
			} catch {
				return {
					ok: false,
					text: "拒绝签名请求，请核对 Mac 公钥、参数和工作端版本",
				};
			}
		}
		return { task, controlled };
	}
	async function execute(job) {
		const decoded = decode(job);
		if (decoded.ok === false) return decoded;
		const { task, controlled } = decoded;
		if (controlled && task.action === "parallel") {
			if (!parallelApi)
				return { ok: false, text: "服务端或单次工作端不支持并行调度" };
			setLimit(task.limit);
			return {
				ok: true,
				text: `parallel=${parallel}; running=${running.size}`,
			};
		}
		if (controlled && task.action === "probe") {
			let cli;
			try {
				cli = cliVersion();
			} catch {
				cli = "无法启动 Codex CLI";
			}
			const agents = [...adapters.keys()].filter(agentBin);
			if (cli !== "无法启动 Codex CLI") agents.unshift("codex");
			return {
				ok: true,
				text: `v2 signed sessions; ${cli}; read,write,full; persistent; parallel=${parallelApi ? parallel : 1}; running=${running.size}; agents=${agents.join(",")}`,
			};
		}
		if (!task) return { ok: false, text: "消息无效" };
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
		let profile,
			workdir = cwd,
			permission = sandbox;
		if (controlled) {
			if (task.action === "new") {
				if (old)
					return {
						ok: false,
						text: "话题已存在，请换名新开或使用 follow 续聊",
					};
				profile = task.profile;
				workdir = join(cwd, `session-${job.id}`);
				mkdirSync(workdir, { mode: 0o700 });
			} else {
				if (!old?.session)
					return { ok: false, text: "找不到已签名的会话，请使用 new" };
				const saved = JSON.parse(old.session);
				if (
					saved.owner !== options.trustedSender ||
					dirname(old.cwd) !== cwd ||
					realpathSync(old.cwd) !== old.cwd
				)
					return { ok: false, text: "签名方或工作目录不匹配" };
				profile = settings(saved.profile);
				workdir = old.cwd;
			}
			permission = profile.agent ? "native" : permissions.get(profile.access);
			if (!permission || (old && old.sandbox !== permission))
				return { ok: false, text: "权限不匹配" };
		} else if (
			old &&
			(old.session || old.cwd !== cwd || old.sandbox !== sandbox)
		) {
			return { ok: false, text: "工作目录或权限变化，签名会话请用 follow" };
		}
		if (
			!options.auto &&
			!(await (options.approve ?? approve)(topic, message, sandbox))
		) {
			return { ok: false, text: "Windows 端未批准" };
		}
		let thread = old?.thread;
		const remember = (id) => {
			if (thread && thread !== id) throw Error("会话 ID 不匹配");
			if (!thread)
				db.prepare(
					"INSERT INTO topics(topic,thread,cwd,sandbox,session) VALUES(?,?,?,?,?)",
				).run(
					topic,
					id,
					workdir,
					permission,
					profile
						? JSON.stringify({ owner: options.trustedSender, profile })
						: null,
				);
			thread = id;
		};
		const metadata = () =>
			profile ? { session: { topic, thread, cwd: workdir, ...profile } } : {};
		let text;
		try {
			const run = profile?.agent ? runAgent : runCodex;
			text = await (options.run ?? run)({
				cwd: workdir,
				sandbox: permission,
				thread,
				message,
				remember,
				profile,
			});
		} catch (err) {
			if (err instanceof CodexFailure || err instanceof AgentFailure)
				return { ok: false, ...metadata(), text: err.message };
			throw err;
		}
		return {
			ok: true,
			...metadata(),
			text:
				Buffer.byteLength(JSON.stringify(text)) > 160000
					? `${text.slice(0, 24000)}\n[回复过长，已截断]`
					: text,
		};
	}
	async function step() {
		const job = await api(config, "/next");
		if (!job) return false;
		return handle(job);
	}
	async function handle(job) {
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
			// Persist before calling the agent. After a crash the user checks the session instead of replaying a write.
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
						text: "Agent 执行出错，请查看 Windows 端。未自动重跑。",
					};
				}
			}
			result = seal(config, `result/${job.id}`, answer);
			db.prepare("UPDATE receipts SET result=? WHERE id=?").run(result, job.id);
		}
		await api(config, path, { claim, result });
		return true;
	}

	// One poller owns the SQLite lock. Agents run concurrently, but a lane
	// stays reserved through result upload. Failed uploads replay only the receipt.
	async function poll() {
		if (!trusted) return step();
		let ids;
		try {
			ids = await api(config, "/pending");
		} catch (err) {
			if (err.status !== 404 || running.size) throw err;
			parallelApi = false;
			return step();
		}
		if (!Array.isArray(ids) || ids.length > 5000 || !ids.every(validId))
			throw Error("无效的待办列表");
		parallelApi = true;
		const pending = new Set(ids);
		for (const id of hints.keys()) if (!pending.has(id)) hints.delete(id);
		// Snapshot lane reservations so a task that finishes during this scan
		// cannot allow a later follow-up to overtake an earlier one.
		const busy = new Set([...running.values()].map((r) => r.lane));
		let slots = available();
		let started = false;
		for (const id of ids) {
			if (running.has(id)) continue;
			const hint = hints.get(id);
			if (hint && (busy.has(hint) || slots === 0)) continue;
			const job = await api(config, `/pending/${id}`);
			if (!job) continue;
			if (job.id !== id) throw Error("待办 ID 不匹配");
			const { task, controlled } = decode(job);
			if (
				controlled &&
				(task.action === "probe" || task.action === "parallel")
			) {
				// Controls are authenticated and serialized, even when every slot is busy.
				await handle(job);
				slots = available();
				started = true;
				continue;
			}
			const lane = validTopic(task?.topic) ? task.topic : "#invalid";
			hints.set(id, lane);
			if (busy.has(lane) || slots === 0) continue;
			busy.add(lane);
			slots--;
			started = true;
			const promise = handle(job)
				.catch((err) =>
					console.error("任务回执异常", id, printable(err.message)),
				)
				.finally(() => running.delete(id));
			running.set(id, { lane, promise });
		}
		return started;
	}
	return {
		step,
		poll,
		drain: () => Promise.all([...running.values()].map((r) => r.promise)),
		close: () => {
			db.close();
			lock.close();
		},
	};
}
