// Only the supervisor subscribes. The child receives task IDs, never control requests.

import { closeSync, existsSync, openSync, readSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { cliAgents, killTree } from "./cli.mjs";
import {
	api,
	bell,
	hash,
	open,
	printable,
	seal,
	secret,
	subscribe,
	validId,
} from "./protocol.mjs";
import { controlActions, trust, verified } from "./sessions.mjs";

function queryWorkerDb(dbFile, fn) {
	if (!existsSync(dbFile)) return null;
	let db;
	try {
		db = new DatabaseSync(dbFile, { readOnly: true });
		db.exec("PRAGMA busy_timeout=1000");
		return fn(db);
	} catch {
		return null;
	} finally {
		db?.close();
	}
}

function formatDuration(ms) {
	const s = Math.max(0, Math.floor(ms / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m${s % 60}s`;
	return `${Math.floor(m / 60)}h${m % 60}m`;
}

function readTail(file, maxLines) {
	if (!existsSync(file)) return null;
	const size = statSync(file).size;
	const chunkBytes = Math.min(size, 96 * 1024);
	const buf = Buffer.alloc(chunkBytes);
	const fd = openSync(file, "r");
	try {
		readSync(fd, buf, 0, chunkBytes, size - chunkBytes);
	} finally {
		closeSync(fd);
	}
	let text = buf.toString("utf8");
	if (chunkBytes < size) {
		const nl = text.indexOf("\n");
		if (nl !== -1) text = text.slice(nl + 1);
	}
	const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
	return lines.slice(-maxLines).join("\n");
}

export function startControl(config, dir, store, publicKey, actions) {
	const guard = new DatabaseSync(join(store, "supervisor-lock.sqlite"));
	try {
		guard.exec("BEGIN IMMEDIATE");
	} catch {
		guard.close();
		throw Error("Supervisor already running");
	}
	const db = new DatabaseSync(join(store, "controls.sqlite"));
	db.exec(
		"CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, claim TEXT, result TEXT); CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT)",
	);
	const workerDb = join(dir, "home.sqlite");
	const logDir = join(dir, "logs");
	const key = trust(publicKey),
		stop = new AbortController(),
		wake = bell();
	const normal = new Set(),
		inflight = new Map();
	const limit = () =>
		db.prepare("SELECT value FROM settings WHERE name='parallel'").get()?.value;
	const setLimit = (value) =>
		db
			.prepare("INSERT OR REPLACE INTO settings VALUES('parallel',?)")
			.run(String(value));
	if (actions.initial !== undefined) setLimit(actions.initial);

	function status() {
		const s = actions.snapshot();
		return `supervisor=${process.pid}; events=sse; owner=supervisor; updates=signed; worker=${s.health}; pid=${s.pid ?? "none"}; heartbeatMs=${s.age ?? "unknown"}; build=${s.build}; pendingBuild=${s.candidate ?? "none"}; failedBuild=${s.failed ?? "none"}; parallel=${limit() ?? s.parallel ?? "unknown"}; running=${s.running ?? "unknown"}; active=${s.active ?? "unknown"}`;
	}

	function listTasks(maxRows) {
		const rows = queryWorkerDb(workerDb, (wdb) =>
			wdb
				.prepare(
					"SELECT job_id, topic, agent, status, pid, thread, cwd, started_at, finished_at, summary FROM tasks ORDER BY CASE WHEN status='running' THEN 0 ELSE 1 END, started_at DESC LIMIT ?",
				)
				.all(maxRows),
		);
		if (!rows || rows.length === 0) return "暂无任务记录";
		const now = Date.now();
		return rows
			.map((r) => {
				const elapsed = formatDuration((r.finished_at ?? now) - r.started_at);
				const parts = [
					`[${r.status}]`,
					`topic=${r.topic}`,
					`agent=${r.agent}`,
					`id=${r.job_id}`,
					`elapsed=${elapsed}`,
					...(r.pid ? [`pid=${r.pid}`] : []),
					...(r.thread ? [`thread=${r.thread}`] : []),
					...(r.cwd ? [`cwd=${r.cwd}`] : []),
				];
				const line = parts.join(" ");
				return r.summary
					? `${line}\n  ${printable(r.summary).replace(/\s+/g, " ").slice(0, 140)}`
					: line;
			})
			.join("\n");
	}

	function readTaskLogs(target, tail) {
		let jobId = validId(target) ? target : null;
		let meta;
		if (!jobId) {
			meta = queryWorkerDb(workerDb, (wdb) =>
				wdb
					.prepare(
						"SELECT job_id, topic, agent, status, pid FROM tasks WHERE topic=? ORDER BY started_at DESC LIMIT 1",
					)
					.get(target),
			);
			jobId = meta?.job_id ?? null;
		} else {
			meta = queryWorkerDb(workerDb, (wdb) =>
				wdb
					.prepare(
						"SELECT job_id, topic, agent, status, pid FROM tasks WHERE job_id=?",
					)
					.get(jobId),
			);
		}
		if (!jobId) return `找不到匹配的任务日志：${target}`;
		const content = readTail(join(logDir, `${jobId}.log`), tail);
		const header = meta
			? `# job=${meta.job_id} topic=${meta.topic} agent=${meta.agent} status=${meta.status}${meta.pid ? ` pid=${meta.pid}` : ""}`
			: `# job=${jobId}`;
		if (!content) return `${header}\n(暂无日志输出)`;
		const text = `${header}\n${content}`;
		return Buffer.byteLength(text) > 140000
			? `${header}\n${content.slice(-24000)}`
			: text;
	}

	function cancelTask(target) {
		const snap = actions.snapshot();
		const runningRows =
			queryWorkerDb(workerDb, (wdb) =>
				wdb
					.prepare(
						"SELECT job_id, topic, pid FROM tasks WHERE status='running' AND (job_id=? OR topic=?)",
					)
					.all(target, target),
			) ?? [];
		const liveTasks = Array.isArray(snap.tasks)
			? snap.tasks.filter((t) => t.id === target || t.topic === target)
			: [];
		actions.cancel(target);
		// If worker is unresponsive or did not see the child yet, also kill known PIDs directly.
		if (snap.health !== "ready") {
			for (const r of runningRows) if (r.pid) killTree(r.pid);
		}
		const matched = new Map();
		for (const t of liveTasks)
			matched.set(t.id, `id=${t.id} topic=${t.topic}${t.pid ? ` pid=${t.pid}` : ""}`);
		for (const r of runningRows)
			if (!matched.has(r.job_id))
				matched.set(
					r.job_id,
					`id=${r.job_id} topic=${r.topic}${r.pid ? ` pid=${r.pid}` : ""}`,
				);
		if (matched.size === 0)
			return `未找到运行中的任务：${target}（可能已完成或不存在）`;
		return `已发送取消指令：\n${[...matched.values()].join("\n")}`;
	}

	async function command(task) {
		if (task.action === "mac-inbox-v1") {
			const { exchange } = await import("./mac-mail.mjs");
			return JSON.stringify(await exchange(store, task, stop.signal));
		}
		if (task.action === "restart") {
			actions.restart();
			return `Worker restart requested; ${status()}`;
		}
		if (task.action === "parallel") {
			setLimit(task.limit);
			actions.limit(task.limit);
			return status();
		}
		if (task.action === "ps") return listTasks(task.limit);
		if (task.action === "logs") return readTaskLogs(task.target, task.tail);
		if (task.action === "cancel") return cancelTask(task.target);
		if (task.action === "probe") {
			const cli = await cliAgents();
			const routes = cli.map((s) => s.split("@")[0]);
			return `v5 cli-only; ${status()}; agents=${routes.join(",") || "none"}; cli=${cli.join(",") || "none"}; chat=auto; cwd=supported; controls=status,probe,ps,logs,cancel,parallel,restart`;
		}
		return status();
	}

	async function reply(job, task) {
		const { id } = job;
		db.prepare("INSERT OR IGNORE INTO receipts(id,claim) VALUES(?,?)").run(
			id,
			secret(),
		);
		const row = db.prepare("SELECT * FROM receipts WHERE id=?").get(id);
		if (job.claim && job.claim !== hash(row.claim)) return;
		const path = `/jobs/${id}`;
		await api(config, path, { claim: row.claim });
		if (!row.result) {
			let answer;
			if (task.action === "restart") {
				db.prepare("UPDATE receipts SET result=? WHERE id=?").run(
					seal(config, `result/${id}`, {
						ok: false,
						text: "Restart interrupted; check status",
					}),
					id,
				);
			}
			try {
				answer = { ok: true, text: await command(task) };
			} catch (err) {
				answer = {
					ok: false,
					text: `Supervisor command failed: ${printable(err?.message || err)}`,
				};
			}
			row.result = seal(config, `result/${id}`, answer);
			db.prepare("UPDATE receipts SET result=? WHERE id=?").run(row.result, id);
		}
		await api(config, path, { claim: row.claim, result: row.result });
	}

	let retry;
	const later = () => {
		if (!retry && !stop.signal.aborted)
			retry = setTimeout(() => {
				retry = null;
				wake.ring();
			}, 3000);
	};

	async function scan() {
		const ids = await api(config, "/pending");
		if (!Array.isArray(ids) || !ids.every(validId))
			throw Error("Invalid pending list");
		const fresh = new Set(ids);
		for (const id of normal) if (!fresh.has(id)) normal.delete(id);
		for (const id of ids) {
			if (stop.signal.aborted) return;
			if (normal.has(id) || inflight.has(id)) continue;
			const job = await api(config, `/pending/${id}`);
			if (!job || job.id !== id) continue;
			let task;
			try {
				task = verified(key, id, open(config, `request/${id}`, job.request));
			} catch {
				/* worker rejects unauthenticated jobs */
			}
			if (!controlActions.has(task?.action)) {
				normal.add(id);
				continue;
			}
			if (
				job.claim &&
				!db.prepare("SELECT id FROM receipts WHERE id=?").get(id)
			) {
				normal.add(id);
				continue;
			}
			const result = reply(job, task)
				.catch(later)
				.finally(() => inflight.delete(id));
			inflight.set(id, result);
		}
		actions.offer(ids.filter((id) => normal.has(id)));
	}

	const stream = subscribe(config, "/events", stop.signal, (event) => {
		if (event === "ready") {
			try {
				writeFileSync(join(store, "last-sse-ready.json"),
					JSON.stringify({ pid: process.pid, readyAt: new Date().toISOString() }), { mode: 0o600 });
			} catch (err) { console.error("SSE status", err.code); }
		}
		if (event === "ready" || event === "release") actions.check();
		if (event !== "release") wake.ring();
	}).catch((err) => {
		console.error("Supervisor SSE", err.message);
		actions.shutdown();
	});
	const pump = (async () => {
		while (!stop.signal.aborted) {
			await wake.wait();
			if (stop.signal.aborted) break;
			try {
				await scan();
			} catch (e) {
				console.error("Supervisor queue", e.message);
				later();
			}
		}
	})();
	return {
		limit,
		refresh: wake.ring,
		async close() {
			stop.abort();
			wake.ring();
			clearTimeout(retry);
			await Promise.all([stream, pump]);
			await Promise.allSettled(inflight.values());
			db.close();
			guard.close();
		},
	};
}
