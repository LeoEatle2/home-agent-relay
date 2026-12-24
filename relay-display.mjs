// Presentation only. The signed worker owns execution and all writes to home.sqlite.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { join, isAbsolute, resolve } from "node:path";
import { appendFileSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { validId, validTopic } from "./protocol.mjs";
import { showDesktop } from "./cli.mjs";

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

export function render(rows) {
	const latest = rows.filter(r => r.pos === 1);
	const lines = ["# Relay 远程任务", "",
		"**执行中 " + rows.filter(r=>r.status==="running").length + "**　·　" +
		latest.length + " 个话题　·　" + rows.length + " 次任务", "",
		"按话题显示最近一轮。点击带链接的 Codex 话题打开原会话。没有会话 ID 的任务仅显示状态。", "",
		"| 状态 | 话题 | 客户端 | 轮次 | 最近变化（本机时间） |",
		"| :--- | :--- | :--- | ---: | :--- |"];
	for (const r of latest) {
		const title = safe(r.topic);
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
	if (t.id!==threadId || t.source!=="exec") throw Error("not-relay-exec");
	if (!t.section) {
		const list=await call("threadSection/list",{limit:100});
		let section=list.data.find(s=>s.name===sectionName);
		if (!section && list.nextCursor) throw Error("section-list-incomplete");
		if (!section) section=(await call("threadSection/create",{name:sectionName})).section;
		await call("thread/section/move",{threadId,sectionId:section.id});
	}
	if (!t.name) await call("thread/name/set",{threadId,name:"Relay · "+row.topic});
	const result=await call("thread/list",{includedThreadIds:[threadId],
		sourceKinds:["exec"],useStateDbOnly:true,limit:1});
	if (!result.data.some(r=>r.id===threadId && r.section?.id)) throw Error("not-indexed");
}

// v5's installed signed worker only opens the first turn. Newer workers mark
// display requests so they never compete with this compatibility path.
export function shouldOpen(row, marker, allowActive=false) {
	if (!validId(row.thread) || !validId(row.job_id) || row.agent!=="codex") return false;
	if (marker.includes("[display] open-failed")) return true;
	if (marker.includes("[display] requesting ")) return false;
	return allowActive || row.turn_no > 1;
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
	const since=Date.now(), handled=new Set(), queue=new Map();
	let version,previous,initial=true,working=false;
	const apiEnabled=process.env.HOME_AGENT_SHOW!=="off";
	async function processQueue(){
		if(working||!queue.size) return;
		working=true;
		try {
			for (const [id,item] of queue) {
				if(item.after>Date.now())continue;
				const {row}=item;
				try {
					let marker="";
					try {marker=readFileSync(join(dir,"logs",id+".log"),"utf8").slice(0,8192);}
					catch {}
					if(!item.opened && shouldOpen(row,marker,item.active)){
						const status=await showDesktop("codex",row.thread);
						item.opened=true;
						log(status,row);
					}
					await withDesktop(bin,call=>syncThread(call,row));
					log("indexed",row);
					queue.delete(id);
				} catch(e) {
					log("retry-"+(e.code||"display"),row);
					if(++item.attempts>=4) {queue.delete(id);log("display-failed",row);}
					else item.after=Date.now()+item.attempts*3000;
				}
			}
		} finally {working=false;}
	}
	try {
		db.exec("PRAGMA busy_timeout=1500");
		log("monitor-"+process.pid+" supervisor-"+parent);
		for (;;) {
			try {process.kill(parent,0);} catch {break;}
			try {
				const current=db.prepare("PRAGMA data_version").get().data_version;
				if(current!==version) {
					const rows=snapshot(db),content=render(rows);
					if (content!==previous) {
						const temp=file+"."+process.pid+".tmp";
						writeFileSync(temp,content,{mode:0o600});
						renameSync(temp,file);
						previous=content;
					}
					for(const row of rows) {
						if(!apiEnabled||row.agent!=="codex"||!validId(row.job_id)||!validId(row.thread)||
							handled.has(row.job_id)||row.started_at<since && row.status!=="running")continue;
						handled.add(row.job_id);
						queue.set(row.job_id,{row,active:initial && row.status==="running",
							attempts:0,after:Date.now()+1000,opened:false});
					}
					version=current;initial=false;
				}
				await processQueue();
			} catch(e) {log("snapshot-"+(e.code||"failed"));}
			await delay(1700);
		}
	} finally {db.close();guard.close();}
}
if(import.meta.main) monitor(resolve(import.meta.dirname,".."),Number(process.argv[2]),
	process.env.CODEX_BIN).catch(e=>{console.error(e.code||"display unavailable");process.exitCode=1;});
