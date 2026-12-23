// `quench upgrade`: reinstall the latest quench the same way it was installed.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { c } from "./color.ts";
import { QuenchError } from "./errors.ts";

const PKG = "@adraffy/quench";
const PKG_ROOT = join(import.meta.dir, "..");

export type InstallKind =
	/** `bun add -g …`; `spec` is what was installed (e.g. "github:adraffy/quench", "^0.1.0") */
	| { kind: "bun-global"; globalDir: string; spec: string }
	/** a git clone run with `bun src/cli.ts` */
	| { kind: "checkout"; dir: string }
	| { kind: "unknown"; dir: string };

/** How the quench at `pkgRoot` was installed. */
export function detectInstall(pkgRoot = PKG_ROOT): InstallKind {
	const m = pkgRoot.replace(/\\/g, "/").match(/^(.*\/install\/global)\/node_modules\/@adraffy\/quench\/?$/);
	if (m) {
		const globalDir = m[1]!;
		let spec = "";
		try {
			spec = JSON.parse(readFileSync(join(globalDir, "package.json"), "utf8")).dependencies?.[PKG] ?? "";
		} catch {}
		return { kind: "bun-global", globalDir, spec };
	}
	if (existsSync(join(pkgRoot, ".git"))) return { kind: "checkout", dir: pkgRoot };
	return { kind: "unknown", dir: pkgRoot };
}

/** What to install to get the latest: the newest commit on main for GitHub installs, else npm's latest. */
export function upgradeSpec(spec: string): string {
	const gh = spec.match(/^(github:[^#]+)/);
	if (gh) return `${PKG}@${gh[1]}`;
	if (/^(git\+|https?:|git@)/.test(spec)) return `${PKG}@${spec.replace(/#.*$/, "")}`;
	return `${PKG}@latest`;
}

/** "github:owner/repo" → "owner/repo" */
export function githubRepo(spec: string): string | undefined {
	return spec.match(/^github:([\w.-]+\/[\w.-]+?)(?:\.git)?(?:#.*)?$/)?.[1];
}

/**
 * The latest commit on a GitHub repo's default branch. Needed because `bun add -g
 * github:owner/repo` keeps the commit already in its lockfile when the spec hasn't
 * changed, so it never actually upgrades; installing `#<sha>` forces it.
 */
export async function latestCommit(repo: string): Promise<string> {
	// git, if available: no API rate limits
	try {
		const proc = Bun.spawn(["git", "ls-remote", `https://github.com/${repo}.git`, "HEAD"], { stdout: "pipe", stderr: "ignore" });
		const out = await new Response(proc.stdout).text();
		const sha = out.match(/^([0-9a-f]{40})\s+HEAD/m)?.[1];
		if ((await proc.exited) === 0 && sha) return sha;
	} catch {}
	const res = await fetch(`https://api.github.com/repos/${repo}/commits/HEAD`, {
		headers: { accept: "application/vnd.github.sha" },
		signal: AbortSignal.timeout(10_000),
	});
	const sha = (await res.text()).trim();
	if (!res.ok || !/^[0-9a-f]{40}$/.test(sha)) throw new QuenchError(`couldn't look up the latest commit of ${repo} (HTTP ${res.status})`);
	return sha;
}

/** The version npm's `latest` tag points at; undefined if the registry can't say (bun then decides). */
export async function latestVersion(registry = "https://registry.npmjs.org"): Promise<string | undefined> {
	try {
		const res = await fetch(`${registry}/${PKG.replace("/", "%2f")}/latest`, { signal: AbortSignal.timeout(10_000) });
		const { version } = (await res.json()) as { version?: unknown };
		return res.ok && typeof version === "string" ? version : undefined;
	} catch {
		return;
	}
}

/** Is `installed` the one wanted: that npm version, or (GitHub) an abbreviation of that commit? */
export function isWanted(installed: string | undefined, want: string, github: boolean): boolean {
	return !!installed && (github ? want.startsWith(installed) : installed === want);
}

/** The installed commit (GitHub installs) or version, from the global bun.lock. */
export function installedVersion(globalDir: string): string | undefined {
	let lock: string;
	try {
		lock = readFileSync(join(globalDir, "bun.lock"), "utf8");
	} catch {
		return;
	}
	const m = lock.match(/"@adraffy\/quench@(?:github:[^"#]+#([0-9a-f]+)|([^"]+))"/);
	return m?.[1] ?? m?.[2];
}

/** Run `bun <args>` against the global install in `bunInstall`; true if it succeeded. */
async function bunGlobal(bunInstall: string, args: string[]) {
	console.log(c.gray(`  running   bun ${args.join(" ")}`));
	const proc = Bun.spawn([process.execPath, ...args], {
		stdout: "inherit",
		stderr: "inherit",
		env: { ...process.env, BUN_INSTALL: bunInstall },
	});
	return (await proc.exited) === 0;
}

export async function upgrade() {
	const how = detectInstall();
	if (how.kind === "checkout") {
		console.log(`quench is running from a git checkout at ${how.dir}`);
		console.log(`update it there with ${c.bold("git pull && bun install")}`);
		return;
	}
	if (how.kind === "unknown") {
		throw new QuenchError(
			`can't tell how quench at ${how.dir} was installed; reinstall with: bun add -g ${PKG}  (or github:adraffy/quench)`,
		);
	}
	let target = upgradeSpec(how.spec);
	const before = installedVersion(how.globalDir);
	const repo = githubRepo(how.spec);
	const npm = target === `${PKG}@latest`;
	// the commit (GitHub) or version (npm) we expect to end up on
	const want = repo ? await latestCommit(repo) : npm ? await latestVersion() : undefined;
	if (want && isWanted(before, want, !!repo)) {
		console.log(c.green(`  already up to date (${before})`));
		return;
	}
	if (repo) target = `${PKG}@github:${repo}#${want!.slice(0, 7)}`;
	// <BUN_INSTALL>/install/global → reinstall into the same place, whatever $BUN_INSTALL says now
	const bunInstall = dirname(dirname(how.globalDir));
	console.log(c.gray(`  current   ${before ?? "unknown"}`));
	if (!(await bunGlobal(bunInstall, ["add", "-g", target]))) throw new QuenchError("upgrade failed (see bun's output above)");

	let after = installedVersion(how.globalDir);
	const stale = want ? !isWanted(after, want, !!repo) : after === before;
	if (stale) {
		// bun can keep the old commit (its lockfile wins); removing first forces a fresh install.
		// Only done after a successful add, so a network failure never leaves quench uninstalled.
		console.log(c.yellow(`  bun kept ${after ?? "the old version"}; removing and reinstalling`));
		await bunGlobal(bunInstall, ["remove", "-g", PKG]);
		if (!(await bunGlobal(bunInstall, ["add", "-g", target]))) {
			throw new QuenchError(`reinstall failed; run: bun add -g ${repo ? `github:${repo}` : PKG}`);
		}
		after = installedVersion(how.globalDir);
	}
	if (want && !isWanted(after, want, !!repo)) {
		throw new QuenchError(`still on ${after ?? "an unknown version"} instead of ${repo ? want.slice(0, 7) : want}; run: bun remove -g ${PKG} && bun add -g ${repo ? `github:${repo}` : PKG}`);
	}
	console.log(after && after === before ? c.green(`  already up to date (${after})`) : c.green(`  upgraded ${before ?? "?"} → ${after ?? "?"}`));
	console.log(c.gray("  restart quench to use the new version"));
}

let ownVersion: string | undefined;

/** quench's package version ("?" if package.json can't be read). */
export function quenchVersion(pkgRoot = PKG_ROOT): string {
	if (pkgRoot === PKG_ROOT && ownVersion) return ownVersion;
	let version = "?";
	try {
		version = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8")).version;
	} catch {}
	if (pkgRoot === PKG_ROOT) ownVersion = version;
	return version;
}

/** Where this quench's own docs are on GitHub: at its commit, or its release's tag; a checkout's commit may not be pushed. */
export function docsUrl(install: InstallKind, installed: string | undefined): string {
	const github = install.kind === "bun-global" ? /^github:/.test(install.spec) : false;
	const ref = install.kind !== "bun-global" || !installed ? "main" : github ? installed : `v${installed}`;
	return `https://github.com/adraffy/quench/blob/${ref}/`;
}

export function installedDocsUrl(pkgRoot = PKG_ROOT): string {
	const how = detectInstall(pkgRoot);
	return docsUrl(how, how.kind === "bun-global" ? installedVersion(how.globalDir) : undefined);
}

/** Which quench this is: package version, commit, and how it was installed. */
export async function versionInfo(pkgRoot = PKG_ROOT): Promise<{ version: string; commit?: string; how: string; dir: string }> {
	const version = quenchVersion(pkgRoot);
	const how = detectInstall(pkgRoot);
	if (how.kind === "bun-global") {
		const v = installedVersion(how.globalDir);
		const fromGithub = /^github:/.test(how.spec);
		return { version, commit: fromGithub ? v : undefined, how: fromGithub ? "installed from GitHub" : "installed from npm", dir: pkgRoot };
	}
	if (how.kind === "checkout") {
		let commit: string | undefined;
		try {
			const head = Bun.spawnSync(["git", "-C", pkgRoot, "rev-parse", "--short", "HEAD"]);
			const dirty = Bun.spawnSync(["git", "-C", pkgRoot, "status", "--porcelain", "--untracked-files=no"]);
			commit = head.stdout.toString().trim() + (dirty.stdout.toString().trim() ? "+changes" : "");
		} catch {}
		return { version, commit, how: "git checkout", dir: pkgRoot };
	}
	return { version, how: "unknown install", dir: pkgRoot };
}
