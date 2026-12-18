// A signed release is a fixed gzipped set of source files, never a shell command or URL.

import { fork } from "node:child_process";
import { createHash, sign, verify } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { startControl } from "./control.mjs";
import { api, maxBody } from "./protocol.mjs";
import { trust } from "./sessions.mjs";

export const modules = [
	"relay.mjs",
	"server.mjs",
	"protocol.mjs",
	"worker.mjs",
	"sessions.mjs",
	"agents.mjs",
	"cli.mjs",
	"updates.mjs",
	"control.mjs",
];
const digest = (str) => createHash("sha256").update(str).digest("hex");
const bytes = (body) => Buffer.from(`home-agent/windows-release/v1\n${body}`);
const lifetime = 30 * 86400000;
const maxUnpackedBytes = 1024 * 1024;

export function bundle(directory, revision, key, seq = Date.now()) {
	const files = Object.fromEntries(
		modules.map((name) => [name, readFileSync(join(directory, name), "utf8")]),
	);
	const raw = JSON.stringify(files);
	const gzip = gzipSync(raw, { level: 9 }).toString("base64url");
	const body = JSON.stringify({
		seq,
		revision,
		expires: seq + lifetime,
		target: "windows-worker-v3",
		sha256: digest(raw),
		gzip,
	});
	const envelope = {
		seq,
		body,
		signature: sign(null, bytes(body), key).toString("base64url"),
	};
	if (Buffer.byteLength(JSON.stringify(envelope)) > maxBody)
		throw Error("Release too large");
	return envelope;
}

export function validate(
	envelope,
	publicKey,
	{ now = Date.now(), floor = 0, installed = false } = {},
) {
	const { body, seq, signature } = envelope;
	if (
		typeof body !== "string" ||
		!Number.isSafeInteger(seq) ||
		seq <= floor ||
		!verify(
			null,
			bytes(body),
			trust(publicKey),
			Buffer.from(signature, "base64url"),
		)
	)
		throw Error("Untrusted or stale release");
	const m = JSON.parse(body);
	if (
		m.seq !== seq ||
		m.target !== "windows-worker-v3" ||
		!/^[a-f0-9]{40}$/.test(m.revision) ||
		m.expires !== seq + lifetime ||
		typeof m.gzip !== "string" ||
		(!installed && (seq > now + 300000 || now >= m.expires))
	)
		throw Error("Invalid release manifest or expiry");
	const rawBuf = gunzipSync(Buffer.from(m.gzip, "base64url"), {
		maxOutputLength: maxUnpackedBytes,
	});
	const raw = rawBuf.toString("utf8");
	if (digest(raw) !== m.sha256) throw Error("Invalid release checksum");
	const files = JSON.parse(raw);
	if (
		Object.keys(files).length !== modules.length ||
		!modules.every(
			(name) => typeof files[name] === "string" && files[name].length > 0,
		)
	)
		throw Error("Invalid release files");
	return { ...m, files };
}

const base = dirname(fileURLToPath(import.meta.url));

// The original launcher remains the rescue copy. The selected bundle is verified
// again and materialized into a fresh directory on each restart.
export async function supervise(config, dir, publicKey, args, initial) {
	const store = join(dir, `supervisor-${publicKey}`);
	mkdirSync(store, { recursive: true, mode: 0o700 });
	const path = join(store, "state.json");
	let state = existsSync(path)
		? JSON.parse(readFileSync(path, "utf8"))
		: { floor: 0 };
	const save = (next) => {
		const temp = `${path}.${process.pid}.tmp`;
		writeFileSync(temp, JSON.stringify(next), { mode: 0o600, flush: true });
		renameSync(temp, path);
		state = next;
	};
	function prepare(envelope, installed = false) {
		if (!envelope) return { root: base, revision: "bootstrap" };
		const m = validate(envelope, publicKey, {
			installed,
			floor: installed ? 0 : state.floor,
		});
		const root = mkdtempSync(join(store, "release-"));
		for (const name of modules)
			writeFileSync(join(root, name), m.files[name], {
				flag: "wx",
				mode: 0o600,
			});
		return { root, revision: m.revision, envelope };
	}
	let candidate,
		child,
		checking = false,
		again = false,
		retry,
		stopping = false,
		restart = false;
	let current,
		telemetry = {},
		lastBeat,
		health = "starting",
		assigned = new Set();

	const isIdle = () =>
		assigned.size === 0 &&
		(telemetry.running ?? 0) === 0 &&
		(telemetry.active ?? 0) === 0;

	function send(msg, proc = child) {
		if (proc?.connected)
			proc.send(msg, (err) => {
				if (err && !stopping) console.error("Worker IPC", err.message);
			});
	}
	function drain() {
		if (!child || health === "draining") return;
		health = "draining";
		send("drain");
	}
	function maybeSwapIfIdle() {
		if (candidate && health === "ready" && !stopping && isIdle()) {
			drain();
		}
	}
	const shutdown = () => {
		stopping = true;
		drain();
	};
	process.once("SIGTERM", shutdown);
	process.once("SIGINT", shutdown);

	async function check() {
		if (stopping || candidate) return;
		if (checking) {
			again = true;
			return;
		}
		checking = true;
		try {
			const offer = await api(config, "/release");
			if (!offer || offer.seq <= state.floor || stopping || candidate) return;
			candidate = prepare(offer);
			console.log(
				"Verified release",
				candidate.revision,
				isIdle() ? "activating now" : "queued for idle window",
			);
			maybeSwapIfIdle();
		} catch (e) {
			console.error("Update check failed", e.message);
			if (!stopping) {
				clearTimeout(retry);
				retry = setTimeout(check, 60000).unref();
			}
		} finally {
			checking = false;
			if (again) {
				again = false;
				void check();
			}
		}
	}

	const control = startControl(config, dir, store, publicKey, {
		initial,
		check,
		shutdown,
		snapshot: () => ({
			...telemetry,
			health:
				lastBeat && Date.now() - lastBeat > 8000 ? "unresponsive" : health,
			age: lastBeat ? Date.now() - lastBeat : null,
			pid: child?.pid,
			build: current?.revision ?? "none",
			candidate: candidate?.revision,
			failed: state.failed,
		}),
		restart: () => {
			if (child) {
				restart = true;
				if (health === "ready") drain();
			}
		},
		cancel: (target) => {
			if (child) send({ type: "cancel", target });
		},
		limit: (value) => {
			if (health === "ready") send({ type: "limit", limit: value });
		},
		offer: (ids) => {
			const pending = new Set(ids);
			for (const id of assigned) if (!pending.has(id)) assigned.delete(id);
			// While a candidate is queued and worker is busy, keep accepting normal jobs
			// so a multi-hour render does not stall unrelated tasks. Swap as soon as idle.
			if (health !== "ready" || stopping || restart) return;
			if (candidate && isIdle()) {
				drain();
				return;
			}
			for (const id of ids) assigned.add(id);
			if (ids.length) send({ type: "jobs", ids });
		},
	});

	function launch(build, trial) {
		return new Promise((resolve) => {
			current = build;
			lastBeat = undefined;
			telemetry = {};
			health = "starting";
			assigned = new Set();
			const proc = fork(join(build.root, "relay.mjs"), args, {
				cwd: build.root,
				execArgv: [],
				env: {
					...process.env,
					RELAY_DIR: dir,
					HOME_AGENT_BUILD: build.revision,
					HOME_AGENT_MANAGED: "1",
					HOME_AGENT_IPC: "2",
				},
				stdio: ["inherit", "inherit", "inherit", "ipc"],
			});
			child = proc;
			let ready = false;
			const deadline = setTimeout(() => {
				if (!ready) proc.kill("SIGKILL");
			}, 45000);
			const watchdog = setInterval(() => {
				if (!ready || Date.now() - lastBeat < 15000) return;
				if (isIdle()) {
					console.error("Unresponsive idle worker; restarting");
					restart = true;
					proc.kill("SIGKILL");
				}
			}, 2000);
			proc.on("error", (err) => console.error("Worker error", err.message));
			proc.on("message", (message) => {
				if (proc !== child || !message || typeof message !== "object") return;
				if (message.type === "done") {
					assigned.delete(message.id);
					if (typeof message.running === "number")
						telemetry = { ...telemetry, running: message.running, active: message.active };
					maybeSwapIfIdle();
					return;
				}
				if (!["ready", "heartbeat"].includes(message.type)) return;
				lastBeat = Date.now();
				telemetry = message;
				if (message.type === "heartbeat") {
					maybeSwapIfIdle();
					return;
				}
				if (ready || stopping) return;
				clearTimeout(deadline);
				if (trial) {
					try {
						save({
							current: build.envelope,
							previous: state.current,
							floor: build.envelope.seq,
						});
					} catch (err) {
						console.error("Cannot commit release", err.message);
						proc.kill();
						return;
					}
				}
				ready = true;
				health = "ready";
				console.log("Active worker", build.revision);
				const value = control.limit();
				if (value) send({ type: "limit", limit: value });
				if (restart || (candidate && isIdle())) drain();
				else {
					control.refresh();
					void check();
				}
			});
			proc.once("exit", () => {
				clearInterval(watchdog);
				clearTimeout(deadline);
			});
			proc.once("close", (code) => {
				clearInterval(watchdog);
				clearTimeout(deadline);
				health = "offline";
				child = undefined;
				lastBeat = undefined;
				resolve({ ready, code });
			});
		});
	}

	let failures = 0;
	try {
		let build = prepare(state.current, true),
			trial = false;
		while (!stopping) {
			const { ready, code } = await launch(build, trial);
			if (build.root !== base) {
				try {
					rmSync(build.root, { recursive: true, force: true, maxRetries: 3 });
				} catch {
					console.error("Could not remove old staging directory");
				}
			}
			if (stopping) return;
			if (!ready && trial) {
				console.error(
					"Candidate failed before activation, reverting",
					build.revision,
				);
				save({ ...state, floor: build.envelope.seq, failed: build.revision });
				build = prepare(state.current, true);
				trial = false;
				restart = false;
				continue;
			}
			if (!candidate && !restart) {
				failures = ready ? 1 : Math.min(5, failures + 1);
				console.error("Worker exited", code, "supervisor remains online");
				await pause(1000 * 2 ** failures);
			} else failures = 0;
			restart = false;
			trial = Boolean(candidate);
			build = candidate ?? prepare(state.current, true);
			candidate = undefined;
		}
	} finally {
		stopping = true;
		clearTimeout(retry);
		await control.close();
		process.off("SIGTERM", shutdown);
		process.off("SIGINT", shutdown);
	}
}
