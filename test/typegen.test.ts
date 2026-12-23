import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decodeFunctionResult, encodeAbiParameters } from "viem";
import type { Contract } from "../src/artifacts.ts";
import { loadArtifacts } from "../src/artifacts.ts";
import { loadProject } from "../src/project.ts";
import { planFolders, scaffold, setupEditor, starterPlan } from "../src/script/scaffold.ts";
import { generateTypes, recordedLabels, writeTypes } from "../src/script/typegen.ts";
import { EXAMPLE, tempProject } from "./helpers.ts";

const TSC = join(import.meta.dir, "..", "node_modules", ".bin", "tsc");

let project: ReturnType<typeof tempProject>;
let contracts: Contract[];

/** Run tsc on the project; returns "file(line,col): error TSxxxx: …" lines. */
function tsc(dir: string): string[] {
	const p = Bun.spawnSync([TSC, "-p", join(dir, "tsconfig.json"), "--pretty", "false"], { cwd: dir });
	return p.stdout
		.toString()
		.split("\n")
		.filter((l) => l.includes("error TS"))
		.map((l) => l.slice(l.indexOf("deploy/")));
}

beforeAll(async () => {
	project = tempProject(EXAMPLE);
	const p = await loadProject(project.dir);
	contracts = loadArtifacts(p);
	writeTypes(project.dir, contracts);
	writeFileSync(
		join(project.dir, "tsconfig.json"),
		JSON.stringify({
			compilerOptions: { target: "ESNext", module: "ESNext", moduleResolution: "bundler", strict: true, noEmit: true, paths: { quench: ["./.quench/quench.d.ts"] } },
			include: ["deploy", ".quench"],
		}),
	);
}, 60_000);

afterAll(() => project?.cleanup());

describe("generated types", () => {
	test("the example plan typechecks", () => {
		expect(tsc(project.dir)).toEqual([]);
	}, 60_000);

	test("mistakes are editor errors", () => {
		writeFileSync(
			join(project.dir, "deploy", "bad.ts"),
			`import { parseEther, plan } from "quench";
export default plan()
	.deploy("vault", "Vault", ({ token, wallet }) => [token, wallet, 1n])
	.deploy("token", "Token", ({ wallet }) => ["T", "T", 18, wallet, wallet])
	.deploy("nope", "Tokn", [])
	.call("fund", ({ token }) => token.mint(1n))
	.compute("bal", async ({ token, wallet }) => { const b: string = await token.balanceOf(wallet); return b; })
	.deploy("reg", "Registry", ({ wallet }) => [wallet, "0x00", 7, ["a"]])
	.deploy("split", "Splitter", ({ wallet }) => [[{ account: wallet, shares: "1.5 ether" }]], { value: parseEther("1") })
	.at("named", "Token", "usdc.eth")
	.deploy("vault2", "Vault", ({ wallet }) => ["usdc.eth", wallet, 1n], { as: "Vault2" })
	.deploy("reg2", "Registry", ({ wallet }) => [wallet, "0x00", "Closed", []], { as: "Reg2" })
	.deploy("reg3", "Registry", ({ wallet }) => [wallet, "0x00", "Close", []], { as: "Reg3" });
`,
		);
		const errors = tsc(project.dir);
		const lines = errors.map((e) => Number(e.match(/\((\d+),/)?.[1]));
		// (the ENS names in the last two units typecheck)
		expect(lines).toEqual([3, 4, 5, 6, 7, 13]); // later unit · address as uint · no such contract · no such function · bigint as string · no such enum member
		expect(errors[0]).toContain("Property 'token' does not exist");
		expect(errors[2]).toContain('"Tokn"');
		expect(errors[3]).toContain("Property 'mint' does not exist");
	}, 60_000);

	test("overloads and signatures", () => {
		const fake = {
			...contracts.find((c) => c.name === "Token")!,
			abi: [
				{ type: "function", name: "f", inputs: [{ name: "a", type: "uint256" }], outputs: [], stateMutability: "nonpayable" },
				{ type: "function", name: "f", inputs: [{ name: "a", type: "address" }], outputs: [], stateMutability: "nonpayable" },
				{ type: "function", name: "g", inputs: [], outputs: [{ name: "", type: "uint8" }, { name: "", type: "address" }], stateMutability: "view" },
			],
		} as Contract;
		const d = generateTypes([fake]);
		expect(d).toContain('"f"(a: IntLike): Promise<Receipt>;');
		expect(d).toContain('"f"(a: AddressLike): Promise<Receipt>;');
		expect(d).toContain('"f(uint256)"(a: IntLike): Promise<Receipt>;');
		expect(d).toContain('"f(address)"(a: AddressLike): Promise<Receipt>;');
		expect(d).toContain('"g"(): Promise<readonly [number, Address]>;');
	});

	test("a returned integer has the type viem decodes it to", () => {
		for (const type of ["uint8", "int8", "uint48", "int48", "uint56", "int56", "uint256"]) {
			const f = { type: "function", name: "f", inputs: [], outputs: [{ name: "", type }], stateMutability: "view" } as const;
			const value = decodeFunctionResult({ abi: [f], functionName: "f", data: encodeAbiParameters([{ type }], [1n] as never) } as never);
			const fake = { ...contracts.find((c) => c.name === "Token")!, abi: [f] } as unknown as Contract;
			expect(generateTypes([fake])).toContain(`"f"(): Promise<${typeof value}>;`);
		}
	});

	test("small integers work as numbers in a plan", () => {
		const file = join(project.dir, "deploy", "ints.ts");
		writeFileSync(
			file,
			`import { parseUnits, plan } from "quench";
export default plan()
	.deploy("token", "Token", ({ wallet }) => ["T", "T", 18, 1n, wallet])
	.compute("supply", async ({ token }) => parseUnits("100", await token.decimals()) + (await token.totalSupply()))
	.compute("wrong", async ({ token }) => (await token.decimals()) === 18n);
`,
		);
		try {
			const errors = tsc(project.dir).filter((e) => e.startsWith("deploy/ints.ts"));
			expect(errors.map((e) => Number(e.match(/\((\d+),/)?.[1]))).toEqual([5]);
		} finally {
			rmSync(file);
		}
	}, 60_000);

	test("labels from the records type use()", () => {
		const dir = join(project.dir, "deployments", "1", "USDC");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "v1.json"), JSON.stringify({ artifact: "src/Token.sol:Token", abi: [] }));
		expect(recordedLabels(project.dir)).toEqual({ USDC: "Token" });
		expect(generateTypes(contracts, { USDC: "Token" })).toContain('"USDC": "Token";');
	});
});

describe("quench new", () => {
	test("starter plan for a contract", () => {
		const text = starterPlan(contracts.find((c) => c.name === "Splitter"));
		expect(text).toContain('.deploy("splitter", "Splitter", () => [');
		expect(text).toContain("[] /* payees_: tuple[] */");
		expect(starterPlan(undefined)).toContain('.compute("hello"');
	});

	test("creates the plan, tsconfig and .gitignore entry; never overwrites", () => {
		const p = tempProject(EXAMPLE);
		try {
			writeFileSync(join(p.dir, ".gitignore"), "out/\n");
			rmSync(join(p.dir, "tsconfig.json")); // the example has one, for its own plans
			const r = scaffold(p.dir, join(p.dir, "deploy", "new.ts"), contracts.find((c) => c.name === "Token"));
			expect(r).toEqual({ plan: join(p.dir, "deploy", "new.ts"), tsconfig: "created", gitignore: "added" });
			expect(readFileSync(join(p.dir, "deploy", "new.ts"), "utf8")).toContain("quench deploy/new.ts --dry");
			expect(JSON.parse(readFileSync(join(p.dir, "tsconfig.json"), "utf8")).compilerOptions.paths.quench).toEqual(["./.quench/quench.d.ts"]);
			expect(readFileSync(join(p.dir, ".gitignore"), "utf8")).toBe("out/\n# quench: generated types\n.quench/\n");
			// again: the plan exists → error; a second plan leaves tsconfig and .gitignore alone
			expect(() => scaffold(p.dir, join(p.dir, "deploy", "new.ts"), undefined)).toThrow("already exists");
			const r2 = scaffold(p.dir, join(p.dir, "deploy", "two.ts"), undefined);
			expect(r2.tsconfig).toBe("has-mapping");
			expect(r2.gitignore).toBe("present");
		} finally {
			p.cleanup();
		}
	});

	test("an existing tsconfig is never edited", () => {
		const p = tempProject(EXAMPLE);
		try {
			const mine = '{ "compilerOptions": { "strict": true } }\n';
			writeFileSync(join(p.dir, "tsconfig.json"), mine);
			expect(scaffold(p.dir, join(p.dir, "deploy", "x.ts"), undefined).tsconfig).toBe("needs-mapping");
			expect(readFileSync(join(p.dir, "tsconfig.json"), "utf8")).toBe(mine);
			expect(existsSync(join(p.dir, ".gitignore"))).toBe(false);
		} finally {
			p.cleanup();
		}
	});
});

describe("quench types: editor setup without a starter plan", () => {
	const plan = 'import { plan } from "quench";\nexport default plan();\n';

	test("finds the folders holding plans, not dependencies or build output", () => {
		const p = tempProject(EXAMPLE);
		try {
			expect(planFolders(p.dir)).toEqual(["deploy"]);
			// nested in a found folder: covered by its pattern; plans in the root, and elsewhere
			mkdirSync(join(p.dir, "deploy", "mainnet"));
			writeFileSync(join(p.dir, "deploy", "mainnet", "a.ts"), plan);
			writeFileSync(join(p.dir, "root.ts"), plan);
			mkdirSync(join(p.dir, "scripts"));
			writeFileSync(join(p.dir, "scripts", "b.ts"), plan);
			writeFileSync(join(p.dir, "scripts", "other.ts"), "export const x = 1;\n"); // not a plan
			for (const skip of ["lib/dep", "node_modules/pkg", ".hidden"]) {
				mkdirSync(join(p.dir, skip), { recursive: true });
				writeFileSync(join(p.dir, skip, "c.ts"), plan);
			}
			expect(planFolders(p.dir)).toEqual(["", "deploy", "scripts"]);
		} finally {
			p.cleanup();
		}
	});

	test("creates a tsconfig covering those folders, or leaves one alone", () => {
		const p = tempProject(EXAMPLE);
		try {
			rmSync(join(p.dir, "tsconfig.json")); // the example has one, for its own plans
			writeFileSync(join(p.dir, ".gitignore"), "out/");
			expect(setupEditor(p.dir, ["", "deploy", "scripts"])).toEqual({ tsconfig: "created", gitignore: "added" });
			expect(JSON.parse(readFileSync(join(p.dir, "tsconfig.json"), "utf8")).include).toEqual(["*.ts", "deploy/**/*.ts", "scripts/**/*.ts", ".quench"]);
			expect(readFileSync(join(p.dir, ".gitignore"), "utf8")).toBe("out/\n# quench: generated types\n.quench/\n");
			expect(setupEditor(p.dir, ["deploy"])).toEqual({ tsconfig: "has-mapping", gitignore: "present" });
		} finally {
			p.cleanup();
		}
	});
});
