// Presentation only. The signed worker owns execution and all writes to home.sqlite.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { join, isAbsolute, resolve } from "node:path";
import { appendFileSync, renameSync, writeFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { validId, validTopic } from "./protocol.mjs";

const sectionName = "Relay 远程任务";
const statusNames = { running: "执行中", done: "已完成", failed: "失败", cancelled: "已取消" };
const time = ms => new Date(ms).toLocaleString("sv-SE", {hour12:false});
const link = id => "codex://threads/" + id;
const safe = s => validTopic(s) ? s : "—";
const legacyName = /^Relay · \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u;
function needsTitle(t) {
	const name=t.name?.trim();
	if (!name || legacyName.test(name)) return true;
	// Some clients persist an automatic excerpt of the relay envelope.
	const prefix=name.replace(/(?:…|\.\.\.)$/u,"").trim();
	return /^来源 [a-f0-9-]{36} 本对话家中接力/u.test(prefix) &&
		t.preview?.trim().startsWith(prefix);
}

// Only a deliberate heading or a short work title may supply free text.
// Never copy the prompt, a project path, a transport ID or a timestamp.
export function projectTitle(row, preview="") {
	const text=String(preview ?? "").slice(0,3000);
	const clean = value => {
		if (!value || !/^[\p{L}\p{N} 《》·&（）()！!？，,。+×—_-]{1,36}$/u.test(value)
			|| /[a-zA-Z0-9_-]{20}|token|secret|password|密钥|密码|凭据|验证码|\d{7}/iu.test(value)
			|| value===row.topic) return "";
		return value;
	};
	const explicit=clean(text.match(/^【会话标题[：:]([^】\r\n]+)】/u)?.[1]?.trim());
	if (explicit) return explicit;
	const work=clean(text.match(/《([^《》\r\n]{1,32})》/u)?.[1]?.trim());
	const categories=[
		[/lookbook|定妆|造型/i,"角色造型"], [/stage|舞台|loop|灯效|\bfx\b/i,"舞台与灯效"],
		[/preferences|偏好|规则更新/i,"制作偏好"], [/渲染|render/i,"渲染任务"],
		[/\bmv\b|分镜|样片|影片|成片|剪辑/i,"视频制作"], [/分轨|混音|专辑/,"分轨与混音"],
		[/审片|验收|proof/i,"审片与验收"], [/建模|模型|资产|library/i,"模型与资产"],
		[/\bdj\b|角色|绑定/i,"角色制作"], [/教堂|church/i,"教堂场景"],
		[/网络|代理|health|vpn|连通/i,"连接检查"], [/同步|修复|排查|检查|故障/,"维护排查"],
		[/归档|备份|整理|清理/,"文件整理"], [/开发|代码|测试/,"开发与测试"]
	];
	const classify=s=>categories.find(([re])=>re.test(s))?.[1];
	const body=text.replace(/^来源 [a-f0-9-]{36} 本对话家中接力.*?不切其他 Agent。/u,"");
	const category=classify(row.topic.replace(/[-_]/g," ")) || classify(body);
	if (work) return "《"+work+"》"+(category?" · "+category:"");
	return (category || "远程任务")+" · "+row.thread.slice(-5);
}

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
			let t=byId.get(id);
			// Empty/interrupted turns can be readable but absent from thread/list.
			if (!t) {
				try {
					const {thread}=await call("thread/read",{threadId:id,includeTurns:false});
					if(thread.id!==id || thread.archived || thread.source!=="exec") continue;
					t=thread;
					if (!t.preview?.trim()) {
						names.set(id,t.name?.trim() || "空会话");
						continue;
					}
				} catch { continue; }
			}
			if (t?.name?.trim()) names.set(id,t.name);
			if (!t?.section?.id || (needsTitle(t) && t.section.name===sectionName))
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
		"执行中的会话由后台写入，可打开[只读进度](./Relay-Progress.html)。任务结束后可点击标题回到原会话。", "",
		"| 状态 | 任务 | 客户端 | 轮次 | 最近变化（本机时间） |",
		"| :--- | :--- | :--- | ---: | :--- |"];
	for (const r of latest) {
		const title = displayTitle(r,names);
		const label = r.agent === "codex" && validId(r.thread) && r.status==="running"
			? "["+title+"](./Relay-Progress.html#t-"+r.thread+")"
			: r.agent === "codex" && validId(r.thread)
			? "[" + title + "](" + link(r.thread) + ")" : title;
		lines.push("| " + [statusNames[r.status] || "待确认", label, safe(r.agent),
			r.turns, time(r.finished_at ?? r.started_at)].join(" | ") + " |");
	}
	return lines.join("\n") + "\n";
}

const html=s=>String(s).replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;");
// Only the first line of an assistant update. Never copy commands or link targets.
export function progressLines(log) {
	const result=[];
	for(const line of log.split(/\r?\n/)) {
		const match=/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) \[agent\] (.{1,400})$/u.exec(line);
		if (!match || !Number.isFinite(Date.parse(match[1]))) continue;
		const text=match[2].replace(/!?\[([^\]]*)\]\([^)]+\)/gu,"$1")
			.replace(/(?:https?:\/\/|file:|[a-z]:[\\/])\S+/giu,"…")
			.replace(/[\p{Cc}\p{Bidi_Control}*]/gu,"").trim();
		if(!text || /密钥|令牌|密码|凭据|验证码|token|cookie|authorization|bearer|password|secret|[a-zA-Z0-9_-]{28}/iu.test(text)) continue;
		result.push([time(Date.parse(match[1])),text]);
	}
	return result.slice(-4).reverse();
}

export function progressPage(rows,names,updates) {
	const projects=rows.filter(r=>r.pos===1 && r.agent==="codex" && validId(r.thread));
	const busy=new Set(rows.filter(r=>r.status==="running").map(r=>r.thread));
	const sections=projects.map(r=>{
		const title=html(Array.from(names.get(r.thread)||"等待命名").slice(0,72).join(""));
		const id=r.thread;
		const status=html(statusNames[r.status]||"待确认");
		if(!busy.has(id)) return '<div id="t-'+id+'"><span>'+status+'</span><a href="'+link(id)+'">'+title+'</a></div>';
		const updatesHtml=(updates.get(id)||[]).map(([at,text])=>'<p><time>'+html(at)+'</time>'+html(text)+'</p>').join("");
		return '<section id="t-'+id+'"><h2>'+title+'</h2>'+(updatesHtml||"<p>执行中，等待可显示的进度。</p>")+'</section>';
	});
	return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'+
		'<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'">'+
		'<meta http-equiv="refresh" content="30"><title>Relay · 只读进度</title>'+
		'<style>body{max-width:850px;margin:40px auto;padding:0 5%;font:16px/1.65 system-ui;color:#e1e8f2;background:#10161f;overflow-wrap:anywhere}h1{margin:0}h2{font-size:20px;margin:0}section{background:#1a2433;padding:20px 26px;border-radius:14px;margin:20px 0}p{margin:12px 0 0}time,span,small{color:#a1afc5;font-size:14px}time{display:block}span{margin-right:16px}a{color:#88dccc}div{padding:10px 0;border-bottom:1px solid #273447}:target{outline:2px solid #88dccc}</style>'+
		'<h1>Relay 任务进度</h1><small>本机只读 · 每 30 秒刷新 · 每个执行中任务显示最近四条简报的首行。任务结束后，点击标题打开原对话。</small>'+
		sections.join("\n")+'</html>';
}

function writeAtomic(file,content) {
	const temp=file+"."+process.pid+".tmp";
	writeFileSync(temp,content,{mode:0o600});
	renameSync(temp,file);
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
	// Recheck both views before writing. Preserve typed names and custom sections.
	if (needsTitle(entry) && needsTitle(t) && entry.section.name===sectionName &&
		(!t.section || t.section.name===sectionName) &&
		Number.isFinite(row.started_at) && Date.now()-row.started_at>=15000) {
		const name=projectTitle(row,t.preview);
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
	const recent=new Map();
	let lastPage;
	function updateProgress(){
		const live=new Set(), updates=new Map();
		for(const row of rows){
			if(row.pos!==1 || row.status!=="running" || row.agent!=="codex" ||
				!validId(row.job_id) || !validId(row.thread)) continue;
			const file=join(dir,"logs",row.job_id+".log");
			live.add(file);
			try {
				const stat=statSync(file);
				if(!stat.isFile() || stat.size>2*1024*1024+1024) continue;
				const key=stat.size+":"+stat.mtimeMs;
				if(recent.get(file)?.key!==key)
					recent.set(file,{key,lines:progressLines(readFileSync(file,"utf8"))});
				updates.set(row.thread,recent.get(file).lines);
			} catch { /* No progress yet. */ }
		}
		for(const file of recent.keys()) if(!live.has(file)) recent.delete(file);
		const page=progressPage(rows,names,updates);
		if(page!==lastPage) {
			writeAtomic(join(dir,"Relay-Progress.html"),page);
			lastPage=page;
		}
	}
	let version,previous,initial=true,rows=[],names=new Map();
	let titleRefresh=0;
	function updateList() {
		const content=render(rows,names);
		if (content===previous) return;
		writeAtomic(file,content);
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
				try { updateProgress(); } catch { log("progress-unavailable"); }
			} catch(e) {log("snapshot-"+(e.code||"failed"));}
			await delay(1700);
		}
	} finally {db.close();guard.close();}
}
if(import.meta.main) monitor(resolve(import.meta.dirname,".."),Number(process.argv[2]),
	process.env.CODEX_BIN).catch(e=>{console.error(e.code||"display unavailable");process.exitCode=1;});
