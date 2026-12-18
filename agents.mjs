// Supported Headless CLI agents. Desktop UI automation has been removed;
// desktop apps are only opened as best-effort viewers of native sessions.
export const agents = new Map([
	[
		"codex",
		{
			envBin: "CODEX_BIN",
			supportsEffort: true,
			supportsAccess: true,
			defaultModel: "gpt-6.3-astra",
			defaultAccess: "full",
		},
	],
	[
		"kimi",
		{
			envBin: "HOME_AGENT_KIMI_BIN",
			supportsEffort: false,
			supportsAccess: false,
			defaultModel: undefined,
			defaultAccess: "native",
		},
	],
	[
		"claude",
		{
			envBin: "HOME_AGENT_CLAUDE_BIN",
			supportsEffort: false,
			supportsAccess: true,
			defaultModel: undefined,
			defaultAccess: "full",
		},
	],
]);
