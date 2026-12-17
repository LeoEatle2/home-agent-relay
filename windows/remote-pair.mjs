// The owner relays a public request to the Mac and a sealed response back.
// The existing pairing password is only ever passed to pair.mjs via stdin.
import { spawnSync } from "node:child_process";
import {
	createPrivateKey,
	createPublicKey,
	diffieHellman,
	generateKeyPairSync,
	hkdfSync,
} from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const client = existsSync(join(here, "protocol.mjs"));
const { seal, open } = await import(
	client ? "./protocol.mjs" : "../protocol.mjs"
);
const [mode, value = ""] = process.argv.slice(2);
const home =
	process.env.RELAY_DIR ||
	(mode === "approve"
		? join(homedir(), ".home-relay")
		: join(
				process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"),
				"HomeCodexRelay",
			));
const file = join(home, "pending-pair.pem");
const label = "home-codex-pair/v1";
const encode = (key) => key.export({ format: "jwk" }).x;
function derive(priv, peer) {
	const pub = createPublicKey({
		key: { kty: "OKP", crv: "X25519", x: peer },
		format: "jwk",
	});
	if (encode(pub) !== peer) throw Error("Invalid public key");
	const secret = diffieHellman({ privateKey: priv, publicKey: pub });
	return {
		key: Buffer.from(hkdfSync("sha256", secret, "", label, 32)).toString(
			"base64url",
		),
	};
}

function run() {
	if (mode === "approve") {
		const request = /^HCR1-([A-Za-z0-9_-]{43})$/.exec(value);
		if (!request)
			throw Error("Expected an HCR1- request from your own Windows device");
		const { privateKey, publicKey } = generateKeyPairSync("x25519");
		const pass = readFileSync(join(home, "windows-pairing.txt"), "utf8").trim();
		const box = seal(derive(privateKey, request[1]), label, {
			pass,
			until: Date.now() + 30 * 60 * 1000,
		});
		console.log(`HCA1-${encode(publicKey)}.${box}`);
		return;
	}
	if (!["request", "accept"].includes(mode))
		throw Error("Use request, approve HCR1-..., or accept HCA1-...");
	if (!existsSync(join(here, "pair.json")))
		throw Error("Put remote-pair.mjs next to the extracted pair.json");
	if (existsSync(join(home, "home.json")))
		throw Error("Already paired. Run node check.mjs instead.");
	if (mode === "request") {
		mkdirSync(home, { recursive: true, mode: 0o700 });
		if (!existsSync(file)) {
			const { privateKey } = generateKeyPairSync("x25519");
			writeFileSync(file, privateKey.export({ type: "pkcs8", format: "pem" }), {
				flag: "wx",
				mode: 0o600,
			});
		}
		console.log(`HCR1-${encode(createPublicKey(readFileSync(file)))}`);
		return;
	}
	const response = /^HCA1-([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{40,500})$/.exec(
		value,
	);
	if (!response || !existsSync(file))
		throw Error("Missing pending request or invalid response");
	const { pass, until } = open(
		derive(createPrivateKey(readFileSync(file)), response[1]),
		label,
		response[2],
	);
	if (!Number.isSafeInteger(until) || until < Date.now())
		throw Error("Response expired. Request a new approval.");
	const child = spawnSync(process.execPath, ["pair.mjs"], {
		cwd: here,
		env: { ...process.env, RELAY_DIR: home },
		input: pass,
		stdio: ["pipe", "inherit", "inherit"],
		timeout: 30000,
	});
	if (child.status !== 0)
		throw Error(
			"Pairing failed. Keep the pending request and check the network and package.",
		);
	unlinkSync(file);
}
try {
	run();
} catch (e) {
	console.error(e.message);
	process.exitCode = 1;
}
