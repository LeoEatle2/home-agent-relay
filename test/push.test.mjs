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
	async function submit(action, topic, params) {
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
test("release validation refuses forged, tampered, expired or downgraded packages", async (t) => {
	const f = await fixture(t);
	const release = bundle(".", "a".repeat(40), f.key);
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
	"signed live update drains in-flight work and rolls back before new work",
	{ timeout: 80000 },
	async (t) => {
		const f = await fixture(t);
		const marker = join(f.dir, "running"),
			done = join(f.dir, "done");
		const bin = join(f.dir, "fixture.mjs");
		writeFileSync(
			bin,
			`
 import {existsSync,writeFileSync} from "node:fs";
 import {randomUUID} from "node:crypto";
 if(process.argv.includes("--version")){console.log("1.0.0");process.exit()}
 console.log(JSON.stringify({type:"thread.started",thread_id:randomUUID()}));
 writeFileSync(${JSON.stringify(marker)},"1");
 while(!existsSync(${JSON.stringify(done)}))await new Promise(r=>setTimeout(r,50));
 console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"ok"}}));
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
		const id = await f.submit("new", "busy", ["run"]);
		await until(() => existsSync(marker));
		const build = "a".repeat(40);
		await api(f.s, "/release", bundle(".", build, f.key));
		await until(() => log.includes("Verified release"));
		assert.ok(!log.includes(`Active worker ${build}`));
		writeFileSync(done, "ok");
		assert.equal((await f.result(id)).text, "ok");
		await until(() => log.includes(`Active worker ${build}`));
		for (const name of modules) copyFileSync(name, join(f.dir, name));
		writeFileSync(join(f.dir, "relay.mjs"), "process.exit(1)");
		await api(f.s, "/release", bundle(f.dir, "b".repeat(40), f.key));
		await until(() => log.includes("reverting"));
		await until(() => log.split(`Active worker ${build}`).length === 3);
		const probe = await f.result(await f.submit("probe"));
		assert.ok(probe.text.includes(`build=${build}`));
		assert.ok(probe.text.includes("events=sse"));
	},
);

test(
	"one planner resumes while independent children run, respects access, rejects forged plans",
	{ timeout: 30000 },
	async (t) => {
		const f = await fixture(t);
		const master = randomUUID(),
			seen = [],
			block = Promise.withResolvers();
		let thinking = 0;
		const plans = [];
		const plan = async (opts) => {
			assert.equal(opts.sandbox, "read-only");
			assert.equal(opts.thread, plans.length ? master : undefined);
			opts.remember(master);
			assert.equal(++thinking, 1);
			await sleep(30);
			const n = plans.push(opts);
			thinking--;
			if (n === 3) return '{"tasks":["unsafe"],"access":"full"}';
			return JSON.stringify({ tasks: n === 1 ? ["one", "two"] : ["three"] });
		};
		const run = async (opts) => {
			assert.equal(opts.sandbox, "read-only");
			assert.equal(opts.thread, undefined);
			opts.remember(randomUUID());
			seen.push(opts);
			if (opts.message !== "three") await block.promise;
			return "done";
		};
		const start = () =>
			worker(f.h, join(f.dir, "master.sqlite"), f.dir, {
				auto: true,
				trustedSender: f.pub,
				run,
				plan,
			});
		let w = start();
		f.cleanup.push(async () => {
			block.resolve();
			await w.drain();
			w.close();
		});
		const send = () =>
			f.submit("dispatch", `master-${randomUUID()}`, [
				"--access",
				"read",
				"route",
			]);
		const first = await send();
		const second = await send();
		await w.poll();
		await until(() => seen.length === 3);
		const y = await f.result(second);
		assert.ok(y.ok);
		assert.equal(y.session.coordinator, master);
		assert.equal(new Set(seen.map((r) => r.cwd)).size, 3);
		block.resolve();
		await w.drain();
		const x = await f.result(first);
		assert.ok(x.ok);
		assert.equal(x.session.children.length, 2);
		assert.notEqual(x.session.children[0].thread, x.session.children[1].thread);
		w.close();
		w = start();
		const bad = await send();
		await w.step();
		assert.equal((await f.result(bad)).ok, false);
		assert.equal(seen.length, 3);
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
