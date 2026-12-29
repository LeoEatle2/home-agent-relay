import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { snapshot,render,syncThread,readTitles,displayTitle,projectTitle,progressLines,progressPage } from "../relay-display.mjs";

const thread=randomUUID();
const row={job_id:randomUUID(),thread,topic:"demo",agent:"codex",turn_no:2};
test("active and resumed threads get a verified metadata-only fallback after grace",async()=>{
	for(const turn_no of [1,2]){
		let name=null;
		const seen=[];
		const entry=()=>({id:thread,source:"exec",section:{id:"sec",name:"Relay 远程任务"},name});
		const call=async(method,p)=>{
			seen.push(method);
			if(method==="thread/read")return {thread:entry()};
			if(method==="thread/list")return {data:[entry()]};
			if(method==="thread/name/set"){
				assert.equal(p.threadId,thread);
				assert.equal(p.name,"远程任务 · "+thread.slice(-5));
				name=p.name;
				return {};
			}
			throw Error(method);
		};
		const task={...row,turn_no,status:"running",started_at:Date.now()};
		assert.equal(await syncThread(call,task),null);
		assert.equal(name,null);
		task.started_at-=20000;
		assert.ok(await syncThread(call,task));
		assert.deepEqual(seen.slice(-4),["thread/read","thread/list","thread/name/set","thread/list"]);
		name="我的名字";
		assert.equal(await syncThread(call,task),name);
	}
});
test("reconciliation notices stale entries and does not rename a custom section",async()=>{
	const missing=[];
	const t={id:thread,section:{id:"other",name:"自选"},source:"exec"};
	const call=async method=>{
		if(method==="thread/read")return {thread:t};
		if(method==="thread/list")return {data:[t]};
		throw Error(method);
	};
	const task={...row,pos:1,started_at:100};
	await readTitles(call,[task],id=>missing.push(id));
	assert.equal(await syncThread(call,task),null);
	assert.deepEqual(missing,[]);
	t.section.name="Relay 远程任务";
	await readTitles(call,[task],id=>missing.push(id));
	assert.deepEqual(missing,[thread]);
	assert.equal(await syncThread(async(m,p)=>m==="thread/name/set"?{}:call(m,p),task),null);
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
	assert.ok(text.includes("Relay-Progress.html#t-"+thread));
	assert.ok(!text.includes("codex://threads/"+thread));
	assert.match(text,/执行中 1/);
	assert.doesNotMatch(text,/private|malformed/);
	d.exec("UPDATE tasks SET status='done',finished_at=210 WHERE status='running'");
	assert.match(render(snapshot(d)),/执行中 0/);
	assert.ok(render(snapshot(d)).includes("codex://threads/"+thread));
	d.close();
});

test("project titles use bounded headings or work names and never dump prompts or opaque topics",()=>{
	assert.equal(projectTitle(row,"【会话标题：雨夜 · 第一幕】\n制作分镜"),"雨夜 · 第一幕");
	assert.equal(projectTitle(row,"来源 0000 家中接力。为《雨夜》制作分镜"),"《雨夜》 · 视频制作");
	for(const text of ["《https://example.org/private》","【会话标题：密码1234】","《demo》","非公开的委托内容","【会话标题：A\u202eB】"]){
		assert.equal(projectTitle(row,text),"远程任务 · "+thread.slice(-5));
	}
});

test("timestamps are queued and migrated once without touching a new native name",async()=>{
	let name="Relay · 2026-12-29 19:00:10",writes=0;
	const current=()=>({id:thread,section:{id:"s",name:"Relay 远程任务"},source:"exec",name,preview:"《雾》之外的《天空》样片"});
	const call=async(m,p)=>{
		if(m==="thread/list") return {data:[current()]};
		if(m==="thread/read") return {thread:current()};
		if(m==="thread/name/set"){writes++;name=p.name;return {};}
		throw Error(m);
	};
	const r={...row,pos:1,started_at:1};
	const queue=[];
	await readTitles(call,[r],id=>queue.push(id));
	assert.deepEqual(queue,[thread]);
	await syncThread(call,r);
	assert.doesNotMatch(name,/Relay ·/);
	assert.equal(await syncThread(call,r),name);
	assert.equal(writes,1);
	name="Relay · 2026-12-29 19:00:10";
	await syncThread(async(m,p)=>{
		if(m==="thread/list")name="用户的标题";
		return call(m,p);
	},r);
	assert.equal(writes,1);
});

test("an empty thread missing from the list is readable and does not spin",async()=>{
	const calls=[];
	const names=await readTitles(async(m,p)=>{
		calls.push(m);
		if(m==="thread/list")return {data:[]};
		assert.equal(p.includeTurns,false);
		return {thread:{id:thread,source:"exec",name:"连通检查",preview:""}};
	},[{...row,pos:1}],()=>assert.fail("should not queue an empty thread"));
	assert.equal(names.get(thread),"连通检查");
	assert.deepEqual(calls,["thread/list","thread/read"]);
});

test("only safe local assistant updates are shown during execution and links return after completion",()=>{
	const stamp="2026-12-29T11:12:13.123Z ";
	const lines=progressLines(["[cmd] private","[agent] [片段](file:///private) <script>","[agent] token: private","[agent] *完成*"].map(t=>stamp+t).join("\n"));
	assert.equal(lines.length,2);
	const r={...row,pos:1,status:"running"};
	const show=()=>progressPage([r],new Map([[thread,"<项目>"]]),new Map([[thread,lines]]));
	assert.match(show(),/&lt;项目&gt;/);
	assert.match(show(),/&lt;script&gt;/);
	assert.doesNotMatch(show(),/private|<script>|codex:\/\//);
	r.status="done";
	assert.ok(show().includes("codex://threads/"+thread));
	assert.doesNotMatch(show(),/&lt;script&gt;/);
});
test("registration leaves an untitled thread alone for native automatic naming",async()=>{
	const seen=[];
	const call=async(method,p)=>{
		seen.push(method);
		if(method==="thread/read")return {thread:{id:thread,source:"exec"}};
		if(method==="threadSection/list")return {data:[{name:"Relay 远程任务",id:"sec"}]};
		if(method==="thread/section/move"){assert.equal(p.sectionId,"sec");return {};}
		if(method==="thread/list"){assert.deepEqual(p.sourceKinds,["exec"]);return {data:[{id:thread,section:{id:"sec",name:"Relay 远程任务"}}]};}
		throw Error(method);
	};
	await syncThread(call,row);
	assert.equal(seen.length,4);
	assert.ok(!seen.includes("thread/name/set"));
	await assert.rejects(syncThread(call,{...row,thread:null}));
	await assert.rejects(syncThread(async()=>({thread:{id:thread,source:"exec",archived:true}}),row),/not-relay-exec/);
	await assert.rejects(syncThread(async(m,p)=>m==="thread/list"?
		{data:[{id:thread,section:{id:"wrong",name:"其他"}}]}:call(m,p),row),/not-indexed/);
	await assert.rejects(syncThread(async()=>({thread:{id:thread,source:"cli"}}),row));
});
test("list follows delayed native and custom titles without publishing topic codes",async()=>{
	const task={...row,pos:1,turns:1,status:"running",started_at:100,topic:"task-1234abcd"};
	let name=null;
	const call=async(method,p)=>{
		assert.equal(method,"thread/list");
		assert.deepEqual(p.includedThreadIds,[thread]);
		assert.deepEqual(p.sourceKinds,["exec"]);
		return {data:[{id:thread,name,preview:"private prompt"}]};
	};
	for(const value of [null,"Relay · task-1234abcd","检查上传进度","自定义名字"]){
		name=value;
		const result=render([task],await readTitles(call,[task]));
		assert.doesNotMatch(result,/task-1234abcd|private prompt/);
		assert.ok(result.includes(!name||name.startsWith("Relay")?"等待 Codex 命名":name));
	}
	assert.doesNotMatch(displayTitle(task,new Map([[thread,"标题](url) | <b>\n"]])),/\]|\||<|\n/);
});
test("an existing title and user-chosen section are preserved",async()=>{
	await syncThread(async method=>{
		if(method==="thread/read")return {thread:{id:thread,source:"exec",section:{id:"user"},name:"user title"}};
		if(method==="thread/list")return {data:[{id:thread,section:{id:"user"}}]};
		throw Error("unexpected write "+method);
	},row);
});
