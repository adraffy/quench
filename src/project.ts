import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { loadEnvFiles } from "./env.ts";
import { QuenchError } from "./errors.ts";

export type ForgeConfig = {
	src: string;
	out: string;
	libs: string[];
	test: string;
	script: string;
	rpc_endpoints: Record<string, string> | null;
	etherscan: Record<string, { key: string; chain?: string | number; url?: string }> | null;
	bytecode_hash: string;
	cbor_metadata: boolean;
};

export type Project = {
	root: string;
	config: ForgeConfig;
	/** Variables filled in from the project's or quench's global .env, and which file. */
	envSources: Record<string, string>;
};

export function findRoot(start: string): string {
	let dir = resolve(start);
	for (;;) {
		if (existsSync(join(dir, "foundry.toml"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) {
			throw new QuenchError(`no foundry.toml found in ${resolve(start)} or any parent directory`);
		}
		dir = parent;
	}
}

async function run(cmd: string[], cwd: string, inherit = false) {
	let proc;
	try {
		proc = Bun.spawn(cmd, {
			cwd,
			stdout: inherit ? "inherit" : "pipe",
			stderr: inherit ? "inherit" : "pipe",
		});
	} catch (err) {
		throw new QuenchError(`could not run \`${cmd[0]}\` — is Foundry installed and on your PATH?`, { cause: err });
	}
	const [stdout, stderr, code] = await Promise.all([
		proc.stdout instanceof ReadableStream ? new Response(proc.stdout).text() : "",
		proc.stderr instanceof ReadableStream ? new Response(proc.stderr).text() : "",
		proc.exited,
	]);
	return { stdout, stderr, code };
}

export async function forgeConfig(root: string): Promise<ForgeConfig> {
	const { stdout, stderr, code } = await run(["forge", "config", "--json"], root);
	if (code !== 0) throw new QuenchError(`\`forge config --json\` failed:\n${stderr}`);
	return JSON.parse(stdout);
}

export async function forgeBuild(root: string, { quiet = false } = {}) {
	const { stderr, code } = await run(["forge", "build"], root, !quiet);
	if (code !== 0) throw new QuenchError(`\`forge build\` failed${quiet ? `:\n${stderr}` : ""}`);
}

export async function loadProject(start: string, { build = true, quiet = false } = {}): Promise<Project> {
	const root = findRoot(start);
	// before running forge, so forge (and `${VAR}`s in foundry.toml) see the same values
	const envSources = loadEnvFiles(root);
	if (build) await forgeBuild(root, { quiet });
	const config = await forgeConfig(root);
	return { root, config, envSources };
}
