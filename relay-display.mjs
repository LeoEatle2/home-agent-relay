// Presentation only. The signed worker owns execution and all writes to home.sqlite.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { join, isAbsolute, resolve } from "node:path";
import { appendFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { validId, validTopic } from "./protocol.mjs";

const sectionName = "Relay 远程任务";
const statusNames = { running: "执行中", done: "已完成", failed: "失败", cancelled: "已取消" };
const time = ms => new Date(ms).toLocaleString("sv-SE", {hour12:false});
const link = id => "codex://threads/" + id;
const safe = s => validTopic(s) ? s : "—";

export function snapshot(db) {
	return db.prepare(`SELECT job_id,topic,agent,status,thread,started_at,finished_at,
		COUNT(*) OVER (PARTITION BY topic,agent) AS turns,
		ROW_NUMBER() OVER (PARTITION BY topic,agent ORDER BY started_at DESC,rowid DESC) AS pos,
		ROW_NUMBER() OVER (PARTITION BY thread ORDER BY started_at,rowid) AS turn_no
		FROM tasks ORDER BY (status='running') DESC,started_at DESC,rowid DESC`).all();
}

// Topic strings are transport identifiers. Never persist them as conversation titles.
// The desktop can populate the name asynchronously, after thread.started.
export function displayTitle(row,names) {
	const name = names.get(row.thread)?.trim();
	if (!name || name===row.topic || name==="Relay · "+row.topic) {
		if (!validId(row.thread)) return row.status==="failed" ? "会话启动失败" : "正在创建会话";
		return "等待 Codex 命名";
	}
	return Array.from(name.replace(/[\p{Cc}\p{Bidi_Control}]/gu," ").replace(/\s+/g," ")).slice(0,72)
		.join("").replace(/[\\\[\]|*_`<>~&]/gu, c=>"&#"+c.codePointAt(0)+";");
}

export async function readTitles(call,rows,onMissing=()=>{}) {
	const ids=[...new Set(rows.filter(r=>r.pos===1 && r.agent==="codex" && validId(r.thread))
		.map(r=>r.thread))];
	const names=new Map();
	for (let i=0;i<ids.length;i+=100) {
		const includedThreadIds=ids.slice(i,i+100);
		const result=await call("thread/list",{includedThreadIds,sourceKinds:["exec"],
			useStateDbOnly:true,limit:100});
		const byId=new Map(result.data.map(t=>[t.id,t]));
		for(const id of includedThreadIds) {
			const t=byId.get(id);
			if (t?.name?.trim()) names.set(id,t.name);
			if (!t?.section?.id || (!t.name?.trim() && t.section.name===sectionName))
				onMissing(id);
		}
	}
	return names;
}

export function render(rows,names=new Map()) {
	const latest = rows.filter(r => r.pos === 1);
	const lines = ["# Relay 远程任务", "",
		"**执行中 " + rows.filter(r=>r.status==="running").length + "**　·　" +
		latest.length + " 个话题　·　" + rows.length + " 次任务", "",
		"按话题显示最近一轮。点击带链接的 Codex 话题打开原会话。没有会话 ID 的任务仅显示状态。", "",
		"| 状态 | 任务 | 客户端 | 轮次 | 最近变化（本机时间） |",
		"| :--- | :--- | :--- | ---: | :--- |"];
	for (const r of latest) {
		const title = displayTitle(r,names);
		const label = r.agent === "codex" && validId(r.thread)
			? "[" + title + "](" + link(r.thread) + ")" : title;
		lines.push("| " + [statusNames[r.status] || "待确认", label, safe(r.agent),
			r.turns, time(r.finished_at ?? r.started_at)].join(" | ") + " |");
	}
	return lines.join("\n") + "\n";
}

// Use only the local app server's metadata endpoints. No turn/start or resume.
export async function withDesktop(bin, fn) {
	if (!bin || !isAbsolute(bin)) throw Error("no-codex-bin");
	const child = spawn(bin, ["app-server","--listen","stdio://"], {
		cwd: import.meta.dirname, shell:false, windowsHide:true, stdio:["pipe","pipe","ignore"]
	});
	const lines = createInterface({input:child.stdout});
	let seq=0, pending, closed=false;
	const end = () => { closed=true; pending?.reject(Error("app-server-closed")); };
	child.once("error", end);
	child.stdin.on("error",end);
	child.once("exit", end);
	lines.on("line", line => {
		let msg;
		try { msg=JSON.parse(line); } catch { return; }
		if (!pending || msg.id !== pending.id || msg.method) return;
		if (msg.error) pending.reject(Error("rpc-" + msg.error.code));
		else pending.resolve(msg.result);
	});
	async function call(method,params) {
		if (closed || pending) throw Error("app-server-unavailable");
		const id=++seq;
		pending={id,...Promise.withResolvers()};
		const timer=setTimeout(()=>pending.reject(Error("app-server-timeout")),10000);
		try {
			child.stdin.write(JSON.stringify({id,method,params})+"\n");
			return await pending.promise;
		} finally {clearTimeout(timer);pending=null;}
	}
	try {
		await call("initialize",{clientInfo:{name:"home_relay_display",version:"1.0.0"},
			capabilities:{experimentalApi:true}});
		child.stdin.write(JSON.stringify({method:"initialized"})+"\n");
		return await fn(call);
	} finally {
		child.stdin.end();
		lines.close();
		setTimeout(()=>{if(!closed) child.kill();},1800).unref();
	}
}

export async function syncThread(call, row) {
	const threadId=row.thread;
	if (row.agent !== "codex" || !validId(threadId) || !validTopic(row.topic))
		throw Error("bad-metadata");
	const {thread:t}=await call("thread/read",{threadId,includeTurns:false});
	if (t.id!==threadId || t.source!=="exec" || t.archived) throw Error("not-relay-exec");
	if (!t.section) {
		const list=await call("threadSection/list",{limit:100});
		let section=list.data.find(s=>s.name===sectionName);
		if (!section && list.nextCursor) throw Error("section-list-incomplete");
		if (!section) section=(await call("threadSection/create",{name:sectionName})).section;
		await call("thread/section/move",{threadId,sectionId:section.id});
	}
	const lookup=async()=>{
		const result=await call("thread/list",{includedThreadIds:[threadId],
			sourceKinds:["exec"],useStateDbOnly:true,limit:1});
		const entry=result.data.find(r=>r.id===threadId);
		if (!entry?.section?.id || (!t.section && entry.section.name!==sectionName))
			throw Error("not-indexed");
		return entry;
	};
	let entry=await lookup();
	// Never derive a title from a prompt or transport topic. Give native naming
	// a grace period, and leave user-managed sections and existing names alone.
	if (!entry.name?.trim() && !t.name?.trim() && entry.section.name===sectionName &&
		Number.isFinite(row.started_at) && Date.now()-row.started_at>=15000) {
		const name="Relay · "+time(row.started_at);
		await call("thread/name/set",{threadId,name});
		entry=await lookup();
	}
	return entry.name?.trim() || null;
}

export async function monitor(dir,parent,bin) {
	if (!Number.isSafeInteger(parent)||parent<=0) throw Error("invalid-supervisor");
	for (let n=0; n<20 && !existsSync(join(dir,"home.sqlite")); ++n) await delay(500);
	const file=join(dir,"Relay 远程任务.md");
	const log=(what,row)=>appendFileSync(join(dir,"display.log"),
		new Date().toISOString()+" "+what+" "+(row?.job_id??"")+"\n",{mode:0o600});
	const db=new DatabaseSync(join(dir,"home.sqlite"),{readOnly:true});
	const guard=new DatabaseSync(join(dir,"display-lock.sqlite"));
	try { guard.exec("BEGIN IMMEDIATE"); } catch(e) {
		guard.close();db.close(); if(e.errcode===5) return; throw e;
	}
	const queue=new Map();
	let version,previous,initial=true,rows=[],names=new Map();
	let titleRefresh=0;
	function updateList() {
		const content=render(rows,names);
		if (content===previous) return;
		const temp=file+"."+process.pid+".tmp";
		writeFileSync(temp,content,{mode:0o600});
		renameSync(temp,file);
		previous=content;
	}
	const apiEnabled=process.env.HOME_AGENT_SHOW!=="off";
	function enqueue(row) {
		if (!apiEnabled || !bin || row.agent!=="codex" || !validId(row.thread) ||
			!validId(row.job_id) || !validTopic(row.topic) || queue.has(row.thread)) return;
		queue.set(row.thread,{row,after:Date.now(),attempts:0});
	}
	async function processQueue(){
		// Use a single metadata connection for a burst. Never open or resume a
		// running thread, including on recovery and on a follow-up turn.
		const due=[...queue.values()].filter(x=>x.after<=Date.now()).slice(0,20);
		if(!due.length) return;
		const retry=item=>{
			item.after=Date.now()+Math.min(60000,3000*2**item.attempts++);
			if(item.attempts<=4) log("retry-display",item.row);
			if(item.attempts>=5) queue.delete(item.row.thread);
		};
		try {
			await withDesktop(bin,async call=>{
				for(const item of due) {
					const {row}=item;
					try {
						const title=await syncThread(call,row);
						if(title) names.set(row.thread,title);
						log(title?"metadata-verified":"indexed-no-title",row);
						queue.delete(row.thread);
						if(!title) titleRefresh=Math.min(titleRefresh,Date.now()+15000);
					} catch {retry(item);}
				}
			});
		} catch {for(const item of due) if(item.after<=Date.now()) retry(item);}
	}
	try {
		db.exec("PRAGMA busy_timeout=1500");
		log("monitor-"+process.pid+" supervisor-"+parent);
		for (;;) {
			try {process.kill(parent,0);} catch {break;}
			try {
				const current=db.prepare("PRAGMA data_version").get().data_version;
				if(current!==version) {
					const next=snapshot(db);
					const old=new Map(rows.map(r=>[r.job_id,r]));
					rows=next;
					for(const row of rows) {
						if(row.pos!==1) continue;
						const prior=old.get(row.job_id);
						if((!initial || row.status==="running") &&
							(prior?.thread!==row.thread || prior?.status!==row.status)) {
							queue.delete(row.thread);
							enqueue(row);
							titleRefresh=Math.min(titleRefresh,Date.now()+5000);
						}
					}
					version=current;initial=false;
				}
				if(apiEnabled && bin && Date.now()>=titleRefresh) {
					titleRefresh=Date.now()+60000;
					try {
						const missing=new Set();
						names=await withDesktop(bin,call=>readTitles(call,rows,id=>missing.add(id)));
						for(const row of rows)
							if(row.pos===1 && missing.has(row.thread)) enqueue(row);
					} catch {
						titleRefresh=Date.now()+30000;
						log("title-refresh-failed");
					}
				}
				await processQueue();
				updateList();
			} catch(e) {log("snapshot-"+(e.code||"failed"));}
			await delay(1700);
		}
	} finally {db.close();guard.close();}
}
if(import.meta.main) monitor(resolve(import.meta.dirname,".."),Number(process.argv[2]),
	process.env.CODEX_BIN).catch(e=>{console.error(e.code||"display unavailable");process.exitCode=1;});
