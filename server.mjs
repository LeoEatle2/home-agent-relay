import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { DatabaseSync } from "node:sqlite";
import { hash, maxBody, validId } from "./protocol.mjs";

export function relay(config, file, tls) {
	const db = new DatabaseSync(file);
	db.exec(`CREATE TABLE IF NOT EXISTS jobs (
    id TEXT UNIQUE, created INTEGER, request TEXT, claim TEXT, result TEXT
  )`);
	db.exec(
		"CREATE TABLE IF NOT EXISTS releases (slot INTEGER PRIMARY KEY, seq INTEGER, envelope TEXT)",
	);
	const subscribers = new Map();
	function safeWrite(res, chunk) {
		if (res.destroyed || res.writableEnded || res.writableLength > 65536) {
			subscribers.delete(res);
			res.destroy();
			return;
		}
		try {
			res.write(chunk);
		} catch {
			subscribers.delete(res);
			res.destroy();
		}
	}
	function broadcast(target, event) {
		for (const [res, channel] of subscribers)
			if (channel === target) safeWrite(res, `data: ${event}\n\n`);
	}
	const heartbeat = setInterval(() => {
		for (const res of subscribers.keys()) safeWrite(res, ": ping\n\n");
	}, 25000).unref();
	const prune = () =>
		db
			.prepare("DELETE FROM jobs WHERE created < ?")
			.run(Date.now() - 7 * 86400000);
	prune();
	const timer = setInterval(prune, 3600000).unref();
	const listen = tls ? createSecureServer : createServer;
	const server = listen(
		{ ...tls, requestTimeout: 15000, headersTimeout: 10000 },
		async (req, res) => {
			function reply(code, value = {}) {
				res.writeHead(code, {
					"Content-Type": "application/json",
					"Cache-Control": "no-store",
				});
				res.end(JSON.stringify(value));
			}
			try {
				const auth = /^Bearer (\S{43})$/.exec(req.headers.authorization ?? "");
				const allowed = (key) =>
					auth &&
					timingSafeEqual(Buffer.from(hash(auth[1])), Buffer.from(config[key]));
				const sender = allowed("sender");
				if (!sender && !allowed("home")) return reply(401);
				const route = req.url;
				const post = req.method === "POST";
				if (!post && req.method !== "GET") return reply(405);
				if (!post && (route === "/events" || route.startsWith("/events/"))) {
					const target = route === "/events" ? "worker" : route.slice(8);
					if (sender ? !validId(target) : route !== "/events")
						return reply(403);
					if (subscribers.size >= 256) return reply(503);
					res.writeHead(200, {
						"Content-Type": "text/event-stream",
						"Cache-Control": "no-store, no-transform",
						"X-Accel-Buffering": "no",
					});
					subscribers.set(res, target);
					res.once("close", () => subscribers.delete(res));
					res.write("data: ready\n\n");
					return;
				}
				if (route === "/release" && !post) {
					const row = db
						.prepare("SELECT envelope FROM releases WHERE slot=1")
						.get();
					return reply(200, row ? JSON.parse(row.envelope) : null);
				}
				if (!sender && !post && route === "/next") {
					const job = db
						.prepare(
							"SELECT id, request, claim FROM jobs WHERE result IS NULL ORDER BY rowid LIMIT 1",
						)
						.get();
					return reply(200, job ?? null);
				}
				// Only the worker can read pending ciphertexts. The 5000-job cap
				// bounds the UUID list to 195001 bytes. Topics stay encrypted.
				if (!sender && !post && route === "/pending") {
					const ids = db
						.prepare("SELECT id FROM jobs WHERE result IS NULL ORDER BY rowid")
						.all();
					return reply(
						200,
						ids.map((row) => row.id),
					);
				}
				if (!sender && !post && route.startsWith("/pending/")) {
					const id = route.slice(9);
					if (!validId(id)) return reply(404);
					const job = db
						.prepare(
							"SELECT id,request,claim FROM jobs WHERE id=? AND result IS NULL",
						)
						.get(id);
					return reply(200, job ?? null);
				}
				const id = route.startsWith("/jobs/") && route.slice(6);
				if (route === "/release" && !sender) return reply(403);
				if (route !== "/release" && !validId(id)) return reply(404);
				if (!post) {
					if (!sender) return reply(403);
					const row = db
						.prepare("SELECT claim, result FROM jobs WHERE id=?")
						.get(id);
					return row
						? reply(200, {
								status: row.result ? "done" : row.claim ? "claimed" : "queued",
								result: row.result,
							})
						: reply(404);
				}
				let n = 0;
				const chunks = [];
				for await (const chunk of req) {
					n += chunk.length;
					if (n > maxBody) return reply(413);
					chunks.push(chunk);
				}
				const data = JSON.parse(Buffer.concat(chunks).toString());
				const box = (v) => typeof v === "string" && /^[\w-]{40,}$/.test(v);
				if (route === "/release") {
					if (
						!Number.isSafeInteger(data?.seq) ||
						data.seq <= 0 ||
						!box(data.signature) ||
						typeof data.body !== "string"
					)
						return reply(400);
					const changed = db
						.prepare(
							"INSERT INTO releases VALUES(1,?,?) ON CONFLICT(slot) DO UPDATE SET seq=excluded.seq,envelope=excluded.envelope WHERE excluded.seq>releases.seq",
						)
						.run(data.seq, JSON.stringify(data));
					if (!changed.changes) return reply(409);
					broadcast("worker", "release");
					return reply(201);
				}
				if (sender) {
					if (!box(data?.request)) return reply(400);
					const old = db.prepare("SELECT request FROM jobs WHERE id=?").get(id);
					if (old) return reply(old.request === data.request ? 200 : 409);
					if (db.prepare("SELECT count(*) AS n FROM jobs").get().n >= 5000)
						return reply(429);
					db.prepare("INSERT INTO jobs(id,created,request) VALUES(?,?,?)").run(
						id,
						Date.now(),
						data.request,
					);
					broadcast("worker", "work");
					return reply(201);
				}
				if (!box(data?.claim) || data.claim.length !== 43) return reply(400);
				if (data.result === undefined) {
					const changed = db
						.prepare(
							"UPDATE jobs SET claim=? WHERE id=? AND result IS NULL AND (claim IS NULL OR claim=?)",
						)
						.run(hash(data.claim), id, hash(data.claim));
					return reply(changed.changes ? 200 : 409);
				}
				if (!box(data.result)) return reply(400);
				const changed = db
					.prepare(
						"UPDATE jobs SET result=? WHERE id=? AND claim=? AND (result IS NULL OR result=?)",
					)
					.run(data.result, id, hash(data.claim), data.result);
				if (changed.changes) broadcast(id, "result");
				return reply(changed.changes ? 200 : 409);
			} catch (e) {
				reply(e instanceof SyntaxError ? 400 : 500);
			}
		},
	);
	server.on("close", () => {
		clearInterval(timer);
		clearInterval(heartbeat);
		db.close();
	});
	return server;
}
