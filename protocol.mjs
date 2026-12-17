import {
	createCipheriv,
	createDecipheriv,
	createHash,
	randomBytes,
} from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";

export const secret = () => randomBytes(32).toString("base64url");
export const hash = (data) => createHash("sha256").update(data).digest("hex");
export const maxBody = 256 * 1024;
export const validId = (id) =>
	typeof id === "string" &&
	/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id);
export const validTopic = (name) =>
	typeof name === "string" && /^[\p{L}\p{N}_-]{1,64}$/u.test(name);
export const printable = (s) =>
	String(s).replace(/(?![\n\t])[\p{Cc}\p{Bidi_Control}]/gu, "");

export function origin(url) {
	const u = new URL(url);
	if (
		u.username ||
		u.password ||
		u.search ||
		u.hash ||
		u.pathname !== "/" ||
		!(
			u.protocol === "https:" ||
			(u.protocol === "http:" &&
				["127.0.0.1", "localhost", "[::1]"].includes(u.hostname))
		)
	) {
		throw Error("需要 HTTPS 根地址，本机测试可用 http://127.0.0.1:8787");
	}
	return u.origin;
}

export function init(dir, url) {
	const base = origin(url);
	const sender = secret(),
		home = secret(),
		key = secret();
	mkdirSync(dir, { mode: 0o700 });
	for (const [role, config] of Object.entries({
		server: { sender: hash(sender), home: hash(home) },
		sender: { url: base, token: sender, key },
		home: { url: base, token: home, key },
	})) {
		writeFileSync(join(dir, `${role}.json`), JSON.stringify(config, null, 2), {
			flag: "wx",
			mode: 0o600,
		});
	}
}

// Authenticate the direction and job id as well as the content.
export function seal(config, label, value) {
	const iv = randomBytes(12);
	const c = createCipheriv(
		"aes-256-gcm",
		Buffer.from(config.key, "base64url"),
		iv,
	);
	c.setAAD(Buffer.from(`home-relay-v1/${label}`));
	const body = Buffer.concat([c.update(JSON.stringify(value)), c.final()]);
	return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64url");
}

export function open(config, label, box) {
	const data = Buffer.from(box, "base64url");
	const c = createDecipheriv(
		"aes-256-gcm",
		Buffer.from(config.key, "base64url"),
		data.subarray(0, 12),
	);
	c.setAAD(Buffer.from(`home-relay-v1/${label}`));
	c.setAuthTag(data.subarray(12, 28));
	return JSON.parse(
		Buffer.concat([c.update(data.subarray(28)), c.final()]).toString(),
	);
}

export async function api(config, path, data) {
	const body = data ? JSON.stringify(data) : undefined;
	if (body && Buffer.byteLength(body) > maxBody) throw Error("消息过长");
	const url = origin(config.url);
	const request = url.startsWith("https:") ? httpsRequest : httpRequest;
	const res = await new Promise((resolve, reject) => {
		const req = request(
			url + path,
			{
				ca: config.ca,
				rejectUnauthorized: true,
				method: body ? "POST" : "GET",

				headers: {
					Authorization: `Bearer ${config.token}`,
					"Content-Type": "application/json",
				},
				signal: AbortSignal.timeout(12000),
			},
			resolve,
		);
		req.on("error", reject);
		req.end(body);
	});
	if (res.statusCode < 200 || res.statusCode >= 300) {
		res.destroy();
		throw Object.assign(Error(`中转服务返回 HTTP ${res.statusCode}`), {
			status: res.statusCode,
		});
	}
	const chunks = [];
	let n = 0;
	for await (const chunk of res) {
		n += chunk.length;
		if (n > maxBody + 1024) throw Error("响应过长");
		chunks.push(chunk);
	}
	return JSON.parse(Buffer.concat(chunks).toString());
}
