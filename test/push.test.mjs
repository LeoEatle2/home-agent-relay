import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
	copyFileSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { api, init, open, seal, subscribe, waitResult } from "../protocol.mjs";
import { relay } from "../server.mjs";
import { makeTask, publicId, senderKey, signed } from "../sessions.mjs";
import { bundle, modules, validate } from "../updates.mjs";
import { worker } from "../worker.mjs";

async function until(fn, timeout = 15000) {
	const end = Date.now() + timeout;
	while (!fn()) {
		if (Date.now() > end) throw Error(`Timed out ${fn.toString()}`);
		await sleep(30);
	}
}

async function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), "home-stream-"));
	const conf = join(dir, "private");
	init(conf, "http://127.0.0.1");
	const read = (role) => JSON.parse(readFileSync(join(conf, `${role}.json`)));
	const server = relay(read("server"), ":memory:");
	let scans = 0,
		workerStream;
	server.on("request", (req) => {
		if (req.url === "/pending") scans++;
		if (req.url === "/events") workerStream = req.socket;
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const url = `http://127.0.0.1:${server.address().port}`;
	const s = { ...read("sender"), url },
		h = { ...read("home"), url };
	writeFileSync(join(conf, "home.json"), JSON.stringify(h));
	const key = senderKey(conf, true),
		pub = publicId(key);
	async function submit(action, topic, params = []) {
		const id = randomUUID();
		await api(s, `/jobs/${id}`, {
			request: seal(
				s,
				`request/${id}`,
				signed(key, id, makeTask(action, topic, params)),
			),
		});
		return id;
	}
	async function result(id) {
		const { result } = await waitResult(s, id, AbortSignal.timeout(20000));
		return open(s, `result/${id}`, result);
	}
	const cleanup = [];
	t.after(async () => {
		for (const f of cleanup) await f();
		server.closeAllConnections();
		server.close();
		rmSync(dir, { force: true, recursive: true, maxRetries: 5 });
	});
	return {
		dir,
		conf,
		h,
		s,
		key,
		pub,
		submit,
		result,
		server,
		cleanup,
		disconnect: () => workerStream.destroy(),
		scans: () => scans,
	};
}

test(
	"SSE role checks, no idle polling, reconnect and ordered follow",
	{ timeout: 45000 },
	async (t) => {
		const f = await fixture(t);
		const stop = new AbortController();
		await assert.rejects(
			subscribe(f.s, "/events", stop.signal, () => {}),
			/403/,
		);
		await assert.rejects(
			subscribe(f.h, `/events/${randomUUID()}`, stop.signal, () => {}),
			/403/,
		);
		const first = await f.submit("chat", "one", ["foo"]);
		const gate = Promise.withResolvers();
		const w = worker(f.h, join(f.dir, "w.sqlite"), f.dir, {
			auto: true,
			trustedSender: f.pub,
			run: async (x) => {
				x.remember(x.thread ?? randomUUID());
				if (!x.thread) await gate.promise;
				return x.message;
			},
		});
		const loop = w.watch(stop.signal);
		f.cleanup.push(async () => {
			stop.abort();
			gate.resolve();
			await loop;
			await w.drain();
			w.close();
		});
		await until(() => f.scans() > 0);
		const waiting = f.result(first);
		const second = await f.submit("chat", "one", ["bar"]);
		await until(() => f.scans() >= 2);
		assert.equal((await api(f.s, `/jobs/${second}`)).status, "queued");
		gate.resolve();
		const a = await waiting,
			b = await f.result(second);
		assert.equal(a.session.thread, b.session.thread);
		assert.equal(b.text, "bar");
		await sleep(250);
		const before = f.scans();
		await sleep(3200);
		assert.equal(f.scans(), before);
		f.disconnect();
		const probe = await f.submit("parallel", "unlimited", []);
		assert.ok((await f.result(probe)).ok);
		assert.ok(f.scans() > before);
	},
);

test("release validation uses gzipped bundles and refuses forged, tampered, expired or downgraded packages", async (t) => {
	const f = await fixture(t);
	const release = bundle(".", "a".repeat(40), f.key);
	// Gzipped bundle should be compact (well below 256 KiB limit)
	assert.ok(Buffer.byteLength(JSON.stringify(release)) < 64 * 1024);
	assert.ok(validate(release, f.pub));
	assert.throws(() =>
		validate({ ...release, body: `${release.body} ` }, f.pub),
	);
	assert.throws(() => validate({ ...release, seq: release.seq + 1 }, f.pub));
	assert.throws(() => validate(release, f.pub, { floor: release.seq }));
	assert.throws(() =>
		validate(release, f.pub, { now: Date.now() + 31 * 86400000 }),
	);
	await assert.rejects(api(f.h, "/release", release), /403/);
	await api(f.s, "/release", release);
	await assert.rejects(api(f.s, "/release", release), /409/);
});

test(
	"Supervisor ps, live logs, and cancel operate independently while a CLI task is running",
	{ timeout: 60000 },
	async (t) => {
		const f = await fixture(t);
		const started = join(f.dir, "started");
		const bin = join(f.dir, "slow-cli.mjs");
		writeFileSync(
			bin,
			`
 import {writeFileSync} from "node:fs";
 import {randomUUID} from "node:crypto";
 if(process.argv.includes("--version")){console.log("0.178.0");process.exit()}
 console.log(JSON.stringify({type:"thread.started",thread_id:randomUUID()}));
 console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"rendering frame 42/768"}}));
 writeFileSync(${JSON.stringify(started)},"1");
 setInterval(()=>{}, 1000);
 `,
		);
		const child = spawn(
			process.execPath,
			[resolve("relay.mjs"), "worker", f.dir, "--trust-full", f.pub],
			{
				env: {
					...process.env,
					HOME_AGENT_UPDATES: "1",
					RELAY_DIR: f.conf,
					CODEX_BIN: bin,
					HOME_AGENT_SHOW: "off",
				},
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		let log = "";
		for (const stream of [child.stdout, child.stderr])
			stream.on("data", (d) => {
				log += d;
			});
		f.cleanup.push(async () => {
			if (child.exitCode === null) {
				const exited = once(child, "close");
				child.kill();
				await exited;
			}
			if (t.passed === false) console.log(log);
		});
		await until(() => log.includes("Active worker bootstrap"));
		const jobId = await f.submit("new", "butterfly", ["render 4k"]);
		await until(() => existsSync(started));
		// Give log flush a brief moment
		await sleep(150);
		const psOut = (await f.result(await f.submit("ps"))).text;
		assert.match(psOut, /\[running\].*topic=butterfly/);
		assert.ok(psOut.includes(`id=${jobId}`));
		assert.match(psOut, /pid=\d+/);

		const logsOut = (await f.result(await f.submit("logs", "butterfly", ["--tail", "20"]))).text;
		assert.ok(logsOut.includes("rendering frame 42/768"));
		assert.ok(logsOut.includes(`job=${jobId}`));

		const cancelRes = await f.result(await f.submit("cancel", "butterfly"));
		assert.equal(cancelRes.ok, true);
		assert.match(cancelRes.text, /已发送取消指令/);

		const finalJob = await f.result(jobId);
		assert.equal(finalJob.ok, false);
		assert.equal(finalJob.cancelled, true);
		assert.match(finalJob.text, /取消/);

		const psAfter = (await f.result(await f.submit("ps"))).text;
		assert.match(psAfter, /\[cancelled\].*topic=butterfly/);
	},
);

test(
	"signed live update does not block new tasks during long work, swaps when idle, and rolls back broken builds",
	{ timeout: 80000 },
	async (t) => {
		const f = await fixture(t);
		const marker = join(f.dir, "running"),
			done = join(f.dir, "done");
		const bin = join(f.dir, "fixture.mjs");
		writeFileSync(
			bin,
			`
 import {existsSync,readFileSync,writeFileSync} from "node:fs";
 import {randomUUID} from "node:crypto";
 if(process.argv.includes("--version")){console.log("1.0.0");process.exit()}
 const prompt = readFileSync(0, "utf8");
 console.log(JSON.stringify({type:"thread.started",thread_id:randomUUID()}));
 if(prompt.includes("long")){
   writeFileSync(${JSON.stringify(marker)},"1");
   while(!existsSync(${JSON.stringify(done)}))await new Promise(r=>setTimeout(r,50));
 }
 console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"ok:"+prompt}}));
 console.log(JSON.stringify({type:"turn.completed"}));
 `,
		);
		const child = spawn(
			process.execPath,
			[resolve("relay.mjs"), "worker", f.dir, "--trust-full", f.pub],
			{
				env: {
					...process.env,
					HOME_AGENT_UPDATES: "1",
					RELAY_DIR: f.conf,
					CODEX_BIN: bin,
					HOME_AGENT_KIMI_BIN: bin,
					HOME_AGENT_SHOW: "off",
				},
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		let log = "";
		for (const stream of [child.stdout, child.stderr])
			stream.on("data", (d) => {
				log += d;
			});
		f.cleanup.push(async () => {
			writeFileSync(done, "ok");
			if (child.exitCode === null) {
				const exited = once(child, "close");
				child.kill();
				await exited;
			}
			if (t.passed === false) console.log(log);
		});
		await until(() => log.includes("Active worker bootstrap"));
		const longId = await f.submit("new", "busy", ["long"]);
		await until(() => existsSync(marker));
		const build = "a".repeat(40);
		await api(f.s, "/release", bundle(".", build, f.key));
		await until(() => log.includes("Verified release"));
		assert.ok(!log.includes(`Active worker ${build}`));
		// While long task is still running & build is queued for idle window,
		// unrelated short tasks MUST still be accepted and complete!
		const quickId = await f.submit("new", "quick", ["fast"]);
		assert.equal((await f.result(quickId)).text, "ok:fast");
		assert.ok(!log.includes(`Active worker ${build}`));
		// Now finish long task -> Supervisor swaps immediately once idle
		writeFileSync(done, "ok");
		assert.equal((await f.result(longId)).text, "ok:long");
		await until(() => log.includes(`Active worker ${build}`));
		// Broken release rolls back cleanly
		for (const name of modules) copyFileSync(name, join(f.dir, name));
		writeFileSync(join(f.dir, "relay.mjs"), "process.exit(1)");
		await api(f.s, "/release", bundle(f.dir, "b".repeat(40), f.key));
		await until(() => log.includes("reverting"));
		await until(() => log.split(`Active worker ${build}`).length === 3);
		const probe = await f.result(await f.submit("probe"));
		assert.ok(probe.text.includes("v5 cli-only"));
		assert.ok(probe.text.includes(`build=${build}`));
		assert.ok(probe.text.includes("events=sse"));
	},
);

test(
	"supervisor owns one stream across restart, hung child and update",
	{ timeout: 90000 },
	async (t) => {
		const f = await fixture(t);
		let subscriptions = 0;
		f.server.on("request", (req) => {
			if (req.url === "/events") subscriptions++;
		});
		const child = spawn(
			process.execPath,
			[resolve("relay.mjs"), "worker", f.dir, "--trust-full", f.pub],
			{
				env: {
					...process.env,
					HOME_AGENT_UPDATES: "1",
					RELAY_DIR: f.conf,
					HOME_AGENT_SHOW: "off",
				},
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		let log = "";
		for (const stream of [child.stdout, child.stderr])
			stream.on("data", (d) => {
				log += d;
			});
		f.cleanup.push(async () => {
			if (child.exitCode === null) {
				const exited = once(child, "close");
				child.kill();
				await exited;
			}
			if (t.passed === false) console.log(log);
		});
		const command = async (action, topic) =>
			(await f.result(await f.submit(action, topic, []))).text;
		await until(() => log.includes("Active worker bootstrap"));
		const first = await command("status");
		assert.match(
			first,
			new RegExp(`supervisor=${child.pid}; events=sse; owner=supervisor`),
		);
		assert.match(first, /worker=ready/);
		await command("parallel", "2");
		assert.match(await command("restart"), /restart requested/);
		await until(() => log.split("Active worker bootstrap").length === 3);
		const second = await command("status");
		assert.notEqual(second.match(/pid=(\d+)/)[1], first.match(/pid=(\d+)/)[1]);
		assert.match(second, /parallel=2/);
		for (const name of modules) copyFileSync(name, join(f.dir, name));
		writeFileSync(
			join(f.dir, "relay.mjs"),
			`
 process.send({type:"ready",running:0,active:0},()=>{
   Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,24000)
 });
 process.on("message",()=>{})
 `,
		);
		const frozen = "d".repeat(40),
			next = "e".repeat(40);
		await api(f.s, "/release", bundle(f.dir, frozen, f.key));
		await until(() => log.includes(`Active worker ${frozen}`));
		await sleep(8400);
		const status = await command("status");
		assert.match(status, /worker=unresponsive/);
		assert.ok(status.includes(frozen));
		await api(f.s, "/release", bundle(".", next, f.key));
		await until(() => log.includes(`Verified release ${next}`));
		assert.ok((await command("status")).includes(`pendingBuild=${next}`));
		await until(() => log.includes(`Active worker ${next}`), 30000);
		const healthy = await command("status");
		assert.match(healthy, /worker=ready/);
		assert.ok(healthy.includes(next));
		assert.equal(subscriptions, 1);
	},
);
