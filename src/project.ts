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
	build?: BuildSummary;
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

export async function run(cmd: string[], cwd: string, inherit = false) {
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

export type BuildSummary = {
	/** null when nothing changed */
	compiled: { files: number; solc: string[] } | null;
	/** solc warnings, by code: "2072: Unused local variable." */
	warnings: string[];
	/** forge lint findings, by rule: "locked-ether" */
	lints: string[];
	output: string;
	ms: number;
};

/** Pull the useful bits out of `forge build` output. */
export function summarizeBuild(output: string, ms = 0): BuildSummary {
	const plain = output.replace(/\x1b\[[0-9;]*m/g, "");
	let files = 0;
	const solc = new Set<string>();
	for (const m of plain.matchAll(/Compiling (\d+) files? with Solc ([\w.+-]+)/g)) {
		files += Number(m[1]);
		solc.add(m[2]!);
	}
	return {
		compiled: files ? { files, solc: [...solc] } : null,
		warnings: [...plain.matchAll(/^Warning \((\d+)\): (.*)$/gm)].map((m) => `${m[1]}: ${m[2]}`),
		lints: [...plain.matchAll(/^(?:warning|note|help)\[([\w-]+)\]/gm)].map((m) => m[1]!),
		output,
		ms,
	};
}

/** Run `forge build`, capturing output. Throws with the full output on failure. */
export async function forgeBuild(root: string): Promise<BuildSummary> {
	const t = performance.now();
	const { stdout, stderr, code } = await run(["forge", "build"], root);
	const output = [stdout, stderr].filter(Boolean).join("\n").trim();
	if (code !== 0) throw new QuenchError(`\`forge build\` failed:\n${output}`);
	return summarizeBuild(output, performance.now() - t);
}

export async function loadProject(start: string, { build = true }: { build?: boolean; quiet?: boolean } = {}): Promise<Project> {
	const root = findRoot(start);
	// before running forge, so forge (and `${VAR}`s in foundry.toml) see the same values
	const envSources = loadEnvFiles(root);
	const buildSummary = build ? await forgeBuild(root) : undefined;
	const config = await forgeConfig(root);
	return { root, config, envSources, build: buildSummary };
}
