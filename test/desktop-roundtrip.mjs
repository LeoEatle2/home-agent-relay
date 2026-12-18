// Explicit live test on the Windows host. No worker or production queue access.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { codexThread, desktopAgents, runDesktop } from "../desktop.mjs";
import { settings } from "../sessions.mjs";

const [agent = "codex", effort = "persistent"] = process.argv.slice(2);
assert.ok((await desktopAgents()).includes(agent), "Client window unavailable");
const profile = settings(agent === "codex" ? { effort } : { agent });
const marker = randomBytes(8).toString("hex");
const topic = `desktop-check-${randomBytes(5).toString("hex")}`;
const dir = join(homedir(), "HomeCodexTasks", topic);
mkdirSync(dir, { mode: 0o700 });
const cwd = realpathSync(dir);
let thread;
async function send(message) {
	const jobId = randomUUID();
	console.log(thread ? "follow" : "new", topic, jobId);
	const answer = await runDesktop({
		topic,
		cwd,
		thread,
		profile,
		message,
		jobId,
		remember(id) {
			if (thread) assert.equal(id, thread);
			thread = id;
			console.log("submitted", id);
		},
	});
	console.log("answer received", answer.length);
	return answer.trim();
}
const first = await send(
	`测试，请勿使用工具或接触其他任务。记住随机口令 ${marker}。按末尾要求加上首尾标记，两行标记中间只回复 OK。`,
);
assert.equal(first, "OK");
const original = agent === "codex" ? codexThread(thread) : undefined;
console.log("first turn OK; desktop ID", original ?? "UI only");
const next = await send(
	"测试，禁止调用工具。请按末尾要求加上首尾标记，两行标记之间只回复上一轮的随机口令。",
);
assert.ok(
	next === marker,
	"The second answer did not match the first turn's token",
);
if (original) assert.equal(codexThread(thread), original);
console.log("PASS: same conversation, token recalled");
