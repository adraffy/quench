// out/ can change while quench runs: `forge build`, `forge test` or `forge clean` in another
// terminal. quench keeps deploying the artifacts it loaded at startup, which no longer match the
// sources (so verification fails) and may have been built with another profile's settings. This
// notices when a src contract's bytecode changed on disk, so the page can say so and rebuild with
// quench's own profile.

import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Contract } from "./artifacts.ts";
import { loadArtifacts } from "./artifacts.ts";
import type { Context } from "./deploy.ts";
import { QuenchError } from "./errors.ts";
import { forgeBuild } from "./project.ts";
import { writeTypes } from "./script/typegen.ts";

export type OutStatus = {
	/** bumps when quench's artifacts are replaced (a rebuild) */
	rev: number;
	/** src contracts whose bytecode on disk differs from the loaded build (names) */
	changed: string[];
	/** when that was noticed */
	at: number | null;
	rebuilding: boolean;
	/** the last rebuild's error (forge's output) */
	error: string | null;
	/** false with --no-build: the button reloads out/ instead of building */
	canBuild: boolean;
};

/** Changes whenever forge compiles something (it writes a new build-info file) or out/ is cleaned. */
export function outFingerprint(ctx: Context): string {
	const dir = join(ctx.project.root, ctx.project.config.out, "build-info");
	if (!existsSync(dir)) return "none";
	try {
		return readdirSync(dir)
			.sort()
			.map((f) => {
				const s = statSync(join(dir, f));
				return `${f}:${s.mtimeMs}:${s.size}`;
			})
			.join("|");
	} catch {
		return "unreadable";
	}
}

/** src contracts (by name, path if ambiguous) that were added, removed or whose bytecode differs. */
export function changedContracts(before: Contract[], after: Contract[]): string[] {
	const src = (cs: Contract[]) => new Map(cs.filter((c) => c.category === "src" && c.deployable).map((c) => [c.fqn, c]));
	const a = src(before);
	const b = src(after);
	const ids = [...a.keys(), ...[...b.keys()].filter((k) => !a.has(k))];
	const changed = ids.filter((k) => a.get(k)?.bytecode !== b.get(k)?.bytecode);
	const names = changed.map((k) => (a.get(k) ?? b.get(k))!.name);
	return changed.map((k, i) => (names.filter((n) => n === names[i]).length > 1 ? k : names[i]!)).sort();
}

export class OutWatch {
	rev = 0;
	changed: string[] = [];
	at: number | null = null;
	rebuilding = false;
	error: string | null = null;
	private base: string;
	private last: string;
	private timer?: ReturnType<typeof setInterval>;

	constructor(
		private ctx: Context,
		private opts: { canBuild: boolean; onChanged?(names: string[]): void },
	) {
		this.base = this.last = outFingerprint(ctx);
	}

	status(): OutStatus {
		return { rev: this.rev, changed: this.changed, at: this.at, rebuilding: this.rebuilding, error: this.error, canBuild: this.opts.canBuild };
	}

	start(ms = 2000) {
		this.timer = setInterval(() => this.check(), ms);
		this.timer.unref?.();
		return this;
	}

	stop() {
		clearInterval(this.timer);
	}

	/** Compare out/ with the loaded build once it has settled (unchanged since the last check). */
	check() {
		if (this.rebuilding) return;
		const fp = outFingerprint(this.ctx);
		const settled = fp === this.last;
		this.last = fp;
		if (!settled || fp === this.base) return;
		this.base = fp;
		const changed = changedContracts(this.ctx.contracts, loadArtifacts(this.ctx.project));
		if (changed.join() === this.changed.join()) return;
		this.changed = changed;
		this.at = changed.length ? Date.now() : null;
		if (changed.length) this.opts.onChanged?.(changed);
	}

	/** forge build with quench's profile (or just reload out/ with --no-build), then use the new artifacts. */
	async rebuild() {
		if (this.rebuilding) throw new QuenchError("already rebuilding");
		this.rebuilding = true;
		this.error = null;
		try {
			const { project } = this.ctx;
			if (this.opts.canBuild) project.build = await forgeBuild(project.root, project.profile);
			this.ctx.contracts = loadArtifacts(project);
			if (existsSync(join(project.root, ".quench"))) writeTypes(project.root, this.ctx.contracts);
			this.base = this.last = outFingerprint(this.ctx);
			this.changed = [];
			this.at = null;
			this.rev++;
		} catch (err) {
			this.error = (err as Error).message;
			throw err;
		} finally {
			this.rebuilding = false;
		}
	}
}
