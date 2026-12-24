import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { init, api, seal, open, waitResult } from "../protocol.mjs";
import { relay } from "../server.mjs";
import { publicId, senderKey, signed, trust, verified } from "../sessions.mjs";
import { startControl } from "../control.mjs";
import { mailbox, enqueue } from "../mac-mail.mjs";
import { setup, cycle, draft, request } from "../mac-inbox.mjs";

test("paired Mac pulls through v5 SSE, replies, retries a lost acknowledgment and resumes topic", async t => {
	const temp = mkdtempSync(join(tmpdir(), "relay-duplex-"));
	const dir = join(temp,"private"), store = join(temp,"control");
	mkdirSync(store);
	init(dir, "http://127.0.0.1");
	const cfg = role => JSON.parse(readFileSync(join(dir, role + ".json")));
	const server = relay(cfg("server"), ":memory:");
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const url = "http://127.0.0.1:" + server.address().port;
	const key = senderKey(dir,true), pub = publicId(key), mac = { ...cfg("sender"), url };
	const rpc = (op, fields) => request(mac, key, op, fields);
	const db = mailbox(store), inbox = new DatabaseSync(":memory:");
	setup(inbox);
	const offered = new Set();
	const control = startControl({ ...cfg("home"), url }, dir, store, pub, {
		check() {}, offer(ids) { ids.forEach(id => offered.add(id)); },
		snapshot: () => ({health:"ready"}), shutdown() {},
	});
	t.after(async () => {
		await control.close();
		server.closeAllConnections(); server.close();
		db.close(); inbox.close();
		rmSync(temp, {recursive:true,force:true});
	});
	assert.equal((await rpc("check")).version, 1);
	const topic = "多轮测试";
	const pending = rpc("pull");
	await new Promise(r => setTimeout(r, 170));
	const first = enqueue(db, topic, "第一条");
	const second = enqueue(db, topic, "第二条");
	assert.equal((await pending).message.id,first);
	assert.equal((await rpc("pull")).message.id,first);
	await assert.rejects(rpc("reply",{id:second,text:"尚未交付"}));
	const thread = randomUUID();
	let calls = 0;
	const answer = m => draft(inbox,temp,m,async opts => {
		assert.equal(opts.sandbox, "read-only");
		assert.equal(opts.thread, calls ? thread : undefined);
		opts.remember(thread);
		calls++;
		return "回复" + opts.message;
	});
	await assert.rejects(cycle(inbox,async (op,data) => {
		const result = await rpc(op,data);
		if (op === "reply") throw Error("lost ACK");
		return result;
	},answer),/lost ACK/);
	await cycle(inbox,rpc,answer);
	assert.equal(calls,1);
	await assert.rejects(rpc("reply",{id:first,text:"覆盖"}));
	await cycle(inbox,rpc,answer);
	assert.equal(calls,2);
	assert.deepEqual(db.prepare("SELECT reply FROM mail ORDER BY rowid").all().map(r=>r.reply),["回复第一条","回复第二条"]);
	const id = randomUUID();
	await api(mac,"/jobs/"+id,{request:seal(mac,"request/"+id,signed(key,id,{action:"status",created:Date.now()}))});
	const result = await waitResult(mac,id,AbortSignal.timeout(5000));
	assert.match(open(mac,"result/"+id,result.result).text,/worker=ready/);
	assert.equal(offered.size,0);
});

test("rejects wrong signing key, stale pull, oversized reply and invalid op", () => {
	const base = mkdtempSync(join(tmpdir(),"duplex-key-"));
	try {
		const key = senderKey(base,true), id = randomUUID();
		mkdirSync(join(base,"other"));
		const foreign = senderKey(join(base,"other"),true);
		const check = (fields, signer = key) => verified(trust(publicId(key)),id,
			signed(signer,id,{action:"mac-inbox-v1",created:Date.now(),op:"pull",...fields}));
		assert.throws(()=>check({},foreign));
		assert.throws(()=>check({created:Date.now()-125000}));
		assert.throws(()=>check({op:"reply",id,text:"字".repeat(6000)}));
		assert.throws(()=>check({op:"exec"}));
	} finally { rmSync(base,{recursive:true,force:true}); }
});
