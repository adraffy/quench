// What the page's About dialog shows: versions of quench and the tools it runs, and where things are.

import { homedir } from "node:os";
import { redact } from "./chain.ts";
import type { Context } from "./deploy.ts";
import { globalConfigDir } from "./env.ts";
import { versionInfo } from "./upgrade.ts";

/** "forge Version: 1.10.1\nCommit SHA: 7c15a1d…" → "1.10.1 (7c15a1d)" */
async function toolVersion(tool: string): Promise<string | undefined> {
	try {
		const p = Bun.spawn([tool, "--version"], { stdout: "pipe", stderr: "ignore" });
		const out = await new Response(p.stdout).text();
		if ((await p.exited) !== 0) return undefined;
		const version = out.match(/Version:\s*(\S+)/i)?.[1] ?? out.trim().split(/\s+/)[1];
		const commit = out.match(/Commit SHA:\s*([0-9a-f]{7})/i)?.[1];
		return version ? `${version}${commit ? ` (${commit})` : ""}` : undefined;
	} catch {
		return undefined;
	}
}

let tools: Promise<{ forge?: string; anvil?: string }> | undefined;

export async function about(ctx: Context) {
	tools ??= Promise.all([toolVersion("forge"), toolVersion("anvil")]).then(([forge, anvil]) => ({ forge, anvil }));
	const [quench, { forge, anvil }] = await Promise.all([versionInfo(), tools]);
	const tilde = (p: string) => p.replace(homedir(), "~");
	const compilers = [...new Set(ctx.contracts.filter((c) => c.category === "src").map((c) => c.compiler.version))].sort();
	return {
		quench: { version: quench.version, commit: quench.commit ?? null, how: quench.how, dir: tilde(quench.dir) },
		bun: Bun.version,
		forge: forge ?? null,
		anvil: anvil ?? null,
		compilers,
		project: { root: tilde(ctx.project.root), profile: ctx.project.profile.name },
		records: ctx.store.ephemeral ? null : tilde(ctx.store.dir),
		configDir: tilde(globalConfigDir()),
		rpc: { url: redact(ctx.chain.rpcUrl), source: ctx.chain.rpcSource },
	};
}
