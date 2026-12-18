import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { api, init, open, origin, seal, secret } from "../protocol.mjs";
import { relay } from "../server.mjs";
import { worker } from "../worker.mjs";

async function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), "home-relay-"));
	const keys = join(dir, "keys");
	init(keys, "http://127.0.0.1");
	const read = (k) => JSON.parse(readFileSync(join(keys, `${k}.json`)));
	const server = relay(read("server"), join(dir, "relay.sqlite"));
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const url = `http://127.0.0.1:${server.address().port}`;
	const s = { ...read("sender"), url },
		h = { ...read("home"), url };
	const file = join(dir, "local.sqlite");
	let w;
	t.after(async () => {
		w?.close();
		const closed = once(server, "close");
		server.close();
		await closed;
		rmSync(dir, { recursive: true, force: true });
	});
	function start(options = {}) {
		w?.close();
		w = worker(h, file, dir, { auto: true, ...options });
		return w;
	}
	async function enqueue(topic, message, created = Date.now()) {
		const id = randomUUID();
		const request = seal(s, `request/${id}`, { topic, message, created });
		await api(s, `/jobs/${id}`, { request });
		return id;
	}
	async function result(id) {
		const { result } = await api(s, `/jobs/${id}`);
		return open(s, `result/${id}`, result);
	}
	return { dir, s, h, file, start, enqueue, result };
}

test("HTTPS and role separation, binding to message id and direction", async (t) => {
	const { s, h, enqueue } = await fixture(t);
	assert.throws(() => origin("http://example.org"));
	assert.throws(() => origin("https://example.org/admin"));
	await assert.rejects(api({ ...h, token: secret() }, "/next"), /401/);
	await assert.rejects(api(s, "/next"), /404/);
	const id = await enqueue("VJ", "这是机密正文");
	const path = `/jobs/${id}`;
	await assert.rejects(api(h, path), /403/);
	const job = await api(h, "/next");
	assert(!job.request.includes("这是机密正文"));
	assert.throws(() => open(h, `result/${id}`, job.request));
	assert.throws(() => open(h, `request/${randomUUID()}`, job.request));
	const tampered = Buffer.from(job.request, "base64url");
	tampered[30] ^= 1;
	assert.throws(() => open(h, `request/${id}`, tampered.toString("base64url")));
	await api(s, path, { request: job.request });
	await assert.rejects(api(s, path, { request: `${job.request}x` }), /409/);
	const claim = secret();
	await api(h, path, { claim });
	await assert.rejects(api(h, path, { claim: secret() }), /409/);
	assert.equal((await api(s, path)).status, "claimed");
});

test("offline FIFO, distinct threads, restart, and only one worker", async (t) => {
	const { h, dir, file, start, enqueue, result } = await fixture(t);
	const ids = [
		await enqueue("VJ", "一"),
		await enqueue("日常", "二"),
		await enqueue("VJ", "三"),
	];
	const threads = [];
	const run = async ({ thread, remember, message }) => {
		const id = thread || randomUUID();
		threads.push(id);
		remember(id);
		return `收到${message}`;
	};
	for (const id of ids) {
		const w = start({ run });
		assert.throws(() => worker(h, file, dir), /已运行/);
		assert.equal(await w.step(), true);
		assert.equal((await result(id)).ok, true);
	}
	assert.equal(await start({ run }).step(), false);
	assert.equal((await result(ids[2])).text, "收到三");
	assert.equal(threads[0], threads[2]);
	assert.notEqual(threads[0], threads[1]);
});

test("no execution on refusal, expiry or tamper; writes require approval", async (t) => {
	const { s, start, enqueue, result } = await fixture(t);
	assert.throws(() => start({ write: true }), /逐条/);
	const ids = [
		await enqueue("x", "拒绝"),
		await enqueue("x", "过期", Date.now() - 86500000),
		randomUUID(),
	];
	await api(s, `/jobs/${ids[2]}`, { request: secret() });
	let count = 0;
	const w = start({
		auto: false,
		approve: async () => false,
		run: async () => {
			count++;
		},
	});
	for (const id of ids) {
		await w.step();
		assert.equal((await result(id)).ok, false);
	}
	assert.equal(count, 0);
});

test("interrupted execution is not repeated and cached answers can be sent again", async (t) => {
	const { file, h, start, enqueue, result } = await fixture(t);
	const id = await enqueue("test", "danger");
	const id2 = await enqueue("test", "retry");
	const claim = secret();
	start();
	const db = new DatabaseSync(file);
	const cached = seal(h, `result/${id2}`, { ok: true, text: "cached" });
	const insert = db.prepare("INSERT INTO receipts VALUES(?,?,1,?)");
	insert.run(id, claim, null);
	insert.run(id2, secret(), cached);
	db.close();
	await api(h, `/jobs/${id}`, { claim });
	let count = 0;
	const w = start({
		run: async () => {
			count++;
		},
	});
	await w.step();
	await w.step();
	assert.match((await result(id)).text, /中断/);
	assert.equal((await result(id2)).text, "cached");
	assert.equal(count, 0);
});

import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import {
	makeTask,
	publicId,
	settings,
	signed,
	trust,
	verified,
} from "../sessions.mjs";

test("only signed requests from the selected Mac can create or resume a full session", async (t) => {
	const { s, start, result, enqueue, file } = await fixture(t);
	const key = generateKeyPairSync("ed25519").privateKey;
	const other = generateKeyPairSync("ed25519").privateKey;
	const trustedSender = publicId(key);
	const calls = [];
	const run = async (opts) => {
		calls.push(opts);
		opts.remember(opts.thread || randomUUID());
		return "done";
	};
	async function processTask(task, options = {}, signer = key) {
		const id = randomUUID();
		const envelope = signed(signer, id, task);
		const request = seal(s, `request/${id}`, envelope);
		await api(s, `/jobs/${id}`, { request });
		await start({ run, trustedSender, ...options }).step();
		return result(id);
	}
	const fresh = makeTask("new", "蝴蝶", ["make it"]);
	const next = makeTask("follow", "蝴蝶", ["continue"]);
	const v1db = new DatabaseSync(file);
	v1db.exec(
		"CREATE TABLE topics (topic TEXT PRIMARY KEY, thread TEXT, cwd TEXT, sandbox TEXT)",
	);
	v1db.close();
	assert.equal(
		(await processTask(fresh, { trustedSender: undefined })).ok,
		false,
	);
	assert.equal((await processTask(fresh, {}, other)).ok, false);
	const created = await processTask(fresh);
	assert.equal(created.ok, true);
	assert.deepEqual(calls[0].profile, {
		model: "gpt-6.3-astra",
		access: "full",
		effort: "persistent",
	});
	assert.equal(calls[0].sandbox, "danger-full-access");
	assert.equal(calls[0].thread, undefined);
	assert.equal((await processTask(fresh)).ok, false);
	assert.equal((await processTask(next, {}, other)).ok, false);
	const legacy = await enqueue("蝴蝶", "unsigned");
	await start({ run, trustedSender }).step();
	assert.equal((await result(legacy)).ok, false);
	assert.equal(
		(await processTask({ ...next, profile: fresh.profile })).ok,
		false,
	);
	assert.equal(
		(await processTask(next, { trustedSender: publicId(other) }, other)).ok,
		false,
	);
	assert.equal((await processTask({ ...next, created: 0 })).ok, false);
	assert.equal(calls.length, 1);
	const resumed = await processTask(next);
	assert.deepEqual(created.session, resumed.session);
	assert.equal(resumed.session.thread, calls[1].thread);
	assert.equal(calls[0].cwd, calls[1].cwd);
	assert.deepEqual(calls[0].profile, calls[1].profile);
	const b = await processTask(
		makeTask("new", "beta", [
			"--access",
			"write",
			"--effort",
			"high",
			"--model",
			"gpt-6.2-astra",
			"generate",
		]),
	);
	assert.equal(b.session.model, "gpt-6.2-astra");
	assert.notEqual(b.session.thread, created.session.thread);
	assert.notEqual(b.session.cwd, created.session.cwd);
	assert.equal(calls[2].sandbox, "workspace-write");
});

test("bound signatures, model argument validation and explicit access", () => {
	const key = generateKeyPairSync("ed25519").privateKey;
	const pub = trust(publicId(key));
	const id = randomUUID();
	const task = makeTask(
		"new",
		"topic",
		["--access", "read", "--persistent"],
		() => "hello",
	);
	const env = signed(key, id, task);
	assert.equal(verified(pub, id, env).profile.access, "read");
	assert.throws(() => verified(pub, randomUUID(), env));
	assert.throws(() =>
		verified(pub, id, { ...env, body: env.body.replace('"read"', '"full"') }),
	);
	assert.throws(() =>
		makeTask("new", "topic", ["--persistent", "--effort", "high", "task"]),
	);
	assert.throws(() =>
		makeTask("follow", "topic", ["--access", "full", "task"]),
	);
	assert.throws(() => settings({ model: "--config" }));
	assert.throws(() => settings({ effort: "persistent; run command" }));
	assert.throws(() => settings({ access: "unknown" }));
});

import {
	AgentFailure,
	desktopActivity,
	openCodexThread,
	runDesktop,
} from "../desktop.mjs";

test("desktop v3 cannot be downgraded to an exec envelope", () => {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	for (const action of ["new", "follow"]) {
		const id = randomUUID();
		const env = signed(
			privateKey,
			id,
			makeTask(action, "demo", ["--desktop", "test"]),
		);
		assert.equal(env.v, 3);
		assert.throws(() => verified(publicKey, id, { ...env, v: 2 }));
		assert.equal(verified(publicKey, id, env).action, action);
	}
});

test("desktop clients bind new and follow to one topic, reject mismatches and never invoke a CLI", async (t) => {
	const { s, start, result } = await fixture(t);
	const key = generateKeyPairSync("ed25519").privateKey;
	for (const agent of ["kimi", "claude", "antigravity", "qoder", "codex"]) {
		const seen = [];
		const driver = async (req) => {
			seen.push(req);
			assert.equal(req.agent, agent);
			const { id, jobId } = req;
			return { id, jobId, submitted: true, text: "OK" };
		};
		const submit = async (action) => {
			const jobId = randomUUID();
			const task = makeTask(
				action,
				agent,
				action === "new" ? ["--desktop", "--agent", agent, "Test"] : ["again"],
			);
			await api(s, `/jobs/${jobId}`, {
				request: seal(s, `request/${jobId}`, signed(key, jobId, task)),
			});
			await start({
				trustedSender: publicId(key),
				run: (opts) => runDesktop(opts, driver),
			}).step();
			return result(jobId);
		};
		const first = await submit("new");
		assert.equal(first.text, "OK");
		assert.equal(first.session.transport, "desktop");
		const next = await submit("follow");
		assert.deepEqual(first.session, next.session);
		assert.deepEqual(
			seen.map((r) => r.action),
			["new", "result", "follow", "result"],
		);
		assert.equal(seen[0].id, seen[2].id);
		assert.equal(seen[2].message, "again");
		assert.equal(seen[1].message, undefined);
	}
	const opts = {
		profile: settings(),
		jobId: randomUUID(),
		message: "test",
		remember: () => assert.fail("wrong thread"),
	};
	await assert.rejects(
		runDesktop(opts, async (req) => ({
			...req,
			id: randomUUID(),
			submitted: true,
		})),
		AgentFailure,
	);
	await assert.rejects(
		runDesktop({ ...opts, profile: settings({ access: "read" }) }, async () =>
			assert.fail(),
		),
		AgentFailure,
	);
});

test("a CLI-era topic is never resumed on a desktop by guessing", async (t) => {
	const { s, file, start, result } = await fixture(t);
	const key = generateKeyPairSync("ed25519").privateKey;
	const trustedSender = publicId(key);
	const w = start({ trustedSender, run: () => assert.fail("legacy dispatch") });
	const db = new DatabaseSync(file);
	db.prepare("INSERT INTO topics VALUES(?,?,?,?,?)").run(
		"old",
		randomUUID(),
		"noop",
		"danger-full-access",
		JSON.stringify({ profile: settings(), owner: trustedSender }),
	);
	db.close();
	const id = randomUUID();
	await api(s, `/jobs/${id}`, {
		request: seal(
			s,
			`request/${id}`,
			signed(key, id, makeTask("follow", "old", ["again"])),
		),
	});
	await w.step();
	assert.match((await result(id)).text, /旧版话题/);
});

import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";

test("v4 probe and explicit desktop task do not start CLI inference", async (t) => {
	const { s, h, dir } = await fixture(t);
	const relayPath = resolve("relay.mjs");
	const env = {
		...process.env,
		RELAY_DIR: join(dir, "keys"),
		CODEX_BIN: join(dir, "fixture cli.mjs"),
	};
	const cli = (...args) =>
		promisify(execFile)(process.execPath, [relayPath, ...args], {
			env,
			cwd: dir,
			timeout: 12000,
		});
	writeFileSync(
		env.CODEX_BIN,
		"if(process.argv[2]==='--version')console.log('codex-cli 0.178.0');else throw Error('CLI must not run')",
	);
	for (const [role, config] of Object.entries({ sender: s, home: h }))
		writeFileSync(join(env.RELAY_DIR, `${role}.json`), JSON.stringify(config));
	const pub = (await cli("sender-key")).stdout.trim();
	assert.equal((await cli("sender-key")).stdout.trim(), pub);
	const step = () => cli("worker", dir, "--trust-full", pub, "--once");
	const probe = cli("probe");
	for (let i = 0; i < 100; i++) {
		if (await api(h, "/next")) break;
		await new Promise((r) => setTimeout(r, 40));
	}
	await step();
	assert.match((await probe).stdout, /v4 hybrid.*codex@0.178.0/);
	const id = (
		await cli("new", "VJ", "--desktop", "--access", "read", "test")
	).stdout.trim();
	await step();
	await assert.rejects(
		cli("get", id),
		(err) => err.code === 2 && err.stdout.includes("完全访问"),
	);
	await assert.rejects(cli("ask", "VJ", "test"), /旧版/);
});

test(
	"Windows full-access launcher preserves pairing location and uses the pinned public key",
	{ skip: process.platform !== "win32" },
	async (t) => {
		const root = mkdtempSync(join(tmpdir(), "relay launcher "));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const local = join(root, "HomeCodexRelay");
		const client = join(local, "client-v2");
		mkdirSync(client, { recursive: true });
		const key = publicId(generateKeyPairSync("ed25519").privateKey);
		const template = readFileSync("windows/Start-Full.cmd.in", "utf8").replace(
			"__PUBLIC_KEY__",
			key,
		);
		writeFileSync(
			join(client, "Start-Full.cmd"),
			template.replace(/\r?\n/g, "\r\n"),
		);
		writeFileSync(join(local, "home.json"), "{}");
		writeFileSync(join(client, "check.mjs"), "console.log('preflight')");
		writeFileSync(
			join(client, "relay.mjs"),
			`
  import {writeFileSync} from "node:fs"
  writeFileSync("launched.json",JSON.stringify([process.env.RELAY_DIR,...process.argv.slice(2)]))
 `,
		);
		const env = { ...process.env, LOCALAPPDATA: root, USERPROFILE: root };
		const child = promisify(execFile)(
			process.env.ComSpec || "cmd.exe",
			["/d", "/c", "Start-Full.cmd"],
			{ env, cwd: client, timeout: 15000 },
		);
		child.child.stdin.end("x\\n");
		await child;
		assert.deepEqual(JSON.parse(readFileSync(join(client, "launched.json"))), [
			local,
			"worker",
			join(root, "HomeCodexTasks"),
			"--trust-full",
			key,
		]);
	},
);

test("agent profiles reject unsupported overrides and cannot switch on follow", () => {
	for (const flags of [
		["--agent", "unknown"],
		["--agent", "constructor"],
		["--agent", "kimi", "--persistent"],
		["--agent", "qoder", "--model", "gpt"],
		["--agent", "claude", "--access", "read"],
		["--agent", "antigravity", "--access", "full"],
		["--agent", "codex", "--access", "native"],
	])
		assert.throws(() => makeTask("new", "project", [...flags, "test"]));
	assert.throws(() =>
		makeTask("follow", "project", ["--agent", "kimi", "test"]),
	);
	assert.deepEqual(settings({ agent: "codex" }), settings());
});

test("parallel topics, in-order follow-ups, bounded capacity and independent probes", async (t) => {
	const { h, s, dir, start, result, file } = await fixture(t);
	const privateKey = generateKeyPairSync("ed25519").privateKey;
	const trustedSender = publicId(privateKey);
	const submit = async (action, topic) => {
		const id = randomUUID();
		const task = makeTask(action, topic, ["test"]);
		const request = seal(s, `request/${id}`, signed(privateKey, id, task));
		await api(s, `/jobs/${id}`, { request });
		return id;
	};
	assert.throws(() =>
		worker(h, file, dir, { auto: true, trustedSender, parallel: 0 }),
	);
	assert.throws(() =>
		worker(h, file, dir, { auto: true, trustedSender, parallel: -1 }),
	);
	const first = await submit("new", "render");
	const follow1 = await submit("follow", "render");
	const follow2 = await submit("follow", "render");
	const short = await submit("new", "edit");
	const other = await submit("new", "music");
	const fourth = await submit("new", "preview");
	const probe = await submit("probe");
	const status = async (id) => (await api(s, `/jobs/${id}`)).status;
	await assert.rejects(api(s, "/pending"), /404/);
	await assert.rejects(api(s, `/pending/${first}`), /404/);
	assert.deepEqual(await api(h, "/pending"), [
		first,
		follow1,
		follow2,
		short,
		other,
		fourth,
		probe,
	]);
	const hold = Promise.withResolvers();
	const entered = Promise.withResolvers();
	let count = 0;
	const w = start({
		parallel: 3,
		trustedSender,
		run: async ({ remember, cwd, thread }) => {
			count++;
			remember(thread || randomUUID());
			if (!thread && cwd.endsWith(first)) {
				entered.resolve();
				await hold.promise;
			}
			return "ok";
		},
	});
	const done = async (id) => {
		for (let i = 0; i < 180; i++) {
			if ((await status(id)) === "done") return;
			await new Promise((r) => setTimeout(r, 40));
		}
		assert.fail("Job did not complete");
	};
	try {
		await w.poll();
		await entered.promise;
		await Promise.all([short, other, probe].map(done));
		assert.match((await result(probe)).text, /parallel=3/);
		assert.equal(await status(first), "claimed");
		for (const id of [follow1, follow2, fourth])
			assert.equal(await status(id), "queued");
		await w.poll();
		await done(fourth);
		assert.equal(await status(first), "claimed");
		assert.equal(await status(follow1), "queued");
		assert.equal(count, 4);
	} finally {
		hold.resolve();
		await w.drain();
	}
	await w.poll();
	await w.drain();
	assert.equal(await status(follow2), "queued");
	const session = (await result(first)).session;
	assert.deepEqual((await result(follow1)).session, session);
	await w.poll();
	await w.drain();
	assert.deepEqual((await result(follow2)).session, session);
	assert.equal(count, 6);
	assert.deepEqual(await api(h, "/pending"), []);
	assert.equal(await api(h, `/pending/${first}`), null);
});

test("a failed topic releases capacity, duplicates cannot open a second thread", async (t) => {
	const { s, start, result } = await fixture(t);
	const key = generateKeyPairSync("ed25519").privateKey;
	const submit = async (topic) => {
		const id = randomUUID();
		const request = seal(
			s,
			`request/${id}`,
			signed(key, id, makeTask("new", topic, ["run"])),
		);
		await api(s, `/jobs/${id}`, { request });
		return id;
	};
	const fail = await submit("bad");
	const ok = await submit("good");
	const dupe = await submit("good");
	let calls = 0;
	const w = start({
		parallel: 1,
		trustedSender: publicId(key),
		run: async ({ remember, cwd }) => {
			calls++;
			if (cwd.endsWith(fail)) throw Error("simulated offline");
			remember(randomUUID());
			return "ok";
		},
	});
	for (let i = 0; i < 3; i++) {
		await w.poll();
		await w.drain();
	}
	assert.equal((await result(fail)).ok, false);
	assert.equal((await result(ok)).ok, true);
	assert.equal((await result(dupe)).ok, false);
	assert.equal(calls, 2);
});

test("unlimited by default, signed live limits survive restart without interrupting running work", async (t) => {
	const { s, start, result } = await fixture(t);
	const key = generateKeyPairSync("ed25519").privateKey;
	const trustedSender = publicId(key);
	const submit = async (action, topic, signer = key) => {
		const id = randomUUID();
		const task = makeTask(action, topic, action === "new" ? ["run"] : []);
		await api(s, `/jobs/${id}`, {
			request: seal(s, `request/${id}`, signed(signer, id, task)),
		});
		return id;
	};
	const release = Promise.withResolvers();
	let calls = 0;
	const run = async ({ remember }) => {
		remember(randomUUID());
		calls++;
		await release.promise;
		return "ok";
	};
	const w = start({ trustedSender, run });
	for (let i = 0; i < 18; i++) await submit("new", `render${i}`);
	const limit = await submit("parallel", "1");
	const waiting = await submit("new", "waiting");
	const unauthorized = await submit(
		"parallel",
		"unlimited",
		generateKeyPairSync("ed25519").privateKey,
	);
	try {
		await w.poll();
		for (let i = 0; calls < 18 && i < 100; i++)
			await new Promise((r) => setTimeout(r, 10));
		assert.equal(calls, 18);
		assert.match((await result(limit)).text, /parallel=1; running=18/);
		await w.poll();
		assert.equal((await api(s, `/jobs/${waiting}`)).status, "queued");
	} finally {
		release.resolve();
		await w.drain();
	}
	const w2 = start({ trustedSender, run });
	const second = await submit("new", "second");
	await w2.poll();
	await w2.drain();
	assert.equal((await result(waiting)).ok, true);
	assert.equal((await api(s, `/jobs/${second}`)).status, "queued");
	await w2.poll();
	await w2.drain();
	assert.equal((await result(unauthorized)).ok, false);
	const high = await submit("parallel", "50");
	const reset = await submit("parallel", "unlimited");
	await w2.poll();
	await w2.drain();
	assert.equal((await result(second)).ok, true);
	assert.match((await result(high)).text, /parallel=50/);
	assert.match((await result(reset)).text, /parallel=unlimited/);
	for (const invalid of ["0", "1.2", "-1", "1e3", "9007199254740992"])
		assert.throws(() => makeTask("parallel", invalid, []));
});

import { codexThread, desktopTurn } from "../desktop.mjs";

test("only a unique matching desktop thread can be reopened", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "desktop-index-"));
	const db = new DatabaseSync(join(dir, "state_5.sqlite"));
	t.after(() => {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	});
	db.exec(
		"CREATE TABLE threads (id, archived, originator, cwd, first_user_message)",
	);
	const id = randomUUID(),
		tag = randomUUID();
	const add = (source, path) =>
		db
			.prepare("INSERT INTO threads VALUES(?,0,?,?,?)")
			.run(id, source, path, `HAR-${tag} project`);
	add("codex_exec", dir);
	add("Codex Desktop", "other");
	assert.equal(codexThread(tag, dir, dir), undefined);
	add("Codex Desktop", dir);
	assert.equal(codexThread(tag, dir, dir), id);
	assert.equal(codexThread(tag, undefined, dir), undefined);
	assert.equal(codexThread(randomUUID(), dir, dir), undefined);
	add("Codex Desktop", dir);
	assert.equal(codexThread(tag, dir, dir), undefined);
});

test("desktop history is scoped to a single thread, job and final answer", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "relay-turn-"));
	const db = new DatabaseSync(join(dir, "thread_history_1.sqlite"));
	t.after(() => {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	});
	db.exec(
		"CREATE TABLE thread_turns(thread_id,rollout_ordinal,status,first_user_item_id,final_agent_item_id); CREATE TABLE thread_items(thread_id,item_id,item_type,item_json)",
	);
	const job = randomUUID(),
		id = randomUUID();
	const insert = db.prepare("INSERT INTO thread_items VALUES(?,?,?,?)");
	insert.run(
		id,
		"u",
		"userMessage",
		JSON.stringify({ content: [{ text: `BEGIN-${job}` }] }),
	);
	insert.run(
		id,
		"a",
		"agentMessage",
		JSON.stringify({ text: `BEGIN-${job}\nOK\nEND-${job}` }),
	);
	db.prepare("INSERT INTO thread_turns VALUES(?,1,'inProgress','u','a')").run(
		id,
	);
	assert.deepEqual(desktopTurn(id, job, dir), { pending: true, busy: true });
	assert.equal(desktopTurn(randomUUID(), job, dir), undefined);
	assert.equal(desktopTurn(id, randomUUID(), dir), undefined);
	db.exec("UPDATE thread_turns SET status='completed'");
	assert.deepEqual(desktopTurn(id, job, dir), { text: "OK" });
	db.exec("UPDATE thread_turns SET status='failed'");
	assert.deepEqual(desktopTurn(id, job, dir), { failed: true });
});

test("v4 CLI routing, native IDs, display failure isolation and restart-safe follow", async (t) => {
	const { dir, start, result, s } = await fixture(t);
	const key = generateKeyPairSync("ed25519").privateKey;
	const bin = join(dir, "test agent.mjs");
	const names = ["CODEX_BIN", "HOME_AGENT_KIMI_BIN"];
	for (const name of names) {
		const old = process.env[name];
		t.after(() => {
			if (old === undefined) delete process.env[name];
			else process.env[name] = old;
		});
		process.env[name] = bin;
	}
	const codexId = randomUUID();
	writeFileSync(
		bin,
		`
 import {existsSync,writeFileSync,readFileSync} from 'node:fs'
 import assert from 'node:assert/strict'
 const args=process.argv.slice(2)
 const emit=e=>console.log(JSON.stringify(e))
 if(args[0]==="exec"){
  const text=readFileSync(0,'utf8')
  assert.equal(args.includes('resume'),text==='continue')
  if(text==='continue')assert.equal(args.at(-2),'${codexId}')
  assert.equal(args[args.indexOf('--sandbox')+1],'read-only')
  assert.equal(args[args.indexOf('--model')+1],'gpt-6.3-astra')
  assert.ok(args.includes('model_reasoning_effort="persistent"'))
  emit({type:'thread.started',thread_id:'${codexId}'})
  emit({type:'turn.started'})
  emit({type:'item.completed',item:{type:'agent_message',text}})
  emit({type:'turn.completed'})
 }else if(args[0]==="session"){
  assert.equal(args[1],"list")
  assert.equal(args[args.indexOf("--cwd")+1],process.cwd())
  emit(existsSync('id')?[{id:'k-102'}]:[])
 }else{
  const msg=args.at(-1).slice('--prompt='.length)
  if(msg==='locked'){process.stderr.write('Session locked sensitive-text');process.exit(4)}
  if(msg==='bad login'){process.stderr.write('invalid_grant private-secret');process.exit(1)}
  if(existsSync('id'))assert.deepEqual(args.slice(0,-1),['--session','k-102'])
  else {assert.equal(args.length,1);writeFileSync('id','k-102')}
  console.log('• '+msg)
 }
 `,
	);
	const shown = [];
	const send = async (action, topic, args) => {
		const id = randomUUID();
		const task = makeTask(action, topic, args);
		const envelope = signed(key, id, task);
		assert.equal(envelope.v, task.desktopOnly ? 3 : 4);
		assert.throws(() =>
			verified(trust(publicId(key)), id, {
				...envelope,
				v: envelope.v === 4 ? 3 : 4,
			}),
		);
		await api(s, `/jobs/${id}`, {
			request: seal(s, `request/${id}`, envelope),
		});
		const worker = start({
			trustedSender: publicId(key),
			show: async (agent, thread) => {
				shown.push([agent, thread]);
				if (agent === "codex") throw Error("display unavailable");
				return "shared-history";
			},
		});
		await worker.step();
		return result(id);
	};
	const first = await send("new", "codex", ["--access", "read", "hello"]);
	assert.equal(first.text, "hello");
	assert.equal(first.session.transport, "cli");
	assert.equal(first.session.thread, codexId);
	assert.equal(first.session.display, "open-failed");
	const rejected = await send("follow", "codex", ["--desktop", "wrong"]);
	assert.equal(rejected.ok, false);
	const again = await send("follow", "codex", ["continue"]);
	assert.equal(again.text, "continue");
	assert.equal(again.session.thread, codexId);
	const k = await send("new", "kimi", ["--agent", "kimi", "hello"]);
	assert.equal(k.text, "hello");
	assert.equal(k.session.thread, "k-102");
	assert.equal(k.session.display, "shared-history");
	assert.equal(k.session.transport, "cli");
	assert.notEqual(first.session.cwd, k.session.cwd);
	const k2 = await send("follow", "kimi", ["continue"]);
	assert.equal(k2.session.thread, "k-102");
	assert.equal(k2.text, "continue");
	assert.deepEqual(shown, [
		["codex", codexId],
		["kimi", "k-102"],
	]);
	const locked = await send("follow", "kimi", ["locked"]);
	assert.match(locked.text, /占用/);
	assert.doesNotMatch(locked.text, /sensitive/);
	const bad = await send("new", "login", ["--agent", "kimi", "bad login"]);
	assert.match(bad.text, /登录/);
	assert.doesNotMatch(bad.text, /private-secret/);
});

test(
	"Codex Desktop releases the composer before completion and never polls another chat",
	{ timeout: 12000 },
	async () => {
		const seen = [];
		const first = randomUUID(),
			second = randomUUID();
		const history = new Map();
		const firstSubmitted = Promise.withResolvers();
		const accept = Promise.withResolvers();
		const driver = async ({ action, id, jobId }) => {
			assert.notEqual(
				action,
				"result",
				"detached turns cannot query the current window",
			);
			seen.push(jobId);
			if (jobId === first) {
				firstSubmitted.resolve();
				await accept.promise;
			}
			history.set(id, { jobId, native: randomUUID() });
			return { id, jobId, submitted: true };
		};
		let reads = 0;
		const index = {
			thread: (id) => history.get(id)?.native,
			turn: (native, jobId) => {
				assert.ok(
					[...history.values()].some(
						(x) => x.native === native && x.jobId === jobId,
					),
				);
				if (jobId === second) return { text: "fast" };
				reads++;
				if (reads === 1) return { busy: true, pending: true };
				if (reads === 2) return undefined;
				return { text: "slow" };
			},
		};
		const submit = (jobId) =>
			runDesktop(
				{ jobId, profile: settings(), message: "test", remember: () => {} },
				driver,
				index,
			);
		const slow = submit(first);
		await firstSubmitted.promise;
		const fast = submit(second);
		assert.deepEqual(desktopActivity(), { waiting: 1, background: 0 });
		assert.equal(
			await openCodexThread(() => assert.fail("composer active")),
			"manual",
		);
		assert.deepEqual(seen, [first]);
		accept.resolve();
		assert.equal(await Promise.race([slow, fast]), "fast");
		assert.deepEqual(seen, [first, second]);
		assert.deepEqual(desktopActivity(), { waiting: 0, background: 1 });
		assert.equal(await slow, "slow");
		assert.deepEqual(desktopActivity(), { waiting: 0, background: 0 });
		assert.equal(reads, 3);
	},
);

test("a desktop without indexed turns keeps its window until its reply", async () => {
	const submitted = Promise.withResolvers(),
		finish = Promise.withResolvers();
	const first = randomUUID(),
		second = randomUUID();
	const seen = [];
	const driver = async ({ action, id, jobId }) => {
		if (action === "result") {
			if (jobId === first) {
				submitted.resolve();
				await finish.promise;
			}
			return { id, jobId, text: jobId };
		}
		seen.push(jobId);
		return { id, jobId, submitted: true };
	};
	const submit = (jobId) =>
		runDesktop(
			{ jobId, profile: settings(), message: "test", remember: () => {} },
			driver,
		);
	const a = submit(first);
	await submitted.promise;
	const b = submit(second);
	await new Promise((r) => setImmediate(r));
	assert.deepEqual(seen, [first]);
	finish.resolve();
	assert.deepEqual(await Promise.all([a, b]), [first, second]);
	assert.deepEqual(seen, [first, second]);
	assert.deepEqual(
		await Promise.all([
			openCodexThread(async () => "A"),
			openCodexThread(async () => "B"),
		]),
		["A", "B"],
	);
});

test("chat chooses locally at execution, preserves identity after restart and rejects conflicting options", async (t) => {
	const { s, start, result } = await fixture(t);
	const key = generateKeyPairSync("ed25519").privateKey;
	const enqueue = async (topic, args) => {
		const id = randomUUID();
		const task = makeTask("chat", topic, args);
		await api(s, `/jobs/${id}`, {
			request: seal(s, `request/${id}`, signed(key, id, task)),
		});
		return id;
	};
	const calls = [];
	const run = async (opts) => {
		calls.push(opts);
		opts.remember(opts.thread ?? randomUUID());
		return "ok";
	};
	const opts = { run, trustedSender: publicId(key) };
	const w = start(opts);
	const a = await enqueue("alpha", ["--access", "read", "first"]);
	const b = await enqueue("alpha", ["second"]);
	const c = await enqueue("beta", ["--agent", "kimi", "first"]);
	await w.poll();
	await w.drain();
	const first = (await result(a)).session;
	assert.equal(first.decision, "new");
	assert.equal(first.access, "read");
	assert.equal((await api(s, `/jobs/${b}`)).status, "queued");
	const kimi = (await result(c)).session;
	assert.equal(kimi.agent, "kimi");
	assert.notEqual(kimi.thread, first.thread);
	const w2 = start(opts);
	const d = await enqueue("beta", ["second"]);
	await w2.poll();
	await w2.drain();
	assert.deepEqual((await result(b)).session, { ...first, decision: "follow" });
	assert.deepEqual((await result(d)).session, { ...kimi, decision: "follow" });
	for (const args of [
		["--access", "full"],
		["--agent", "kimi"],
		["--effort", "high"],
	]) {
		const bad = await enqueue("alpha", [...args, "no"]);
		await w2.step();
		assert.equal((await result(bad)).ok, false);
	}
	assert.equal(calls.length, 4);
	assert.throws(() => makeTask("chat", "alpha", ["--desktop", "bad"]));
});
