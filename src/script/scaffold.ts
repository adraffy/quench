// `quench new <plan.ts>`: a starter plan, plus the editor setup for `import … from "quench"`
// (which `quench types` also does, for plans that exist already).

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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

export type EditorSetup = { tsconfig: "created" | "has-mapping" | "needs-mapping"; gitignore: "added" | "present" | "none" };
export type ScaffoldResult = EditorSetup & { plan: string };

/** Write the starter plan and set up the editor. Never overwrites a plan; never edits an existing tsconfig. */
export function scaffold(root: string, planPath: string, contract: Contract | undefined): ScaffoldResult {
	if (existsSync(planPath)) throw new QuenchError(`${relative(process.cwd(), planPath) || planPath} already exists`);
	mkdirSync(dirname(planPath), { recursive: true });
	writeFileSync(planPath, starterPlan(contract).replace("<this file>", relative(root, planPath)));
	return { plan: planPath, ...setupEditor(root, [relative(root, dirname(planPath))]) };
}

/** Folders quench doesn't look in for plans: dependencies, build output, records. */
const SKIP = new Set(["node_modules", "lib", "out", "cache", "broadcast", "deployments", "dependencies"]);

/**
 * The folders (relative to `root`, "" for the root) holding plans: .ts files that import "quench".
 * Searched a few levels down; dot-folders and those in SKIP are left out.
 */
export function planFolders(root: string, depth = 3): string[] {
	const found = new Set<string>();
	const walk = (dir: string, level: number) => {
		let entries;
		try {
			entries = readdirSync(join(root, dir), { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) {
			if (e.name.startsWith(".")) continue;
			const rel = dir ? `${dir}/${e.name}` : e.name;
			if (e.isDirectory()) {
				if (level < depth && !SKIP.has(e.name)) walk(rel, level + 1);
			} else if (/\.m?ts$/.test(e.name) && !e.name.endsWith(".d.ts") && /from\s+["']quench["']/.test(readFileSync(join(root, rel), "utf8"))) {
				found.add(dir);
			}
		}
	};
	walk("", 0);
	// a folder inside another found one is already covered by its pattern
	return [...found].filter((d) => ![...found].some((o) => o !== d && (o === "" ? false : d.startsWith(`${o}/`)))).sort();
}

/**
 * Make `import … from "quench"` typed in the editor: a tsconfig.json mapping it to the generated
 * types, covering the plans in `folders` (relative to `root`), when the project has none; and
 * .quench/ in an existing .gitignore. An existing tsconfig.json is never edited.
 */
export function setupEditor(root: string, folders: string[]): EditorSetup {
	let tsconfig: EditorSetup["tsconfig"];
	const tsconfigPath = join(root, "tsconfig.json");
	if (!existsSync(tsconfigPath)) {
		const include = [...new Set(folders.map((d) => (d === "" || d === "." ? "*.ts" : `${d}/**/*.ts`))), ".quench"];
		const text =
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
					include,
				},
				null,
				"\t",
			) + "\n";
		const tmp = `${tsconfigPath}.${process.pid}.tmp`;
		writeFileSync(tmp, text);
		renameSync(tmp, tsconfigPath);
		tsconfig = "created";
	} else {
		tsconfig = /"quench"\s*:/.test(readFileSync(tsconfigPath, "utf8")) ? "has-mapping" : "needs-mapping";
	}

	let gitignore: EditorSetup["gitignore"] = "none";
	const gi = join(root, ".gitignore");
	if (existsSync(gi)) {
		const text = readFileSync(gi, "utf8");
		if (/^\/?\.quench\/?\s*$/m.test(text)) gitignore = "present";
		else {
			appendFileSync(gi, `${text.endsWith("\n") || !text ? "" : "\n"}# quench: generated types\n.quench/\n`);
			gitignore = "added";
		}
	}
	return { tsconfig, gitignore };
}

export const TSCONFIG_HINT = `"compilerOptions": { "paths": { "quench": ["${TYPES_PATH}"] } }`;
