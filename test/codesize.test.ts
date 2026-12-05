// Code size: what prepare reports, and a contract over EIP-170's limit explained before the
// simulation's "constructor failed".

import { afterAll, beforeAll, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address } from "viem";
import type { AppContext } from "../src/app.ts";
import { createContext } from "../src/app.ts";
import { byteLength, CODE_LIMIT, sizeProblems } from "../src/codesize.ts";
import { prepare } from "../src/deploy.ts";
import { EXAMPLE, startAnvil, tempProject } from "./helpers.ts";

let anvil: Awaited<ReturnType<typeof startAnvil>>;
let project: ReturnType<typeof tempProject>;
let ctx: AppContext;
let from: Address;

beforeAll(async () => {
	anvil = await startAnvil();
	project = tempProject(EXAMPLE);
	// a string literal is kept in the deployed code: 25,000 bytes of it is over the limit
	writeFileSync(join(project.dir, "src", "Big.sol"), `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
contract Big {
    function text() external pure returns (string memory) { return "${"a".repeat(25_000)}"; }
}
`);
	ctx = await createContext({ cwd: project.dir, rpc: anvil.url, quiet: true });
	from = ctx.anvil!.accounts[0]!;
}, 120_000);
afterAll(() => {
	ctx?.cleanup();
	anvil?.stop();
	project?.cleanup();
});

test("the limits", () => {
	expect(sizeProblems({ code: CODE_LIMIT, initcode: 49_152 })).toEqual([]);
	expect(sizeProblems({ code: CODE_LIMIT + 1, initcode: 49_153 })).toEqual([
		"the code is 24,577 bytes, over the 24,576-byte limit (EIP-170)",
		"the init code is 49,153 bytes, over the 49,152-byte limit (EIP-3860)",
	]);
	expect(byteLength("0x")).toBe(0);
	expect(byteLength("0x6080")).toBe(2);
});

test("prepare reports the code and init code sizes", async () => {
	const c = ctx.contracts.find((x) => x.name === "Treasury")!;
	const { result } = await prepare(ctx, { contract: "Treasury", from });
	expect(result.errors).toEqual([]);
	expect(result.size).toEqual({ code: byteLength(c.deployedBytecode), initcode: byteLength(result.initcode!) });
	expect(result.size!.code).toBeGreaterThan(0);
}, 30_000);

test("over the limit: said first, before the simulation's error", async () => {
	const { result } = await prepare(ctx, { contract: "Big", from });
	expect(result.size!.code).toBeGreaterThan(CODE_LIMIT);
	expect(result.errors[0]?.message).toBe(`the code is ${result.size!.code.toLocaleString("en-US")} bytes, over the 24,576-byte limit (EIP-170)`);
	expect(result.errors[1]?.message).toStartWith("simulation:");
}, 30_000);
