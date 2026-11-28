import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { plugin } from "bun";
import { QuenchError } from "../errors.ts";
import * as runtime from "./runtime.ts";
import { isPlan } from "./runtime.ts";
import type { UnitDef } from "./types.ts";

let registered = false;

/** Make `import … from "quench"` resolve to quench's script runtime (a Bun virtual module). */
export function registerQuenchModule() {
	if (registered) return;
	registered = true;
	plugin({
		name: "quench",
		setup(build) {
			build.module("quench", () => ({ exports: { ...runtime }, loader: "object" }));
		},
	});
}

/** Import a deployment script and return its plan (the default export). */
export async function loadScript(path: string): Promise<{ units: UnitDef[] }> {
	const file = resolve(path);
	if (!existsSync(file)) throw new QuenchError(`no such script: ${path}`);
	registerQuenchModule();
	let mod: { default?: unknown };
	try {
		// cache-bust so a script edited between runs (simulation → live) is reloaded
		mod = await import(`${file}?t=${Date.now()}`);
	} catch (err) {
		throw new QuenchError(`couldn't load ${path}: ${(err as Error).message}`);
	}
	if (!isPlan(mod.default)) {
		throw new QuenchError(`${path} must \`export default plan()…\` (import { plan } from "quench")`);
	}
	return mod.default;
}
