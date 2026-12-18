import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

for (const scenario of [
	"normal",
	"busy",
	"unchanged",
	"target-draft",
	"target-busy",
])
	test(
		`Windows desktop new chat and draft protection: ${scenario}`,
		{ skip: process.platform !== "win32", timeout: 150000 },
		async (t) => {
			const exe = "powershell.exe";
			const flags = ["-NoProfile", "-NonInteractive", "-STA", "-File"];
			const client = spawn(
				exe,
				[...flags, resolve("test/desktop-ui.ps1"), scenario],
				{
					windowsHide: false,
					stdio: ["ignore", "pipe", "inherit"],
				},
			);
			t.after(() => client.kill());
			await Promise.race([
				once(client.stdout, "data"),
				once(client, "exit").then(() => {
					throw Error("test client closed");
				}),
			]);
			const run = async (request) => {
				const p = promisify(execFile)(exe, [...flags, resolve("desktop.ps1")], {
					timeout: 35000,
				});
				p.child.stdin.end(
					`${Buffer.from(
						JSON.stringify({
							...request,
							processes: ["powershell"],
							agent: "kimi",
							topic: "test",
							fixturePid: client.pid,
						}),
					).toString("base64")}\n`,
				);
				const res = JSON.parse((await p).stdout.trim());
				return res;
			};
			const id = randomUUID();
			const expected = {
				unchanged: /did not replace/,
				"target-draft": /Cannot confirm the new composer/,
				"target-busy": /busy/,
			}[scenario];
			if (expected) {
				const blocked = await run({
					action: "new",
					id,
					jobId: randomUUID(),
					message: "must not be sent",
				});
				assert.equal(blocked.ok, false);
				assert.match(blocked.error, expected);
				return;
			}
			const blocked = await run({
				action: "follow",
				id,
				jobId: randomUUID(),
				message: "must not be sent",
			});
			assert.equal(blocked.ok, false);
			assert.match(blocked.error, scenario === "busy" ? /busy/ : /draft/);

			for (const [idx, action] of ["new", "follow"].entries()) {
				const jobId = randomUUID();
				const sent = await run({
					action,
					id,
					jobId,
					message: "Two lines\n测试",
				});
				assert.equal(sent.submitted, true, JSON.stringify({ action, sent }));
				const reply = await run({ action: "result", id, jobId });
				assert.equal(
					reply.text,
					`client-turn-${idx + 1}`,
					JSON.stringify(reply),
				);
			}
			const other = await run({
				action: "follow",
				id: randomUUID(),
				jobId: randomUUID(),
				message: "wrong",
			});
			assert.equal(other.ok, false);
		},
	);
