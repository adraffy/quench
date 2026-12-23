// Enum member names: read from the source, and accepted (and shown) wherever an enum's value goes.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AppContext } from "../src/app.ts";
import { createContext } from "../src/app.ts";
import { loadArtifacts } from "../src/artifacts.ts";
import { finalize, prepare } from "../src/deploy.ts";
import { parseEnums } from "../src/enums.ts";
import { forgeBuild } from "../src/project.ts";
import { simulate } from "../src/script/engine.ts";
import { formatPlan } from "../src/script/plan.ts";
import { coerceArgs, coerceValue, memberOf, withEnums } from "../src/values.ts";
import { EXAMPLE, startAnvil, tempProject } from "./helpers.ts";

/** Level's members, and code that depends on their order. */
const gate = (members: string) => `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
/// enum Fake { No }
interface ILevels {
    enum Level { ${members} } // in the order they were added
}
contract Gate is ILevels {
    struct Grant { address who; Level level; }
    event Granted(address who, Level level);
    mapping(address => Level) public levels;
    uint256 public admins;
    constructor(Level mine) { levels[msg.sender] = mine; }
    function grant(Grant[] calldata grants) external {
        for (uint256 i; i < grants.length; i++) set(grants[i].who, grants[i].level);
    }
    function set(address who, Level level) public {
        if (level == Level.Admin) admins++;
        levels[who] = level;
        emit Granted(who, level);
    }
}
`;

test("parseEnums: by the ABI's name for each, whatever is in comments and strings", () => {
	const source = `
		enum Color { Red, Green } // enum Not { This }
		/* contract X { enum Nor { That } } */
		library L { string constant S = "} enum Str { A }"; function f() internal { { } } enum Inner { A, /* B, */ C } }
		abstract contract K is L2 { struct T { uint8 a; } enum Mode
			{ On,
			  Off } }
		enum Last { Z }`;
	expect(parseEnums(source)).toEqual({ Color: ["Red", "Green"], "L.Inner": ["A", "C"], "K.Mode": ["On", "Off"], Last: ["Z"] });
});

describe("values", () => {
	const mode = { name: "mode", type: "uint8", internalType: "enum Registry.Mode" };
	const enums = { "Registry.Mode": ["Open", "Closed"] };
	const [known] = withEnums([mode], enums);

	test("a name or a number, in lists and structs too", () => {
		expect([coerceValue(known!, "Closed"), coerceValue(known!, " Open "), coerceValue(known!, "1"), coerceValue(known!, 0)]).toEqual([1n, 0n, 1n, 0n]);
		const nested = [{ name: "xs", type: "tuple[]", internalType: "struct R.X[]", components: [mode, { ...mode, name: "all", type: "uint8[2]", internalType: "enum Registry.Mode[2]" }] }];
		expect(coerceArgs(withEnums(nested, enums), [[{ mode: "Closed", all: ["Open", "Closed"] }]])).toEqual([[[1n, [0n, 1n]]]]);
	});

	test("what isn't a member, and names that aren't known", () => {
		expect(() => coerceValue(known!, "closed")).toThrow('mode: "closed" isn\'t in Registry.Mode: Open, Closed');
		expect(() => coerceValue(known!, 2)).toThrow("Registry.Mode has no member 2: 0 Open, 1 Closed");
		expect(() => coerceValue(mode, "Closed")).toThrow("the names in Registry.Mode aren't known here");
		expect(coerceValue(mode, "7")).toBe(7n);
		// a plain integer isn't an enum
		expect(() => coerceValue({ name: "n", type: "uint8" }, "Closed")).toThrow("unknown unit");
	});

	test("a value's name", () => {
		expect([memberOf(1n, ["Open", "Closed"]), memberOf("0", ["Open", "Closed"]), memberOf(5, ["Open"]), memberOf(0, undefined), memberOf("", ["Open"])]).toEqual(["Closed", "Open", undefined, undefined, undefined]);
	});
});

describe("in a project", () => {
	let anvil: Awaited<ReturnType<typeof startAnvil>>;
	let project: ReturnType<typeof tempProject>;
	let ctx: AppContext;
	const file = () => join(project.dir, "src", "Gate.sol");
	const run = (chain: string) => {
		const plan = join(project.dir, "deploy", "gate.ts");
		writeFileSync(plan, `import { plan } from "quench";\nexport default plan()${chain};\n`);
		return simulate(ctx, plan);
	};
	const gateOf = () => loadArtifacts(ctx.project).find((c) => c.name === "Gate")!;

	beforeAll(async () => {
		anvil = await startAnvil();
		project = tempProject(EXAMPLE);
		writeFileSync(file(), gate("None, Read, Admin"));
		ctx = await createContext({ cwd: project.dir, rpc: anvil.url, quiet: true });
	}, 60_000);
	afterAll(() => {
		ctx?.cleanup();
		anvil?.stop();
		project?.cleanup();
	});

	test("a plan takes names for constructor, call and struct values, and shows them", async () => {
		const plan = await run(`
			.deploy("gate", "Gate", ["Admin"])
			.call("grant", async ({ gate, wallet }) => { await gate.grant([{ who: wallet, level: "Read" }, { who: gate, level: 2 }]); })
			.compute("mine", async ({ gate, wallet }) => String(await gate.levels(wallet)))`);
		expect(plan.error).toBeUndefined();
		const [deployed, grant, mine] = plan.units;
		expect(deployed).toMatchObject({ args: ["2"], params: [{ name: "mine", type: "uint8", members: ["None", "Read", "Admin"] }] });
		expect(mine!.value).toBe("1");
		expect(grant!.steps[0]!.params![0]!.components![1]!.members).toEqual(["None", "Read", "Admin"]);
		expect(grant!.steps[0]!.events!.map((e) => e.params![1]!.members?.[Number(e.args![1])])).toEqual(["Read", "Admin"]);
		expect(formatPlan(plan).replace(/\x1b\[[0-9;]*m/g, "")).toContain("level=Read");
	}, 60_000);

	test("a wrong name says which there are", async () => {
		expect((await run(`.deploy("gate", "Gate", ["Owner"])`)).error!.message).toContain('"Owner" isn\'t in ILevels.Level: None, Read, Admin');
	}, 60_000);

	test("source edited since the build: no names rather than maybe-wrong ones", () => {
		const built = readFileSync(file(), "utf8");
		expect(gateOf().enums).toEqual({ "ILevels.Level": ["None", "Read", "Admin"] });
		writeFileSync(file(), gate("None, Admin, Read"));
		expect(gateOf().enums).toBeUndefined();
		writeFileSync(file(), built);
		expect(gateOf().enums).toBeDefined();
	});

	test("a deployed contract keeps the names it was deployed with", async () => {
		const from = ctx.anvil!.accounts[0]!;
		const { prepared, result } = await prepare(ctx, { contract: "Gate", args: ["None"], from });
		expect(result.errors).toEqual([]);
		const hash = await ctx.chain.client.request({ method: "eth_sendTransaction", params: [{ from, to: prepared!.tx.to, data: prepared!.tx.data }] } as never);
		await finalize(ctx, prepared!, hash as never);

		// the next version of the source has them in another order
		writeFileSync(file(), gate("None, Admin, Read"));
		await forgeBuild(project.dir);
		ctx.contracts = loadArtifacts(ctx.project);
		expect(ctx.contracts.find((c) => c.name === "Gate")!.enums).toEqual({ "ILevels.Level": ["None", "Admin", "Read"] });
		const chain = `
			.use("gate", "Gate")
			.call("set", ({ gate, wallet }) => gate.set(wallet, "Admin"))
			.compute("admins", async ({ gate }) => String(await gate.admins()))`;
		const plan = await run(chain);
		expect(plan.error).toBeUndefined();
		expect(plan.units[1]!.steps[0]!.args![1]).toBe("2");
		expect(plan.units[2]!.value).toBe("1");

		// a record from before quench kept them, and a build with other code: ask for the number
		const record = join(ctx.store.dir, "Gate", "v1.json");
		const { enums, ...old } = JSON.parse(readFileSync(record, "utf8"));
		expect(enums).toEqual({ "ILevels.Level": ["None", "Read", "Admin"] });
		writeFileSync(record, JSON.stringify(old));
		ctx.store.reload();
		expect((await run(chain)).error!.message).toContain("give the member's number");
	}, 60_000);
});
