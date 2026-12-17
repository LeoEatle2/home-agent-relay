import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { api, secret } from "./protocol.mjs";

const info = JSON.parse(readFileSync("endpoint.json", "utf8"));
const { hostname } = new URL(info.url);
try {
	const start = Date.now();
	await new Promise((resolve, reject) => {
		const s = createConnection({ host: hostname, port: 443 });
		s.setTimeout(10000, () => s.destroy(Error("TCP timeout")));
		s.once("error", reject);
		s.once("connect", () => {
			s.destroy();
			resolve();
		});
	});
	console.log("TCP 443 OK", Date.now() - start, "ms");
	const begin = Date.now();
	try {
		await api({ ...info, token: secret() }, "/next");
		throw Error("Unexpected response without a valid credential");
	} catch (err) {
		if (!err.message.endsWith("HTTP 401")) throw err;
		console.log(
			"TLS OK. Expected HTTP 401 with dummy credential.",
			Date.now() - begin,
			"ms",
		);
	}
	if (process.env.LOCALAPPDATA) {
		let config;
		try {
			config = JSON.parse(
				readFileSync(
					`${process.env.LOCALAPPDATA}/HomeCodexRelay/home.json`,
					"utf8",
				),
			);
		} catch (err) {
			if (err.code !== "ENOENT") throw err;
		}
		if (config) {
			if (config.url !== info.url || config.ca !== info.ca)
				throw Error("Pairing belongs to a different endpoint");
			await api(config, "/next");
			console.log("Worker authentication OK. No jobs claimed.");
		} else console.log("No pairing yet. Run Start.cmd when ready.");
	}
} catch (err) {
	console.error("Check failed:", err.code || "", err.message);
	process.exitCode = 1;
}
