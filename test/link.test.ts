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

	test("verifying passes each library to forge", () => {
		const args = verifyArgs("/p", 1, {
			address: A1,
			artifact: "src/Ledger.sol:Ledger",
			argsEncoded: "0x",
			libraries: { [STATS]: A2 },
			compiler: { version: "0.8.30", optimizer: { enabled: false, runs: 200 }, viaIR: false },
		} as never, "etherscan");
		expect(args.join(" ")).toContain(`--libraries ${STATS}:${A2}`);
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

	test("plans say they can't link yet", async () => {
		const file = join(project.dir, "links.ts");
		writeFileSync(file, `import { plan } from "quench";\nexport default plan().deploy("ledger", "Ledger", [250]);\n`);
		const { simulate } = await import("../src/script/engine.ts");
		const p = await simulate(ctx, file, { from });
		expect(p.error?.message).toContain("Ledger calls the library Stats; plans can't link libraries yet");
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
