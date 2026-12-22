// The CREATE2 factory as msg.sender: warn when a constructor would make it the owner or admin.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address } from "viem";
import type { AppContext } from "../src/app.ts";
import { createContext } from "../src/app.ts";
import { prepare } from "../src/deploy.ts";
import { simulate } from "../src/script/engine.ts";
import { startAnvil, tempProject } from "./helpers.ts";

const ALICE: Address = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";

describe("factory ownership", () => {
	let anvil: Awaited<ReturnType<typeof startAnvil>>;
	let project: ReturnType<typeof tempProject>;
	let ctx: AppContext;

	beforeAll(async () => {
		anvil = await startAnvil();
		project = tempProject();
		// AccessControl-style: whoever deploys gets DEFAULT_ADMIN_ROLE
		writeFileSync(join(project.dir, "src", "Admin.sol"), `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
contract Admin {
    mapping(bytes32 => mapping(address => bool)) roles;
    constructor() { roles[bytes32(0)][msg.sender] = true; }
    function hasRole(bytes32 role, address account) external view returns (bool) { return roles[role][account]; }
}
contract GivenOwner {
    address public owner;
    constructor(address o) { owner = o; }
}
`);
		ctx = await createContext({ cwd: project.dir, rpc: anvil.url, quiet: true });
	}, 60_000);
	afterAll(() => {
		ctx?.cleanup();
		anvil?.stop();
		project?.cleanup();
	});

	test("owner = msg.sender through CREATE2: warned", async () => {
		const { result } = await prepare(ctx, { contract: "Owned", args: [], from: ALICE });
		expect(result.errors).toEqual([]);
		expect(result.ownership).toHaveLength(1);
		expect(result.ownership![0]).toContain("owner() would be the CREATE2 factory");
		expect(result.ownership![0]).toContain("give it an ENS name");
		expect(result.warnings).toContain(result.ownership![0]!);
	});

	test("with CREATE the deployer is the owner: no warning", async () => {
		const { result } = await prepare(ctx, { contract: "Owned", args: [], from: ALICE, method: "create" });
		expect(result.errors).toEqual([]);
		expect(result.ownership).toBeUndefined();
	});

	test("an owner passed as an argument: no warning", async () => {
		const { result } = await prepare(ctx, { contract: "GivenOwner", args: [ALICE], from: ALICE });
		expect(result.ownership).toEqual([]);
	});

	test("DEFAULT_ADMIN_ROLE granted to msg.sender: warned", async () => {
		const { result } = await prepare(ctx, { contract: "Admin", args: [], from: ALICE });
		expect(result.ownership).toHaveLength(1);
		expect(result.ownership![0]).toContain("DEFAULT_ADMIN_ROLE");
	});

	test("plans carry it on the unit", async () => {
		const file = join(project.dir, "owned.ts");
		writeFileSync(file, `import { plan } from "quench";\nexport default plan().deploy("owned", "Owned", []);\n`);
		const p = await simulate(ctx, file, { from: ALICE });
		expect(p.error).toBeUndefined();
		expect(p.units[0]!.warnings?.[0]).toContain("owner() would be the CREATE2 factory");
	});
});
