import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";

test("Windows monitor retries a failed check and a crashed supervisor", {
    skip: process.platform !== "win32",
}, () => {
    const dir = mkdtempSync(join(tmpdir(), "relay recovery "));
    try {
        const state = join(dir, "HomeCodexRelay");
        mkdirSync(state);
        writeFileSync(join(state, "home.json"), "{}");
        writeFileSync(join(dir, "Start-Full.cmd"), 'set "SENDER=' + "A".repeat(43) + '"');
        writeFileSync(join(dir, "check.mjs"), `
            import fs from "node:fs";
            fs.appendFileSync("checks", "x");
            if (fs.statSync("checks").size === 1) process.exit(1);
        `);
        writeFileSync(join(dir, "relay.mjs"), `
            import fs from "node:fs";
            import assert from "node:assert/strict";
            import path from "node:path";
            assert.deepEqual(process.argv.slice(2), ["worker",
                path.join(process.env.USERPROFILE,"HomeCodexTasks"), "--trust-full", "A".repeat(43)]);
            assert.equal(process.env.HOME_AGENT_UPDATES, "1");
            fs.appendFileSync("runs", "x");
            if (fs.statSync("runs").size === 1) process.exit(17);
            fs.writeFileSync(path.join(process.env.RELAY_DIR,"recovery.pause"), "");
        `);
        // Isolate the test from a real monitor and any connected supervisor.
        const script = readFileSync("windows/Relay-Recovery.ps1", "utf8")
            .replace("HomeAgentRelayRecoveryV5", "TestRelay" + process.pid)
            .replace("function Test-ExistingRelay {", "function Test-ExistingRelay { return $false;")
            .replace("Start-Sleep -Seconds 15", "Start-Sleep -Milliseconds 100")
            .replace("$env:ProgramFiles 'nodejs\\node.exe'", "$env:TEST_NODE_DIR 'node.exe'");
        const file = join(dir, "test.ps1");
        writeFileSync(file, script);
        const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-File", file], {
            cwd: dir, windowsHide: true, timeout: 30000, encoding: "utf8",
            env: { ...process.env, LOCALAPPDATA: dir, USERPROFILE: dir, TEST_NODE_DIR: dirname(process.execPath) },
        });
        assert.equal(result.status, 0, result.stderr);
        assert.equal(readFileSync(join(dir, "checks"), "utf8"), "xxx");
        assert.equal(readFileSync(join(dir, "runs"), "utf8"), "xx");
        assert.match(readFileSync(join(state, "recovery.log"), "utf8"), /exited code=17/);
    } finally {
        rmSync(dir, {recursive: true, force: true});
    }
});
