// Client process names only. Never resolve shell commands from a task or the old *_BIN settings.
export const adapters = new Map([
	["kimi", ["Kimi", "KimiCode"]],
	["claude", ["Claude"]],
	["antigravity", ["Antigravity"]],
	["qoder", ["Qoder", "QoderIDE"]],
]);
