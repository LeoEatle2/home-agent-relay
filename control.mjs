// Only the supervisor subscribes. The child receives task IDs, never control requests.

import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { cliAgents } from "./cli.mjs";
import { desktopAgents } from "./desktop.mjs";
import {
	api,
	bell,
	hash,
	open,
	seal,
	secret,
	subscribe,
	validId,
} from "./protocol.mjs";
import { trust, verified } from "./sessions.mjs";

export function startControl(config, store, publicKey, actions) {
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
		return `supervisor=${process.pid}; events=sse; owner=supervisor; updates=signed; worker=${s.health}; pid=${s.pid ?? "none"}; heartbeatMs=${s.age ?? "unknown"}; build=${s.build}; pendingBuild=${s.candidate ?? "none"}; failedBuild=${s.failed ?? "none"}; parallel=${limit() ?? s.parallel ?? "unknown"}; running=${s.running ?? "unknown"}; active=${s.active ?? "unknown"}; desktopWaiting=${s.waiting ?? "unknown"}; desktopBackground=${s.background ?? "unknown"}`;
	}
	async function command(task) {
		if (task.action === "restart") {
			actions.restart();
			return `Worker restart requested; ${status()}`;
		}
		if (task.action === "parallel") {
			setLimit(task.limit);
			actions.limit(task.limit);
			return status();
		}
		if (task.action === "probe") {
			const [windows, cli] = await Promise.all([desktopAgents(), cliAgents()]);
			const routes = [
				...cli.map((s) => s.split("@")[0]),
				...windows.filter((n) => !["codex", "kimi"].includes(n)),
			];
			return `v4 hybrid; ${status()}; agents=${routes.join(",") || "none"}; cli=${cli.join(",") || "none"}; desktop=${windows.join(",") || "none"}; codexDesktop=indexed-parallel; chat=auto; coordinator=codex`;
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
				// On an interrupted restart never perform a second restart for the same ID.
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
			} catch {
				answer = { ok: false, text: "Supervisor command failed" };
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
			if (!["probe", "status", "restart", "parallel"].includes(task?.action)) {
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
