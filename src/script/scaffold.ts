// `quench new <plan.ts>`: a starter plan, plus the editor setup for `import … from "quench"`.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { AbiParameter } from "viem";
import type { Contract } from "../artifacts.ts";
import { QuenchError } from "../errors.ts";

const TYPES_PATH = "./.quench/quench.d.ts";

/** A placeholder value expression for an ABI parameter. */
function placeholder(p: AbiParameter & { components?: readonly AbiParameter[] }, uses: Set<string>): string {
	const arr = p.type.match(/^(.*)\[(\d*)\]$/);
	if (arr) {
		const n = arr[2] ? Number(arr[2]) : 0;
		const inner = placeholder({ ...p, type: arr[1]! } as never, uses);
		return `[${Array.from({ length: n }, () => inner).join(", ")}]`;
	}
	if (p.type === "tuple") {
		const cs = p.components ?? [];
		return cs.every((c) => c.name)
			? `{ ${cs.map((c) => `${c.name}: ${placeholder(c as never, uses)}`).join(", ")} }`
			: `[${cs.map((c) => placeholder(c as never, uses)).join(", ")}]`;
	}
	if (p.type === "address") return "wallet";
	if (p.type === "bool") return "false";
	if (p.type === "string") return '""';
	if (p.type === "bytes") return '"0x"';
	if (/^bytes\d+$/.test(p.type)) {
		if (p.type === "bytes32") {
			uses.add("zeroHash");
			return "zeroHash";
		}
		return `"0x${"00".repeat(Number(p.type.slice(5)))}"`;
	}
	if (/^u?int\d*$/.test(p.type)) return "0n";
	return "undefined";
}

const lowerFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

/** The text of a starter plan that deploys `c`. */
export function starterPlan(c: Contract | undefined): string {
	if (!c) {
		return `import { plan } from "quench";

// Units run in order; each unit's function gets the values of the units before it.
export default plan()
	.compute("hello", ({ wallet, chain }) => \`\${wallet} on \${chain.name}\`);
`;
	}
	const uses = new Set<string>(["plan"]);
	const inputs = c.ctor?.inputs ?? [];
	const args = inputs.map((p) => `${placeholder(p as never, uses)}${p.name ? ` /* ${p.name}: ${p.type} */` : ""}`);
	const needsWallet = args.some((a) => /\bwallet\b/.test(a));
	const fn = inputs.length
		? `(${needsWallet ? "{ wallet }" : ""}) => [\n\t\t${args.join(",\n\t\t")},\n\t]`
		: "[]";
	const key = lowerFirst(c.name.replace(/\W/g, ""));
	return `import { ${[...uses].sort().join(", ")} } from "quench";

// A deployment plan: named units, run in order. Each unit's function gets the values of the
// units before it (by key), plus wallet, chain, env and log. Simulate it with:
//   quench ${"<this file>"} --dry
// Units: prompt, deploy, use, at, call (transactions), compute (values).
export default plan()
	.deploy("${key}", "${c.name}", ${fn});
`;
}

export type ScaffoldResult = { plan: string; tsconfig: "created" | "has-mapping" | "needs-mapping"; gitignore: "added" | "present" | "none" };

/** Write the starter plan and set up the editor. Never overwrites a plan; never edits an existing tsconfig. */
export function scaffold(root: string, planPath: string, contract: Contract | undefined): ScaffoldResult {
	if (existsSync(planPath)) throw new QuenchError(`${relative(process.cwd(), planPath) || planPath} already exists`);
	mkdirSync(dirname(planPath), { recursive: true });
	writeFileSync(planPath, starterPlan(contract).replace("<this file>", relative(root, planPath)));

	let tsconfig: ScaffoldResult["tsconfig"];
	const tsconfigPath = join(root, "tsconfig.json");
	if (!existsSync(tsconfigPath)) {
		const dir = relative(root, dirname(planPath)) || ".";
		writeFileSync(
			tsconfigPath,
			JSON.stringify(
				{
					// for deployment plans run by quench; forge ignores this file
					compilerOptions: {
						target: "ESNext",
						module: "ESNext",
						moduleResolution: "bundler",
						strict: true,
						noEmit: true,
						skipLibCheck: true,
						paths: { quench: [TYPES_PATH] },
					},
					include: [dir === "." ? "*.ts" : `${dir}/**/*.ts`, ".quench"],
				},
				null,
				"\t",
			) + "\n",
		);
		tsconfig = "created";
	} else {
		tsconfig = /"quench"\s*:/.test(readFileSync(tsconfigPath, "utf8")) ? "has-mapping" : "needs-mapping";
	}

	let gitignore: ScaffoldResult["gitignore"] = "none";
	const gi = join(root, ".gitignore");
	if (existsSync(gi)) {
		const text = readFileSync(gi, "utf8");
		if (/^\/?\.quench\/?\s*$/m.test(text)) gitignore = "present";
		else {
			appendFileSync(gi, `${text.endsWith("\n") || !text ? "" : "\n"}# quench: generated types\n.quench/\n`);
			gitignore = "added";
		}
	}
	return { plan: planPath, tsconfig, gitignore };
}

export const TSCONFIG_HINT = `"compilerOptions": { "paths": { "quench": ["${TYPES_PATH}"] } }`;
