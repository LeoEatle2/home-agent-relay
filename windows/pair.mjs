import { randomBytes, scryptSync } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { api, open, seal } from "./protocol.mjs";

const label = "windows-setup/v1";
const folder = process.env.RELAY_DIR;
if (!folder) throw Error("Missing RELAY_DIR");
const save = (name, data) =>
	writeFileSync(name, data, { flag: "wx", mode: 0o600 });
const derive = (pass, salt) => ({
	key: scryptSync(pass, salt, 32).toString("base64url"),
});

if (process.argv[2] === "pack") {
	const config = JSON.parse(readFileSync(join(folder, "home.json"), "utf8"));
	if (!config.ca) throw Error("Verify VM certificate first");
	const pass = randomBytes(16).toString("hex").match(/.{8}/g).join("-");
	const salt = randomBytes(16).toString("hex");
	const box = seal(derive(pass, salt), label, config);
	save("endpoint.json", JSON.stringify({ url: config.url, ca: config.ca }));
	save("pair.json", JSON.stringify({ salt, box }));
	save(join(folder, "windows-pairing.txt"), `${pass}\n`);
} else {
	const pass = readFileSync(0, "utf8").trim();
	const { salt, box } = JSON.parse(readFileSync("pair.json", "utf8"));
	let config;
	try {
		config = open(derive(pass, salt), label, box);
	} catch {
		console.error("Incorrect pairing code or modified file.");
		process.exit(1);
	}
	await api(config, "/next");
	mkdirSync(folder, { recursive: true, mode: 0o700 });
	save(join(folder, "home.json"), JSON.stringify(config));
	console.log("Relay certificate and worker authentication verified.");
}
