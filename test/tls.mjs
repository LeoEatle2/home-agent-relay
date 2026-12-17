import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { api, hash, secret } from "../protocol.mjs";
import { relay } from "../server.mjs";

const cert = readFileSync(process.argv[2], "utf8");
const key = readFileSync(process.argv[3]);
const token = secret();
const srv = relay({ sender: hash(secret()), home: hash(token) }, ":memory:", {
	cert,
	key,
});
srv.listen(0, "127.0.0.1");
await once(srv, "listening");
try {
	const url = `https://127.0.0.1:${srv.address().port}`;
	await assert.rejects(api({ url, token }, "/next"), /self.signed/i);
	await assert.rejects(api({ url, token: secret(), ca: cert }, "/next"), /401/);
	assert.equal(await api({ url, token, ca: cert }, "/next"), null);
	console.log("TLS authentication verified");
} finally {
	srv.close();
}
