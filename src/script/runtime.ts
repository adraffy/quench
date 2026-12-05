// What a deployment script gets from `import … from "quench"`.
// Served as a Bun virtual module by src/script/load.ts; nothing is installed in the user's project.

import type { Builtins, DeployOpts, Plan, PromptOpts, UnitDef, UpgradeOpts } from "./types.ts";
import { BUILTINS } from "./types.ts";

const KEY_RE = /^[A-Za-z_$][\w$]*$/;

class PlanBuilder {
	readonly units: UnitDef[] = [];

	private add(unit: UnitDef) {
		if (!KEY_RE.test(unit.key)) throw new Error(`plan: "${unit.key}" isn't a valid unit name (letters, digits, _ and $)`);
		if ((BUILTINS as readonly string[]).includes(unit.key)) throw new Error(`plan: "${unit.key}" is reserved (${BUILTINS.join(", ")})`);
		if (this.units.some((u) => u.key === unit.key)) throw new Error(`plan: two units named "${unit.key}"`);
		this.units.push(unit);
		return this;
	}

	prompt(key: string, type: string, prompt: PromptOpts = {}) {
		return this.add({ key, kind: "prompt", type, prompt });
	}
	deploy(key: string, contract: string, args?: UnitDef["args"], opts?: UnitDef["opts"]) {
		return this.add({ key, kind: "deploy", contract, args, opts });
	}
	use(key: string, label: string, opts: { version?: number } = {}) {
		return this.add({ key, kind: "use", label, version: opts.version });
	}
	upgrade(key: string, label: string, contract: string, opts?: UnitDef["opts"]) {
		return this.add({ key, kind: "upgrade", label, contract, opts });
	}
	at(key: string, contract: string, address: UnitDef["address"]) {
		return this.add({ key, kind: "at", contract, address });
	}
	call(key: string, fn: UnitDef["fn"]) {
		return this.add({ key, kind: "call", fn });
	}
	compute(key: string, fn: UnitDef["fn"]) {
		return this.add({ key, kind: "compute", fn });
	}
}

/**
 * Start a deployment plan: `export default plan().deploy("token", "Token", […]).call(…)`.
 * Units run in order; each unit's function gets the values of the units before it.
 */
export function plan(): Plan<Builtins> {
	return new PlanBuilder() as unknown as Plan<Builtins>;
}

export function isPlan(x: unknown): x is { units: UnitDef[] } {
	return x instanceof PlanBuilder;
}

export type { DeployOpts, UpgradeOpts };

// handy helpers, so scripts rarely need their own dependencies
export {
	encodeAbiParameters,
	formatEther,
	formatUnits,
	getAddress,
	keccak256,
	parseEther,
	parseUnits,
	stringToHex,
	toHex,
	zeroAddress,
	zeroHash,
} from "viem";
export { labelhash, namehash } from "viem/ens";
