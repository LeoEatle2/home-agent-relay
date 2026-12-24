import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { snapshot,render,syncThread,shouldOpen } from "../relay-display.mjs";

const thread=randomUUID();
const row={job_id:randomUUID(),thread,topic:"demo",agent:"codex",turn_no:2};
test("v5 resumes open once and newer workers do not double-open",()=>{
	assert.equal(shouldOpen(row,""),true);
	assert.equal(shouldOpen({...row,turn_no:1},""),false);
	assert.equal(shouldOpen({...row,turn_no:1},"",true),true);
	assert.equal(shouldOpen(row,"[display] requesting "+thread),false);
	assert.equal(shouldOpen(row,"[display] requesting "+thread+"\n[display] open-failed"),true);
	assert.equal(shouldOpen({...row,thread:"bad"},""),false);
	assert.equal(shouldOpen({...row,agent:"kimi"},""),false);
});
test("dashboard updates a single row on follow and excludes prompt, output and unsafe links",()=>{
	const d=new DatabaseSync(":memory:");
	d.exec("CREATE TABLE tasks (job_id, topic, agent, status, thread, started_at, finished_at, summary)");
	const add=d.prepare("INSERT INTO tasks VALUES(?,?,?,?,?,?,?,?)");
	add.run(randomUUID(),"demo","codex","done",thread,100,110,"private");
	add.run(randomUUID(),"demo","codex","running",thread,200,null,"private");
	add.run(randomUUID(),"K","kimi","failed",null,120,130,"private");
	add.run(randomUUID(),"bad](file:///private)","codex","done","malformed",150,155,"private");
	const rows=snapshot(d);
	assert.equal(rows[0].turn_no,2);
	const text=render(rows);
	assert.equal(text.split("codex://threads/"+thread).length,2);
	assert.match(text,/执行中 1/);
	assert.doesNotMatch(text,/private|malformed/);
	d.exec("UPDATE tasks SET status='done',finished_at=210 WHERE status='running'");
	assert.match(render(snapshot(d)),/执行中 0/);
	d.close();
});
test("native section and name registration uses only metadata, never a model turn",async()=>{
	const seen=[];
	const call=async(method,p)=>{
		seen.push(method);
		if(method==="thread/read")return {thread:{id:thread,source:"exec"}};
		if(method==="threadSection/list")return {data:[{name:"Relay 远程任务",id:"sec"}]};
		if(method==="thread/section/move"){assert.equal(p.sectionId,"sec");return {};}
		if(method==="thread/name/set"){assert.equal(p.name,"Relay · demo");return {};}
		if(method==="thread/list"){assert.deepEqual(p.sourceKinds,["exec"]);return {data:[{id:thread,section:{id:"sec"}}]};}
		throw Error(method);
	};
	await syncThread(call,row);
	assert.equal(seen.length,5);
	await assert.rejects(syncThread(call,{...row,thread:null}));
	await assert.rejects(syncThread(async()=>({thread:{id:thread,source:"cli"}}),row));
});
test("an existing title and user-chosen section are preserved",async()=>{
	await syncThread(async method=>{
		if(method==="thread/read")return {thread:{id:thread,source:"exec",section:{id:"user"},name:"user title"}};
		if(method==="thread/list")return {data:[{id:thread,section:{id:"user"}}]};
		throw Error("unexpected write "+method);
	},row);
});
