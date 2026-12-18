// A signed release is a fixed set of source files, never a shell command or URL.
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
import { fileURLToPath } from "node:url";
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
	"desktop.mjs",
	"desktop.ps1",
	"updates.mjs",
	"coordinator.mjs",
];
const digest = (str) => createHash("sha256").update(str).digest("hex");
const bytes = (body) => Buffer.from(`home-agent/windows-release/v1\n${body}`);
const lifetime = 30 * 86400000;
export function bundle(directory, revision, key, seq = Date.now()) {
	const files = Object.fromEntries(
		modules.map((name) => [name, readFileSync(join(directory, name), "utf8")]),
	);
	const body = JSON.stringify({
		seq,
		revision,
		expires: seq + lifetime,
		target: "windows-worker-v1",
		sha256: digest(JSON.stringify(files)),
		files,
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
		m.target !== "windows-worker-v1" ||
		!/^[a-f0-9]{40}$/.test(m.revision) ||
		m.expires !== seq + lifetime ||
		(!installed && (seq > now + 300000 || now >= m.expires))
	)
		throw Error("Invalid release manifest or expiry");
	if (
		Object.keys(m.files).length !== modules.length ||
		!modules.every(
			(name) => typeof m.files[name] === "string" && m.files[name].length > 0,
		) ||
		digest(JSON.stringify(m.files)) !== m.sha256
	)
		throw Error("Invalid release files");
	return m;
}
const base = dirname(fileURLToPath(import.meta.url));
// The original launcher remains the rescue copy. The selected bundle is verified
// again and materialized into a fresh directory on each restart.
export async function supervise(config, dir, publicKey, args) {
	const store = join(dir, `updates-${publicKey}`);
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
		checking = false,
		again = false,
		retry,
		child,
		stopping = false;
	const shutdown = () => {
		stopping = true;
		if (child?.connected) child.send("drain");
	};
	process.once("SIGTERM", shutdown);
	process.once("SIGINT", shutdown);
	async function check() {
		if (checking) {
			again = true;
			return;
		}
		checking = true;
		const owner = child;
		try {
			const offer = await api(config, "/release");
			if (
				!offer ||
				offer.seq <= state.floor ||
				owner !== child ||
				stopping ||
				candidate
			)
				return;
			const prepared = prepare(offer);
			console.log(
				"Verified release",
				prepared.revision,
				"waiting for active tasks",
			);
			candidate = prepared;
			if (owner.connected) owner.send("drain");
		} catch (err) {
			console.error("Update check failed", err.message);
			if (!stopping && owner === child && !candidate) {
				clearTimeout(retry);
				retry = setTimeout(check, 60000).unref();
			}
		} finally {
			checking = false;
			if (again) {
				again = false;
				if (!candidate && !stopping) void check();
			}
		}
	}
	function launch(build, trial) {
		return new Promise((resolve) => {
			let ready = false;
			child = fork(join(build.root, "relay.mjs"), args, {
				cwd: build.root,
				execArgv: [],
				env: {
					...process.env,
					RELAY_DIR: dir,
					HOME_AGENT_BUILD: build.revision,
					HOME_AGENT_MANAGED: "1",
				},
				stdio: ["inherit", "inherit", "inherit", "ipc"],
			});
			const proc = child;
			// Before activation the candidate cannot claim a task. Never time out a running Agent.
			const deadline = setTimeout(() => {
				if (trial && !ready) proc.kill();
			}, 45000);
			proc.on("error", (e) => console.error("Worker error", e.message));
			proc.on("message", (msg) => {
				if (msg === "ready" && !ready && !stopping) {
					clearTimeout(deadline);
					if (trial) {
						try {
							save({
								current: build.envelope,
								previous: state.current,
								floor: build.envelope.seq,
							});
						} catch (e) {
							console.error("Cannot commit release", e.message);
							proc.kill();
							return;
						}
					}
					ready = true;
					proc.send("activate");
					console.log("Active worker", build.revision);
					void check();
				} else if (msg === "check" && ready && !stopping && !candidate)
					void check();
			});
			proc.once("close", (code) => {
				clearTimeout(deadline);
				clearTimeout(retry);
				resolve({ ready, code });
			});
		});
	}
	let build = prepare(state.current, true),
		trial = false;
	while (!stopping) {
		const { ready, code } = await launch(build, trial);
		if (build.root !== base)
			rmSync(build.root, { recursive: true, force: true, maxRetries: 3 });
		if (stopping) return;
		if (!ready && trial) {
			console.error(
				"Candidate failed before activation, reverting",
				build.revision,
			);
			save({ ...state, floor: build.envelope.seq, failed: build.revision });
			build = prepare(state.current, true);
			trial = false;
			continue;
		}
		if (!candidate || !ready || code !== 0)
			throw Error(
				"Worker exited unexpectedly. Check the visible worker terminal.",
			);
		build = candidate;
		candidate = undefined;
		trial = true;
	}
}
