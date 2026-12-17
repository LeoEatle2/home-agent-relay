import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
	api,
	init,
	open,
	printable,
	seal,
	validId,
	validTopic,
} from "./protocol.mjs";
import { relay } from "./server.mjs";
import {
	makeTask,
	parseParallel,
	publicId,
	senderKey,
	signed,
} from "./sessions.mjs";
import { worker } from "./worker.mjs";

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
		const w = worker(config("home"), join(dir, "home.sqlite"), arg, {
			auto,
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
			while (true) {
				try {
					if (!(await w.poll()) || trustedSender) await sleep(3000);
				} catch (err) {
					console.error(printable(err.message));
					await sleep(10000);
				}
			}
		} finally {
			await w.drain();
			w.close();
		}
	} else if (
		[
			"send",
			"ask",
			"get",
			"wait",
			"new",
			"follow",
			"probe",
			"parallel",
		].includes(command)
	) {
		const c = config("sender");
		let id = arg;
		if (["new", "follow", "probe", "parallel"].includes(command)) {
			id = randomUUID();
			const task = makeTask(command, arg, rest);
			const request = seal(
				c,
				`request/${id}`,
				signed(senderKey(dir), id, task),
			);
			console.error("消息 ID", id);
			await api(c, `/jobs/${id}`, { request });
			if (command !== "probe" && command !== "parallel") return console.log(id);
		} else if (command === "send" || command === "ask") {
			const message = rest.length ? rest.join(" ") : readFileSync(0, "utf8");
			if (!validTopic(arg) || !message.trim()) throw Error("请指定话题和消息");
			id = randomUUID();
			const request = seal(c, `request/${id}`, {
				topic: arg,
				message,
				created: Date.now(),
			});
			console.error("消息 ID", id);
			await api(c, `/jobs/${id}`, { request });
			if (command === "send") return console.log(id);
		}
		if (!validId(id)) throw Error("请指定消息 ID");
		const until = Date.now() + 300000;
		do {
			const { status, result } = await api(c, `/jobs/${id}`);
			if (result) {
				const reply = open(c, `result/${id}`, result);
				if (reply.session)
					console.error(printable(JSON.stringify(reply.session)));
				console.log(printable(reply.text));
				if (!reply.ok) process.exitCode = 2;
				return;
			}
			if (command === "get") return console.log(status);
			await sleep(1500);
		} while (Date.now() < until);
		throw Error(`等待超时，任务未取消。继续查询：node relay.mjs wait ${id}`);
	} else {
		throw Error(
			"用法：node relay.mjs init URL | server | worker DIR [--auto-read | --write | --trust-full PUBKEY [--parallel N|unlimited]] | sender-key | probe | parallel N|unlimited | new TOPIC [--agent codex|kimi|claude|antigravity|qoder] [--model NAME] [--effort LEVEL | --persistent] [--access read|write|full|native] [TEXT] | follow TOPIC [TEXT] | send/ask TOPIC [TEXT] | get/wait ID",
		);
	}
}
main().catch((err) => {
	console.error(printable(err.message));
	process.exitCode = 1;
});
