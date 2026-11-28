import { existsSync, readFileSync } from "node:fs";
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
	/** solc version, path, or "solar" / "solar:x.y.z"; null = auto-detect solc */
	solc: string | null;
};

export type Profile = {
	/** the Foundry profile forge runs with ("default" unless chosen) */
	name: string;
	/** why: --profile, $FOUNDRY_PROFILE, a [profile.quench] in foundry.toml, or none */
	source: "flag" | "env" | "auto" | "default";
};

export type Project = {
	root: string;
	profile: Profile;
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

/** Environment for forge commands: the chosen profile, always. */
export function forgeEnv(profile: Profile | string): Record<string, string | undefined> {
	return { ...process.env, FOUNDRY_PROFILE: typeof profile === "string" ? profile : profile.name };
}

/**
 * Which Foundry profile to use: --profile, else $FOUNDRY_PROFILE, else `quench` if
 * foundry.toml defines [profile.quench] (e.g. to deploy solc builds while developing
 * with Solar), else the default. forge silently falls back to the default profile for
 * names it doesn't know, so an explicit name must exist.
 */
export function resolveProfile(root: string, flag?: string, env: Record<string, string | undefined> = process.env): Profile {
	let profiles: Record<string, unknown> | undefined;
	try {
		const toml = Bun.TOML.parse(readFileSync(join(root, "foundry.toml"), "utf8")) as { profile?: Record<string, unknown> };
		profiles = toml.profile ?? {};
	} catch {} // unparseable: let forge decide
	const check = (name: string, how: string) => {
		if (name !== "default" && profiles && !(name in profiles)) {
			const known = ["default", ...Object.keys(profiles).filter((k) => k !== "default")];
			throw new QuenchError(`profile "${name}" (from ${how}) isn't in foundry.toml; profiles: ${known.join(", ")}`);
		}
		return name;
	};
	if (flag) return { name: check(flag, "--profile"), source: "flag" };
	if (env.FOUNDRY_PROFILE) return { name: check(env.FOUNDRY_PROFILE, "FOUNDRY_PROFILE"), source: "env" };
	if (profiles && "quench" in profiles) return { name: "quench", source: "auto" };
	return { name: "default", source: "default" };
}

export async function run(cmd: string[], cwd: string, { inherit = false, env }: { inherit?: boolean; env?: Record<string, string | undefined> } = {}) {
	let proc;
	try {
		proc = Bun.spawn(cmd, {
			cwd,
			env: env ?? process.env,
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

export async function forgeConfig(root: string, profile: Profile | string = "default"): Promise<ForgeConfig> {
	const { stdout, stderr, code } = await run(["forge", "config", "--json"], root, { env: forgeEnv(profile) });
	if (code !== 0) throw new QuenchError(`\`forge config --json\` failed:\n${stderr}`);
	return JSON.parse(stdout);
}

export type BuildSummary = {
	/** null when nothing changed; `solc` lists compilers as "solc 0.8.38" / "Solar 0.8.39" */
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
	for (const m of plain.matchAll(/Compiling (\d+) files? with (Solc|Solar) ([\w.+-]+)/g)) {
		files += Number(m[1]);
		solc.add(`${m[2]!.toLowerCase() === "solar" ? "Solar" : "solc"} ${m[3]}`);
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
export async function forgeBuild(root: string, profile: Profile | string = "default"): Promise<BuildSummary> {
	const t = performance.now();
	const { stdout, stderr, code } = await run(["forge", "build"], root, { env: forgeEnv(profile) });
	const output = [stdout, stderr].filter(Boolean).join("\n").trim();
	if (code !== 0) throw new QuenchError(`\`forge build\` failed:\n${output}`);
	return summarizeBuild(output, performance.now() - t);
}

export async function loadProject(
	start: string,
	{ build = true, profile: profileFlag }: { build?: boolean; quiet?: boolean; profile?: string } = {},
): Promise<Project> {
	const root = findRoot(start);
	// before running forge, so forge (and `${VAR}`s in foundry.toml) see the same values
	const envSources = loadEnvFiles(root);
	const profile = resolveProfile(root, profileFlag);
	const buildSummary = build ? await forgeBuild(root, profile) : undefined;
	const config = await forgeConfig(root, profile);
	return { root, profile, config, envSources, build: buildSummary };
}
