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
	const target = upgradeSpec(how.spec);
	const before = installedVersion(how.globalDir);
	// <BUN_INSTALL>/install/global → reinstall into the same place, whatever $BUN_INSTALL says now
	const bunInstall = dirname(dirname(how.globalDir));
	console.log(c.gray(`  current   ${before ?? "unknown"}`));
	console.log(c.gray(`  running   bun add -g ${target}`));
	const proc = Bun.spawn([process.execPath, "add", "-g", target], {
		stdout: "inherit",
		stderr: "inherit",
		env: { ...process.env, BUN_INSTALL: bunInstall },
	});
	if ((await proc.exited) !== 0) throw new QuenchError("upgrade failed (see bun's output above)");
	const after = installedVersion(how.globalDir);
	console.log(after && after === before ? c.green(`  already up to date (${after})`) : c.green(`  upgraded ${before ?? "?"} → ${after ?? "?"}`));
}
