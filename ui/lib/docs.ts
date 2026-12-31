// The parts of the docs the page links to (test/docs.test.ts checks they exist).

export const DOCS = {
	overview: { path: "README.md", about: "quench" },
	commands: { path: "docs/cli.md", about: "quench's commands" },
	plans: { path: "docs/plans.md", about: "writing plans" },
	libraries: { path: "README.md#libraries", about: "libraries" },
	proxy: { path: "README.md#behind-a-proxy", about: "proxies and upgrades" },
	creation: { path: "README.md#creation-method", about: "CREATE2, salts and owners" },
	verification: { path: "README.md#verification", about: "verification" },
	safe: { path: "README.md#from-a-safe", about: "deploying from a Safe" },
	import: { path: "docs/cli.md#quench-import", about: "importing deployments" },
} as const;

export type DocsTopic = keyof typeof DOCS;
