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
	if (command === "init") {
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
		if (
			!arg ||
			rest.some((x) => !["--once", "--auto-read", "--write"].includes(x))
		)
			throw Error("请指定工作目录和有效选项");
		const auto = rest.includes("--auto-read");
		if (!auto && !process.stdin.isTTY) throw Error("逐条确认需要交互终端");
		const w = worker(config("home"), join(dir, "home.sqlite"), arg, {
			auto,
			write: rest.includes("--write"),
		});
		console.log("工作端已启动", resolve(arg), auto ? "自动只读" : "逐条确认");
		try {
			if (rest.includes("--once")) return await w.step();
			while (true) {
				try {
					if (!(await w.step())) await sleep(3000);
				} catch (err) {
					console.error(printable(err.message));
					await sleep(10000);
				}
			}
		} finally {
			w.close();
		}
	} else if (["send", "ask", "get", "wait"].includes(command)) {
		const c = config("sender");
		let id = arg;
		if (command === "send" || command === "ask") {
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
			"用法：node relay.mjs init URL | server | worker DIR [--auto-read | --write] | send/ask TOPIC [TEXT] | get/wait ID",
		);
	}
}
main().catch((err) => {
	console.error(printable(err.message));
	process.exitCode = 1;
});
