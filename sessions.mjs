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
import { agents } from "./agents.mjs";
import { validId, validTopic } from "./protocol.mjs";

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
export const controlActions = new Set([
	"mac-inbox-v1",
	"probe",
	"status",
	"restart",
	"parallel",
	"ps",
	"logs",
	"cancel",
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

function validCwd(dir) {
	return (
		typeof dir === "string" &&
		dir.length > 0 &&
		dir.length <= 512 &&
		!/[\r\n\0]/.test(dir)
	);
}

function validTarget(target) {
	return validId(target) || validTopic(target);
}

export function settings({ agent = "codex", model, effort, access } = {}) {
	const meta = agents.get(agent);
	if (!meta) throw Error(`未知 Agent：${agent}（仅支持 ${[...agents.keys()].join(", ")}）`);
	if (model !== undefined) {
		if (
			typeof model !== "string" ||
			!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,79}$/.test(model)
		)
			throw Error("无效的模型名称");
	}
	if (!meta.supportsEffort && effort !== undefined)
		throw Error(`${agent} 不支持 --effort / --persistent`);
	if (!meta.supportsAccess) {
		if (access !== undefined && access !== "native")
			throw Error(`${agent} 仅使用本机原生权限 (native)`);
		return {
			agent,
			...(model ? { model } : {}),
			access: "native",
		};
	}
	const resolvedModel = model ?? meta.defaultModel;
	const resolvedAccess = access ?? meta.defaultAccess;
	if (!permissions.has(resolvedAccess)) throw Error("无效的权限设置");
	if (agent === "codex") {
		const resolvedEffort =
			effort ?? (resolvedModel === "gpt-6.3-astra" ? "persistent" : "default");
		if (!efforts.has(resolvedEffort)) throw Error("无效的推理强度");
		return {
			model: resolvedModel,
			effort: resolvedEffort,
			access: resolvedAccess,
		};
	}
	return {
		agent,
		...(resolvedModel ? { model: resolvedModel } : {}),
		access: resolvedAccess,
	};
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

const version = (action) => (["new", "follow", "chat"].includes(action) ? 4 : 2);
const bytes = (v, id, body) =>
	Buffer.from(`home-codex/session/v${v}/${id}/${body}`);

export function signed(key, id, task) {
	const v = version(task.action);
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
		![2, 4].includes(envelope?.v) ||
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
	if (version(task.action) !== envelope.v)
		throw Error("签名版本与命令不匹配");
	if (
		!Number.isSafeInteger(task.created) ||
		Math.abs(Date.now() - task.created) > 86400000
	)
		throw Error("消息过期");
	if (controlActions.has(task.action)) {
		if (task.action === "mac-inbox-v1") {
			if (Math.abs(Date.now() - task.created) > 120000)
				throw Error("收件请求已过期");
			const { op, id, text } = task;
			if (op === "reply" && validId(id) && typeof text === "string" &&
				text.trim() && Buffer.byteLength(text) <= 16384)
				return { action: task.action, op, id, text };
			if (op === "check" || op === "pull") return { action: task.action, op };
			throw Error("收件操作无效");
		}
		if (
			["status", "restart", "cancel"].includes(task.action) &&
			Math.abs(Date.now() - task.created) > 120000
		)
			throw Error("主控请求已过期");
		if (task.action === "parallel")
			return {
				action: "parallel",
				created: task.created,
				limit: parseParallel(task.limit),
			};
		if (task.action === "ps") {
			const limit = task.limit ?? 20;
			if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
				throw Error("ps limit 无效");
			return { action: "ps", created: task.created, limit };
		}
		if (task.action === "logs") {
			if (!validTarget(task.target)) throw Error("无效的任务 ID 或话题名");
			const tail = task.tail ?? 80;
			if (!Number.isSafeInteger(tail) || tail < 1 || tail > 500)
				throw Error("tail 行数需在 1-500 之间");
			return { action: "logs", created: task.created, target: task.target, tail };
		}
		if (task.action === "cancel") {
			if (!validTarget(task.target)) throw Error("无效的任务 ID 或话题名");
			return { action: "cancel", created: task.created, target: task.target };
		}
		return { action: task.action, created: task.created };
	}
	if (
		!validTopic(task.topic) ||
		typeof task.message !== "string" ||
		!task.message.trim()
	)
		throw Error("缺少话题或消息");
	if (task.cwd !== undefined) {
		if (task.action === "follow" || !validCwd(task.cwd))
			throw Error("无效的工作目录参数");
	}
	if (
		["new", "chat"].includes(task.action) &&
		task.profile &&
		typeof task.profile === "object" &&
		!Array.isArray(task.profile)
	) {
		const normalized = settings(task.profile);
		if (task.action === "new") task.profile = normalized;
		else if (
			Object.keys(task.profile).some(
				(k) => !["agent", "model", "access", "effort"].includes(k),
			)
		)
			throw Error("未知会话参数");
	} else if (task.action !== "follow" || task.profile !== undefined)
		throw Error("请通过 new 或 chat 新建会话，follow 不能覆盖会话配置");
	return task;
}

export function makeTask(
	action,
	topic,
	args = [],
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
	if (action === "ps") {
		const extra = topic === undefined ? [] : [topic, ...args];
		const { values, positionals } = parseArgs({
			args: extra,
			allowPositionals: true,
			options: { limit: { type: "string" } },
		});
		if (positionals.length) throw Error("用法：home-agent ps [--limit N]");
		const limit = values.limit === undefined ? 20 : Number(values.limit);
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
			throw Error("limit 必须是 1-100 的整数");
		return { action: "ps", created, limit };
	}
	if (action === "logs") {
		if (!validTarget(topic))
			throw Error("用法：home-agent logs <任务ID或话题名> [--tail N]");
		const { values, positionals } = parseArgs({
			args,
			allowPositionals: true,
			options: { tail: { type: "string" } },
		});
		if (positionals.length)
			throw Error("用法：home-agent logs <任务ID或话题名> [--tail N]");
		const tail = values.tail === undefined ? 80 : Number(values.tail);
		if (!Number.isSafeInteger(tail) || tail < 1 || tail > 500)
			throw Error("tail 必须是 1-500 的整数");
		return { action: "logs", created, target: topic, tail };
	}
	if (action === "cancel") {
		if (!validTarget(topic) || args.length)
			throw Error("用法：home-agent cancel <任务ID或话题名>");
		return { action: "cancel", created, target: topic };
	}
	if (!validTopic(topic))
		throw Error("请提供话题名，支持中英文、数字、下划线与短横线");
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: ["new", "chat"].includes(action)
			? {
					agent: { type: "string" },
					model: { type: "string" },
					effort: { type: "string" },
					access: { type: "string" },
					cwd: { type: "string" },
					persistent: { type: "boolean" },
				}
			: {},
	});
	if (values.persistent && values.effort)
		throw Error("请只指定 --effort 或 --persistent");
	if (values.persistent) values.effort = "persistent";
	const cwd = values.cwd;
	if (cwd !== undefined && !validCwd(cwd)) throw Error("无效的 --cwd 路径");
	const profileInput = { ...values };
	delete profileInput.persistent;
	delete profileInput.cwd;
	let profile;
	if (action === "new") profile = settings(profileInput);
	if (action === "chat") {
		settings(profileInput);
		profile = profileInput;
	}
	const message = positionals.length ? positionals.join(" ") : stdin();
	if (!message.trim()) throw Error("请提供任务内容");
	return {
		action,
		topic,
		message,
		profile,
		...(cwd ? { cwd } : {}),
		created,
	};
}
