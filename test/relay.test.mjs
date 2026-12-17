import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
	t.after(() => {
		w?.close();
		server.close();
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
