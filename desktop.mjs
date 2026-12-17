import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { validId } from "./protocol.mjs";

// Start an interactive thread without sending a turn. The existing exec
// runner is the only process that ever receives the task or runs a model.
export async function desktopThread([bin, ...args], { cwd, sandbox, profile, topic }) {
	const child = spawn(bin, [...args, "app-server"], {
		cwd,
		shell: false,
		windowsHide: true,
		stdio: ["pipe", "pipe", "ignore"],
		timeout: 30000,
	});
	const closed = new Promise((resolve) => {
		child.once("error", resolve);
		child.once("close", resolve);
	});
	child.stdin.on("error", () => child.kill());
	const lines = createInterface({ input: child.stdout });
	const replies = lines[Symbol.asyncIterator]();
	const send = (packet) => child.stdin.write(JSON.stringify(packet) + "\n");
	let seq = 0;
	async function request(method, params) {
		const id = ++seq;
		send({ id, method, params });
		while (true) {
			const line = await replies.next();
			if (line.done) throw Error("app-server disconnected");
			const packet = JSON.parse(line.value);
			if (packet.id === undefined) continue; // notification
			if (packet.method || packet.id !== id || packet.error || !packet.result)
				throw Error(`app-server failed at ${method}`);
			return packet.result;
		}
	}
	try {
		await request("initialize", {
			clientInfo: { name: "home_codex_relay", version: "2.0.0" },
			capabilities: {},
		});
		send({ method: "initialized" });
		const { thread } = await request("thread/start", {
			cwd,
			sandbox,
			approvalPolicy: "never",
			model: profile?.model,
			ephemeral: false,
		});
		if (!validId(thread?.id)) throw Error("Invalid desktop thread");
		// Naming also persists the empty thread so exec can resume it by ID.
		await request("thread/name/set", { threadId: thread.id, name: `Mac · ${topic}` });
		return thread.id;
	} finally {
		lines.close();
		child.stdin.end();
		const timer = setTimeout(() => child.kill(), 2000);
		await closed;
		clearTimeout(timer);
	}
}
