import {
	createPrivateKey,
	createPublicKey,
	generateKeyPairSync,
	sign,
	verify,
} from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { adapters } from "./agents.mjs";
import { validTopic } from "./protocol.mjs";

export const permissions = new Map([
	["read", "read-only"],
	["write", "workspace-write"],
	["full", "danger-full-access"],
]);
const efforts = new Set([
	"default",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
	"ultra",
	"persistent",
]);
export function parseParallel(value) {
	if (value === "unlimited") return value;
	if (typeof value === "number" && Number.isSafeInteger(value) && value > 0)
		return value;
	if (
		typeof value === "string" &&
		/^[1-9][0-9]*$/.test(value) &&
		Number.isSafeInteger(Number(value))
	)
		return Number(value);
	throw Error("并发上限必须是正整数或 unlimited");
}
export function settings({ agent = "codex", model, effort, access } = {}) {
	if (agent !== "codex") {
		if (!adapters.has(agent)) throw Error("未知 Agent");
		if (
			model !== undefined ||
			effort !== undefined ||
			(access !== undefined && access !== "native")
		)
			throw Error("该 Agent 仅使用本机默认模型与原生权限 (native)");
		// Older Codex-only workers reject this access value before execution.
		return { agent, access: "native" };
	}
	if (model === undefined) model = "gpt-6.3-astra";
	if (access === undefined) access = "full";
	if (
		typeof model !== "string" ||
		!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(model)
	)
		throw Error("无效的模型名称");
	effort ??= model === "gpt-6.3-astra" ? "persistent" : "default";
	if (!efforts.has(effort) || !permissions.has(access))
		throw Error("无效的推理强度或权限");
	return { model, effort, access };
}

export function senderKey(dir, create = false) {
	const path = join(dir, "sender-signing.pem");
	if (create && !existsSync(path)) {
		const { privateKey } = generateKeyPairSync("ed25519");
		writeFileSync(path, privateKey.export({ format: "pem", type: "pkcs8" }), {
			flag: "wx",
			mode: 0o600,
		});
	}
	return createPrivateKey(readFileSync(path));
}
export function publicId(privateKey) {
	return createPublicKey(privateKey).export({ format: "jwk" }).x;
}
export function trust(id) {
	if (typeof id !== "string" || !/^[\w-]{43}$/.test(id))
		throw Error("请指定 Mac 签名公钥");
	const key = createPublicKey({
		key: { kty: "OKP", crv: "Ed25519", x: id },
		format: "jwk",
	});
	if (key.export({ format: "jwk" }).x !== id) throw Error("Mac 公钥格式不正确");
	return key;
}

// Keep the prompt inside the signed body. V1 workers reject envelopes without a message.
// A v2 worker ignores unknown profile fields. Bind the transport to the
// signature version so a rollback can never send desktop prompts to exec.
const version = (action) =>
	["new", "follow", "chat", "dispatch"].includes(action) ? 4 : 2;
const bytes = (v, id, body) =>
	Buffer.from(`home-codex/session/v${v}/${id}/${body}`);
export function signed(key, id, task) {
	const v = task.desktopOnly === true ? 3 : version(task.action);
	const body = JSON.stringify(task);
	return {
		v,
		body,
		signature: sign(null, bytes(v, id, body), key).toString("base64url"),
	};
}
export function verified(key, id, envelope) {
	if (
		!key ||
		![2, 3, 4].includes(envelope?.v) ||
		typeof envelope.body !== "string" ||
		typeof envelope.signature !== "string" ||
		!verify(
			null,
			bytes(envelope.v, id, envelope.body),
			key,
			Buffer.from(envelope.signature, "base64url"),
		)
	)
		throw Error("未启用签名任务或签名无效");
	const task = JSON.parse(envelope.body);
	const legacyDesktop = envelope.v === 3 && version(task.action) === 4;
	if (!legacyDesktop && version(task.action) !== envelope.v)
		throw Error("请升级发送端后使用客户端会话");
	if (
		!Number.isSafeInteger(task.created) ||
		Math.abs(Date.now() - task.created) > 86400000
	)
		throw Error("消息过期");
	if (
		["chat", "dispatch"].includes(task.action) &&
		(legacyDesktop || task.desktopOnly)
	)
		throw Error("chat 需要支持自动选择会话的工作端");
	if (["status", "restart"].includes(task.action)) {
		if (Math.abs(Date.now() - task.created) > 120000)
			throw Error("主控请求已过期");
		return { action: task.action, created: task.created };
	}
	if (task.action === "probe") return task;
	if (task.action === "parallel")
		return { ...task, limit: parseParallel(task.limit) };
	if (
		!validTopic(task.topic) ||
		typeof task.message !== "string" ||
		!task.message.trim()
	)
		throw Error("缺少话题或消息");
	if (
		["new", "chat", "dispatch"].includes(task.action) &&
		task.profile &&
		typeof task.profile === "object" &&
		!Array.isArray(task.profile)
	) {
		const normalized = settings(task.profile);
		if (task.action !== "chat") task.profile = normalized;
		else if (
			Object.keys(task.profile).some(
				(k) => !["agent", "model", "access", "effort"].includes(k),
			)
		)
			throw Error("未知会话参数");
	} else if (task.action !== "follow" || task.profile !== undefined)
		throw Error("请通过 new 新建会话，follow 不能覆盖会话配置");
	return { ...task, desktopOnly: legacyDesktop };
}

export function makeTask(
	action,
	topic,
	args,
	stdin = () => readFileSync(0, "utf8"),
) {
	const created = Date.now();
	if (["probe", "status", "restart"].includes(action)) {
		if (action !== "probe" && (topic !== undefined || args.length))
			throw Error("主控命令不接受额外参数");
		return { action, created };
	}
	if (action === "parallel") {
		if (args.length) throw Error("用法：home-agent parallel 数字或 unlimited");
		return { action, created, limit: parseParallel(topic) };
	}
	if (!validTopic(topic))
		throw Error("请提供话题名，支持中英文、数字、下划线与短横线");
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: ["new", "chat", "dispatch"].includes(action)
			? {
					desktop: { type: "boolean" },
					agent: { type: "string" },
					model: { type: "string" },
					effort: { type: "string" },
					access: { type: "string" },
					persistent: { type: "boolean" },
				}
			: { desktop: { type: "boolean" } },
	});
	if (values.persistent && values.effort)
		throw Error("请只指定 --effort 或 --persistent");
	if (values.persistent) values.effort = "persistent";
	if (["chat", "dispatch"].includes(action) && values.desktop)
		throw Error("桌面模式请使用 new 或 follow");
	let profile;
	if (action === "new" || action === "dispatch") profile = settings(values);
	if (action === "chat") {
		delete values.persistent;
		settings(values);
		profile = values;
	}
	const message = positionals.length ? positionals.join(" ") : stdin();
	if (!message.trim()) throw Error("请提供任务内容");
	return {
		action,
		topic,
		message,
		profile,
		created,
		desktopOnly: values.desktop,
	};
}
