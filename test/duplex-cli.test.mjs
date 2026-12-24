import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, copyFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { init } from "../protocol.mjs";
import { relay } from "../server.mjs";
import { publicId, senderKey } from "../sessions.mjs";
import { startControl } from "../control.mjs";
import { request } from "../mac-inbox.mjs";

test("standalone Mac package checks the connection, Windows CLI enqueues, reads reply and cancels", async t => {
	const exec = promisify(execFile);
	const temp = mkdtempSync(join(tmpdir(),"relay-cli-"));
	const dir = join(temp,"private");
	init(dir,"http://127.0.0.1");
	const cfg = role => JSON.parse(readFileSync(join(dir,role+".json")));
	const server = relay(cfg("server"),":memory:");
	server.listen(0,"127.0.0.1");
	await once(server,"listening");
	const url = "http://127.0.0.1:" + server.address().port;
	const key = senderKey(dir,true), pub = publicId(key);
	const mac = {...cfg("sender"),url};
	writeFileSync(join(dir,"sender.json"),JSON.stringify(mac));
	const store = join(temp,"HomeCodexRelay","supervisor-"+pub);
	mkdirSync(store,{recursive:true});
	const control = startControl({...cfg("home"),url},dir,store,pub,{
		check(){},offer(){},snapshot:()=>({health:"ready"}),shutdown(){}
	});
	t.after(async()=>{
		await control.close();
		server.closeAllConnections();server.close();
		rmSync(temp,{recursive:true,force:true});
	});
	const env = {...process.env, LOCALAPPDATA:temp, RELAY_DIR:dir};
	for (const mod of ["mac-inbox.mjs","agents.mjs","cli.mjs","sessions.mjs","protocol.mjs"])
		copyFileSync(join(process.env.TEST_MAC_PKG || ".",mod),join(temp,mod));
	copyFileSync("mac-mail.mjs",join(temp,"mac-mail.mjs"));
	writeFileSync(join(temp,"Start-Full.cmd"),'set "SENDER='+pub+'"');
	writeFileSync(join(temp,"mac-public.txt"),pub);
	const run = async (...args) => (await exec(process.execPath,args,{cwd:temp,env,timeout:10000})).stdout.trim();
	assert.match(await run("mac-inbox.mjs","check"),/已确认加密连接/);
	const win = (...args)=>run("mac-mail.mjs",...args);
	const id = await win("chat","测试","hello");
	const {message} = await request(mac,key,"pull");
	assert.equal(message.id,id);
	assert.equal(message.body,"hello");
	await request(mac,key,"reply",{id,text:"收到"});
	assert.equal(await win("wait",id),"收到");
	assert.match(await win("history","测试"),/收到/);
	assert.match(await win("cancel",await win("chat","测试","撤回")) , /已撤回/);
	assert.match(await win("status"),/未回复 0/);
});
