import { mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface as prompt } from "node:readline/promises";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as pause } from "node:timers/promises";
import { cliAgents, runCli } from "./cli.mjs";
import { coordinator } from "./coordinator.mjs";
import {
	AgentFailure,
	desktopActivity,
	desktopAgents,
	runDesktop,
} from "./desktop.mjs";
import {
	api,
	bell,
	hash,
	open,
	printable,
	seal,
	secret,
	subscribe,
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
	const wake = bell();
	const hints = new Map();
	let parallelApi = false;
	let offers = [];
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
	const dispatch = trusted
		? coordinator(db, cwd, options.trustedSender, options.plan)
		: undefined;
	const waiting = [];
	let active = 0;
	function releaseCapacity() {
		while (waiting.length && (parallel === "unlimited" || active < parallel)) {
			active++;
			waiting.shift()();
		}
	}
	async function limited(runner, args) {
		await new Promise((resolve) => {
			waiting.push(resolve);
			releaseCapacity();
		});
		try {
			return await runner(args);
		} finally {
			active--;
			releaseCapacity();
		}
	}
	function setLimit(value) {
		db.prepare("INSERT OR REPLACE INTO concurrency(owner,cap) VALUES(?,?)").run(
			options.trustedSender,
			String(value),
		);
		parallel = value;
		releaseCapacity();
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
		if (
			controlled &&
			(["status", "restart"].includes(task.action) ||
				(options.managed && ["parallel", "probe"].includes(task.action)))
		)
			return { ok: false, text: "此命令需要独立 Supervisor" };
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
			const [windows, cli] = await Promise.all([desktopAgents(), cliAgents()]);
			const { waiting, background } = desktopActivity();
			const routes = [
				...cli.map((s) => s.split("@")[0]),
				...windows.filter((name) => !["codex", "kimi"].includes(name)),
			];
			return {
				ok: true,
				text: `v4 hybrid; parallel=${parallelApi ? parallel : 1}; running=${running.size}; agents=${routes.join(",") || "none"}; cli=${cli.join(",") || "none"}; desktop=${windows.join(",") || "none"}; codexDesktop=indexed-parallel; desktopWaiting=${waiting}; desktopBackground=${background}; chat=auto; coordinator=codex; active=${active}; events=${options.events ? "sse" : "manual"}; build=${process.env.HOME_AGENT_BUILD || "local"}; updates=${options.managed ? "signed" : "off"}`,
			};
		}
		if (!task) return { ok: false, text: "消息无效" };
		if (controlled && task.action === "dispatch")
			return dispatch(task, job.id, (child, request) =>
				executeTask(child, request, true),
			);
		return executeTask(job, task, controlled);
	}
	async function executeTask(job, task, controlled) {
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
		let transport = "desktop",
			display,
			profile,
			workdir = cwd,
			permission = sandbox;
		if (controlled) {
			if (task.action === "new" || (task.action === "chat" && !old)) {
				if (old)
					return {
						ok: false,
						text: "话题已存在，请换名新开或使用 follow 续聊",
					};
				profile = settings(task.profile);
				if (!task.desktopOnly && (!profile.agent || profile.agent === "kimi"))
					transport = "cli";
				workdir = join(cwd, `session-${job.id}`);
				mkdirSync(workdir, { mode: 0o700 });
			} else {
				if (!old?.session)
					return { ok: false, text: "找不到已签名的会话，请使用 new" };
				const saved = JSON.parse(old.session);
				if (
					!["desktop", "cli"].includes(saved.transport) ||
					(task.desktopOnly && saved.transport !== "desktop")
				)
					return { ok: false, text: "旧版话题或执行方式不匹配，请另开话题" };
				if (
					saved.owner !== options.trustedSender ||
					dirname(old.cwd) !== cwd ||
					realpathSync(old.cwd) !== old.cwd
				)
					return { ok: false, text: "签名方或工作目录不匹配" };

				transport = saved.transport;
				profile = settings(saved.profile);
				if (task.action === "chat") {
					const current = { agent: "codex", ...profile };
					if (
						!old.thread ||
						Object.entries(task.profile).some(([k, v]) => current[k] !== v)
					)
						return {
							ok: false,
							text: "原话题的会话或配置不匹配，未发送。请沿用原配置或换话题。",
						};
				}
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
						? JSON.stringify({
								owner: options.trustedSender,
								transport,
								profile,
							})
						: null,
				);
			thread = id;
		};
		const metadata = () =>
			profile
				? {
						session: {
							topic,
							...(task?.action === "chat"
								? { decision: old ? "follow" : "new" }
								: {}),
							display,
							thread,
							cwd: workdir,
							transport,
							...profile,
						},
					}
				: {};
		let text;
		try {
			const runner = transport === "cli" ? runCli : runDesktop;
			text = await limited(options.run ?? runner, {
				show: options.show,
				displayed: (status) => {
					display = status;
				},
				topic,
				jobId: job.id,
				cwd: workdir,
				sandbox: permission,
				thread,
				message,
				remember,
				profile,
			});
		} catch (err) {
			if (err instanceof AgentFailure)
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
	async function poll(signal) {
		if (!trusted) return step();
		let ids;
		try {
			ids = options.managed ? offers : await api(config, "/pending");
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
			if (signal?.aborted) break;
			if (running.has(id)) continue;
			const hint = hints.get(id);
			if (hint && (busy.has(hint) || slots === 0)) continue;
			const job = await api(config, `/pending/${id}`);
			if (!job || signal?.aborted) continue;
			if (job.id !== id) throw Error("待办 ID 不匹配");
			const { task, controlled } = decode(job);
			if (
				controlled &&
				(task.action === "probe" || task.action === "parallel")
			) {
				// Controls are authenticated and serialized, even when every slot is busy.
				await handle(job);
				if (task.action === "parallel") wake.ring();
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
				.then(() => {
					if (options.managed) {
						offers = offers.filter((x) => x !== id);
						options.completed?.(id);
					}
				})
				.catch((err) => {
					console.error("任务回执异常", id, printable(err.message));
					return pause(5000);
				})
				.finally(() => {
					running.delete(id);
					wake.ring();
				});
			running.set(id, { lane, promise });
		}
		return started;
	}
	async function watch(signal) {
		const controller = new AbortController();
		const stopped = AbortSignal.any([controller.signal, signal]);
		stopped.addEventListener("abort", wake.ring, { once: true });
		let failure;
		// Managed workers have no SSE connection and never list the cloud queue.
		const stream = options.managed
			? Promise.resolve()
			: subscribe(config, "/events", stopped, wake.ring).catch((error) => {
					failure = error;
					wake.ring();
				});
		try {
			while (!stopped.aborted) {
				await wake.wait();
				if (stopped.aborted) break;
				if (failure) throw failure;
				if (stopped.aborted) break;
				try {
					const started = await poll(stopped);
					if (started && (!trusted || !parallelApi)) wake.ring();
				} catch (err) {
					console.error("队列读取失败", printable(err.message));
					await pause(5000, undefined, { signal: stopped }).catch(() => {});
					wake.ring();
				}
			}
		} finally {
			controller.abort();
			await stream;
		}
	}
	return {
		watch,
		offer(ids) {
			if (!options.managed || !Array.isArray(ids) || !ids.every(validId))
				throw Error("无效任务通知");
			offers = ids;
			wake.ring();
		},
		limit(value) {
			setLimit(parseParallel(value));
			wake.ring();
		},
		snapshot() {
			return { parallel, running: running.size, active, ...desktopActivity() };
		},
		step,
		poll,
		drain: () => Promise.all([...running.values()].map((r) => r.promise)),
		close: () => {
			db.close();
			lock.close();
		},
	};
}
