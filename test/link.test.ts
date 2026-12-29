// Libraries: placeholders and linking, libraries that link libraries (each deployed with salt 0,
// where forge script puts them), via-IR builds (no call protection to spot), and verifying with them.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import { encodeFunctionData, getContractAddress, parseAbi } from "viem";
import type { AppContext } from "../src/app.ts";
import { createContext } from "../src/app.ts";
import { CREATE2_FACTORY } from "../src/chain.ts";
import { buildStatus } from "../src/check.ts";
import { codeHash } from "../src/codehash.ts";
import { finalize, prepare } from "../src/deploy.ts";
import type { SignRequest } from "../src/script/engine.ts";
import { execute, simulate } from "../src/script/engine.ts";
import { LIBRARY_SALT, libraryAddress, linkCode, placeholder, sameCode } from "../src/link.ts";
import { verifyArgs } from "../src/verify.ts";
import { EXAMPLE, startAnvil, tempProject } from "./helpers.ts";

const STATS = "src/libraries/Stats.sol:Stats";
const A1: Address = "0x1111111111111111111111111111111111111111";
const A2: Address = "0x2222222222222222222222222222222222222222";

describe("linking", () => {
	test("a library's placeholder is solc's: 17 bytes of keccak256(its fully qualified name)", () => {
		expect(placeholder(STATS)).toBe("__$893bd3cbf06a9aeae5db9f2a82bf9fded0$__");
	});

	test("each given library's placeholders get its address; others stay", () => {
		const other = placeholder("src/X.sol:X");
		const code = `0x60${placeholder(STATS)}00${other}${placeholder(STATS)}` as Hex;
		expect(linkCode(code, { [STATS]: A1 })).toBe(`0x60${"11".repeat(20)}00${other}${"11".repeat(20)}`);
	});

	test("the same code: the build linked to the record's libraries", () => {
		const c = { bytecode: `0x60${placeholder(STATS)}` as Hex, deployedBytecode: `0x61${placeholder(STATS)}` as Hex } as never;
		const linked = (a: Address) => codeHash(linkCode(`0x60${placeholder(STATS)}`, { [STATS]: a }), linkCode(`0x61${placeholder(STATS)}`, { [STATS]: a }));
		expect(sameCode({ codeHash: linked(A1), libraries: { [STATS]: A1 } }, c)).toBe(true);
		expect(sameCode({ codeHash: linked(A1), libraries: { [STATS]: A2 } }, c)).toBe(false);
	});

	test("verifying passes each library to forge, but not for Solar: it would compile other code", () => {
		const args = (version: string) => verifyArgs("/p", 1, {
			address: A1,
			artifact: "src/Ledger.sol:Ledger",
			argsEncoded: "0x",
			libraries: { [STATS]: A2 },
			compiler: { version, optimizer: { enabled: false, runs: 200 }, viaIR: false },
		} as never, "sourcify").join(" ");
		expect(args("0.8.30")).toContain(`--libraries ${STATS}:${A2}`);
		expect(args("0.8.39+commit.a849fe3d.solar.0.3.1")).not.toContain("--libraries");
	});
});

const NESTED = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

library Inner {
    function twice(uint256 x) external pure returns (uint256) { return x * 2; }
}

/// a library that links a library
library Outer {
    function quad(uint256 x) external pure returns (uint256) { return Inner.twice(Inner.twice(x)); }
}

contract UsesOuter {
    function f(uint256 x) external pure returns (uint256) { return Outer.quad(x); }
}
`;

describe("libraries on anvil", () => {
	let anvil: Awaited<ReturnType<typeof startAnvil>>;
	let project: ReturnType<typeof tempProject>;
	let ctx: AppContext;
	let from: Address;

	beforeAll(async () => {
		anvil = await startAnvil();
		project = tempProject(EXAMPLE);
		writeFileSync(join(project.dir, "src", "Nested.sol"), NESTED);
		ctx = await createContext({ cwd: project.dir, rpc: anvil.url, quiet: true });
		from = ctx.anvil!.accounts[0]!;
	}, 60_000);
	afterAll(() => {
		ctx?.cleanup();
		anvil?.stop();
		project?.cleanup();
	});

	async function deploy(contract: string) {
		const { result, prepared } = await prepare(ctx, { contract, from });
		expect(result.errors).toEqual([]);
		const hash = (await ctx.chain.client.request({ method: "eth_sendTransaction", params: [{ from, to: prepared!.tx.to, data: prepared!.tx.data }] } as never)) as Hex;
		return finalize(ctx, prepared!, hash);
	}

	test("a library linking a library: each goes to salt 0, the inner one first", async () => {
		const inner = ctx.contracts.find((c) => c.name === "Inner")!;
		const outer = ctx.contracts.find((c) => c.name === "Outer")!;
		expect([inner.library, outer.library, outer.links]).toEqual([true, true, ["src/Nested.sol:Inner"]]);
		const outerAt = libraryAddress(ctx.contracts, outer)!;

		expect((await prepare(ctx, { contract: "UsesOuter", from })).result.errors[0]?.message).toBe("Outer isn't deployed on Anvil: deploy it first, or give the address of one");
		expect((await prepare(ctx, { contract: "Outer", from })).result.errors[0]?.message).toBe("Inner isn't deployed on Anvil: deploy it first, or give the address of one");

		const i = await deploy("Inner");
		expect(i.salt).toBe(LIBRARY_SALT);
		expect(i.address).toBe(getContractAddress({ opcode: "CREATE2", from: CREATE2_FACTORY, salt: LIBRARY_SALT, bytecode: inner.bytecode }));
		const o = await deploy("Outer");
		expect(o.address).toBe(outerAt);
		expect(o.libraries).toEqual({ "src/Nested.sol:Inner": i.address });
		expect(buildStatus(o, ctx.contracts)).toBe("same");

		const u = await deploy("UsesOuter");
		expect(u.libraries).toEqual({ "src/Nested.sol:Outer": o.address });
		const abi = parseAbi(["function f(uint256) pure returns (uint256)"]);
		const out = await ctx.chain.client.call({ to: u.address, data: encodeFunctionData({ abi, functionName: "f", args: [3n] }) });
		expect(BigInt(out.data!)).toBe(12n);
	}, 60_000);

	test("the example's libraries plan: Stats, then Ledger linked to it, then calls through it", async () => {
		const p = await simulate(ctx, join(project.dir, "deploy", "libraries.ts"), { from });
		expect(p.error).toBeUndefined();
		expect(p.units.map((u) => `${u.key}:${u.status}`)).toEqual(["stats:deployed", "ledger:deployed", "record:done", "average:done"]);
		expect(p.units[3]!.value).toBe("1950"); // 1000 and 3000 less 2.5%, averaged by the linked Stats
	}, 60_000);

	test("a plan: a library not deployed anywhere says how to deploy it", async () => {
		const file = join(project.dir, "nolib.ts");
		writeFileSync(file, `import { plan } from "quench";\nexport default plan().deploy("ledger", "Ledger", [250]);\n`);
		const p = await simulate(ctx, file, { from });
		expect(p.error?.message).toBe('Ledger: Stats isn\'t deployed on Anvil: deploy it in an earlier unit (.deploy("stats", "Stats")), or give its address ({ libraries: { Stats: "0x…" } })');
	}, 60_000);

	test("a plan: an option for a library it doesn't link", async () => {
		const file = join(project.dir, "badlib.ts");
		writeFileSync(file, `import { plan } from "quench";\nexport default plan().deploy("ledger", "Ledger", [250], { libraries: { Fees: "0x0000000000000000000000000000000000000001" } });\n`);
		expect((await simulate(ctx, file, { from })).error?.message).toBe('Ledger: Ledger doesn\'t link "Fees"; it links Stats');
	}, 60_000);

	test("a plan deploys the library (salt 0), links it into the next unit, and the live run records both", async () => {
		const stats = ctx.contracts.find((c) => c.name === "Stats")!;
		const statsAt = libraryAddress(ctx.contracts, stats)!;
		const file = join(project.dir, "libs.ts");
		writeFileSync(file, `import { plan } from "quench";
export default plan()
	.deploy("stats", "Stats")
	.deploy("ledger", "Ledger", [250]);
`);
		const expected = await simulate(ctx, file, { from });
		expect(expected.error).toBeUndefined();
		const [s, l] = expected.units;
		expect(s).toMatchObject({ status: "deployed", address: statsAt });
		expect(l).toMatchObject({ status: "deployed", libraries: { Stats: statsAt } });
		expect(l!.deps).toContain("stats");

		const submit = async (req: SignRequest) =>
			(await ctx.chain.client.request({ method: "eth_sendTransaction", params: [{ from, ...(req.tx.to ? { to: req.tx.to } : {}), data: req.tx.data }] } as never)) as Hex;
		const run = execute(ctx, file, { expected, submit });
		await run.done;
		expect(run.plan.error).toBeUndefined();
		expect(ctx.store.get("Stats", 1)).toMatchObject({ address: statsAt, salt: LIBRARY_SALT });
		const ledger = ctx.store.get("Ledger", 1)!;
		expect(ledger.libraries).toEqual({ [stats.fqn]: statsAt });
		expect(buildStatus(ledger, ctx.contracts)).toBe("same");

		// run again: both reused, nothing to sign
		const again = await simulate(ctx, file, { from });
		expect(again.units.map((u) => u.status)).toEqual(["reused", "reused"]);

		// or named explicitly, as a handle: the same address, and a dependency on that unit
		const explicit = join(project.dir, "libs2.ts");
		writeFileSync(explicit, `import { plan } from "quench";
export default plan()
	.use("lib", "Stats")
	.deploy("ledger", "Ledger", [300], ({ lib }) => ({ as: "Ledger300", libraries: { Stats: lib } }));
`);
		const e = await simulate(ctx, explicit, { from });
		expect(e.error).toBeUndefined();
		expect(e.units[1]).toMatchObject({ status: "deployed", libraries: { Stats: statsAt } });
		expect(e.units[1]!.deps).toContain("lib");
	}, 60_000);
});

test("via-IR: libraries are found from their source (no call protection in the code)", async () => {
	const anvil = await startAnvil();
	const project = tempProject(EXAMPLE);
	const toml = join(project.dir, "foundry.toml");
	writeFileSync(toml, readFileSync(toml, "utf8").replace("[profile.default]", "[profile.default]\nvia_ir = true"));
	const ctx = await createContext({ cwd: project.dir, rpc: anvil.url, quiet: true });
	try {
		const byName = (n: string) => ctx.contracts.find((c) => c.name === n)!;
		expect(byName("Stats").deployedBytecode.startsWith("0x73")).toBe(false);
		expect(byName("Stats")).toMatchObject({ library: true, deployable: true });
		expect(byName("Percent")).toMatchObject({ library: true, deployable: false });
		expect(byName("Ledger").links).toEqual([STATS]);
	} finally {
		ctx.cleanup();
		anvil.stop();
		project.cleanup();
	}
}, 120_000);
