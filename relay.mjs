import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import {
	api,
	init,
	open,
	printable,
	seal,
	validId,
	waitResult,
} from "./protocol.mjs";
import { relay } from "./server.mjs";
import {
	controlActions,
	makeTask,
	parseParallel,
	publicId,
	senderKey,
	signed,
} from "./sessions.mjs";

const [command, arg, ...rest] = process.argv.slice(2);
const dir = resolve(process.env.RELAY_DIR || "private");
const config = (role) =>
	JSON.parse(
		readFileSync(
			join(
				(role === "server" && process.env.CREDENTIALS_DIRECTORY) || dir,
				`${role}.json`,
			),
			"utf8",
		),
	);

const submitCommands = new Set([
	"run",
	"chat",
	"new",
	"follow",
	...controlActions,
]);

async function main() {
	if (command === "sender-key") {
		console.log(publicId(senderKey(dir, true)));
	} else if (command === "init") {
		init(dir, arg);
		console.log("配置已生成，请单独分发：", dir);
	} else if (command === "server") {
		const tls =
			process.env.RELAY_TLS === "1"
				? {
						key: readFileSync(
							join(process.env.CREDENTIALS_DIRECTORY, "tls.key"),
						),
						cert: readFileSync(
							join(process.env.CREDENTIALS_DIRECTORY, "tls.crt"),
						),
					}
				: undefined;
		const server = relay(config("server"), join(dir, "queue.sqlite"), tls);
		server.listen(
			Number(process.env.PORT || (tls ? 443 : 8787)),
			tls ? "0.0.0.0" : "127.0.0.1",
			() => console.log("中转服务已启动", server.address()),
		);
	} else if (command === "worker") {
		const concurrency = rest.indexOf("--parallel");
		let parallel;
		if (concurrency !== -1) {
			parallel = parseParallel(rest.splice(concurrency, 2)[1]);
			if (!rest.includes("--trust-full"))
				throw Error("--parallel 需要 --trust-full");
		}
		const pos = rest.indexOf("--trust-full");
		let trustedSender;
		if (pos !== -1) {
			trustedSender = rest.splice(pos, 2)[1];
			if (!trustedSender || rest.some((v) => v !== "--once"))
				throw Error("请单独使用 --trust-full MAC公钥");
		}
		if (
			!arg ||
			rest.some((x) => !["--once", "--auto-read", "--write"].includes(x))
		)
			throw Error("请指定工作目录和有效选项");
		const auto = !!trustedSender || rest.includes("--auto-read");
		if (!auto && !process.stdin.isTTY) throw Error("逐条确认需要交互终端");
		const managed = Boolean(
			process.send && process.env.HOME_AGENT_MANAGED === "1",
		);
		if (
			trustedSender &&
			process.env.HOME_AGENT_UPDATES === "1" &&
			!managed &&
			!rest.includes("--once")
		) {
			const { supervise } = await import("./updates.mjs");
			return supervise(
				config("home"),
				dir,
				trustedSender,
				process.argv.slice(2),
				parallel,
			);
		}
		const { worker } = await import("./worker.mjs");
		const w = worker(config("home"), join(dir, "home.sqlite"), arg, {
			auto,
			events: !rest.includes("--once"),
			managed,
			completed: (id, stats) => {
				if (managed && process.connected)
					process.send({ type: "done", id, ...stats });
			},
			write: rest.includes("--write"),
			trustedSender,
			parallel,
		});
		console.log(
			"工作端已启动",
			resolve(arg),
			trustedSender
				? `授权签名 Mac 请求完全访问：${trustedSender}`
				: auto
					? "自动只读"
					: "逐条确认",
		);
		try {
			if (rest.includes("--once")) return await w.step();
			const stop = new AbortController();
			if (managed) {
				if (process.env.HOME_AGENT_IPC !== "2")
					throw Error("需要新版 Supervisor 启动器");
				const drain = () => stop.abort();
				const report = () => {
					if (process.connected)
						process.send({ type: "heartbeat", ...w.snapshot() });
				};
				process.once("disconnect", drain);
				process.on("message", (msg) => {
					if (msg === "drain") drain();
					if (!stop.signal.aborted && msg?.type === "jobs") w.offer(msg.ids);
					if (!stop.signal.aborted && msg?.type === "limit") w.limit(msg.limit);
					if (msg?.type === "cancel" && typeof msg.target === "string")
						w.cancel(msg.target);
					if (msg === "ping") report();
				});
				const heartbeat = setInterval(report, 2000);
				try {
					process.send({ type: "ready", ...w.snapshot() });
					await w.watch(stop.signal);
				} finally {
					await w.drain();
					clearInterval(heartbeat);
					if (process.connected) process.disconnect();
				}
			} else await w.watch(stop.signal);
		} finally {
			await w.drain();
			w.close();
		}
	} else if (
		["send", "ask", "get", "wait"].includes(command) ||
		submitCommands.has(command)
	) {
		const c = config("sender");
		let id = arg;
		if (submitCommands.has(command)) {
			id = randomUUID();
			const task =
				command === "run"
					? makeTask("new", `task-${id.slice(0, 8)}`, process.argv.slice(3))
					: makeTask(command, arg, rest);
			const request = seal(
				c,
				`request/${id}`,
				signed(senderKey(dir), id, task),
			);
			console.error("消息 ID", id);
			await api(c, `/jobs/${id}`, { request });
			if (!controlActions.has(command)) return console.log(id);
		} else if (command === "send" || command === "ask") {
			throw Error("旧版 send/ask 已停用，请使用签名 chat 或 run");
		}
		if (!validId(id)) throw Error("请指定消息 ID");
		const { status, result } =
			command === "get"
				? await api(c, `/jobs/${id}`)
				: await waitResult(c, id, AbortSignal.timeout(300000));
		if (!result) return console.log(status);
		const reply = open(c, `result/${id}`, result);
		if (reply.session) console.error(printable(JSON.stringify(reply.session)));
		console.log(printable(reply.text));
		if (!reply.ok) process.exitCode = 2;
	} else {
		throw Error(
			"用法：node relay.mjs init URL | server | worker DIR [--auto-read | --write | --trust-full PUBKEY [--parallel N|unlimited]] | sender-key | status | probe | ps [--limit N] | logs TARGET [--tail N] | cancel TARGET | restart | parallel N|unlimited | run [--agent codex|kimi|claude] [--cwd DIR] [--model MODEL] [--effort LEVEL|--persistent] [--access read|write|full] [TEXT] | chat TOPIC [...] [TEXT] | new TOPIC [...] [TEXT] | follow TOPIC [TEXT] | get/wait ID",
		);
	}
}
main().catch((err) => {
	console.error(printable(err.message));
	process.exitCode = 1;
});
