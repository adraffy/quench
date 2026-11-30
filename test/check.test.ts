// quench check: each record against the chain (code there and the same, immutables aside) and
// each label's latest version against the build.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import type { AppContext } from "../src/app.ts";
import { createContext } from "../src/app.ts";
import { checkRecords, codeMatches } from "../src/check.ts";
import { finalize, prepare } from "../src/deploy.ts";
import { Store } from "../src/store.ts";
import { startAnvil, tempProject } from "./helpers.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

let anvil: Awaited<ReturnType<typeof startAnvil>>;
let project: ReturnType<typeof tempProject>;
let ctx: AppContext;
let alice: Address;

async function deploy(contract: string, label: string, args: unknown[] = []) {
	const { prepared, result } = await prepare(ctx, { contract, label, args, from: alice });
	if (!prepared) throw new Error(JSON.stringify(result.errors));
	const hash = (await ctx.chain.client.request({ method: "eth_sendTransaction", params: [{ from: alice, to: prepared.tx.to ?? undefined, data: prepared.tx.data, value: prepared.tx.value }] } as never)) as Hex;
	return finalize(ctx, prepared, hash);
}

const setCode = (address: Address, code: Hex) => ctx.chain.client.request({ method: "anvil_setCode", params: [address, code] } as never);

beforeAll(async () => {
	anvil = await startAnvil();
	project = tempProject();
	ctx = await createContext({ cwd: project.dir, rpc: anvil.url, quiet: true });
	// records in the project's deployments/31337, as on a real chain, so the CLI sees them
	ctx.store = new Store(project.dir, 31337);
	[alice] = ctx.anvil!.accounts as [Address];
	const a = await deploy("A", "A");
	await deploy("A", "A"); // v2
	await deploy("B", "B", [a.address, "7", "1", { a: a.address, b: "7", c: [] }, [a.address, alice]]);
	await deploy("Owned", "Owned");
}, 90_000);
afterAll(() => {
	ctx?.cleanup();
	anvil?.stop();
	project?.cleanup();
});

describe("codeMatches", () => {
	test("only zeroed bytes (immutables) may differ", () => {
		expect(codeMatches("0x6001aabb", "0x6001aabb")).toBe(true);
		expect(codeMatches("0x6001aabb", "0x60010000")).toBe(true);
		expect(codeMatches("0x6001aabb", "0x6002aabb")).toBe(false);
		expect(codeMatches("0x6001aa", "0x6001aabb")).toBe(false);
		expect(codeMatches("0x", "0x")).toBe(false);
	});
});

describe("checkRecords", () => {
	test("everything on chain and the same as the build; B's immutable doesn't count", async () => {
		const results = await checkRecords(ctx.chain.client, ctx.store.all(), ctx.contracts);
		expect(results.map((r) => [r.label, r.version, r.code, r.build])).toEqual([
			["A", 1, "ok", undefined], // not the latest A: the build isn't compared
			["A", 2, "ok", "same"],
			["B", 1, "ok", "same"],
			["Owned", 1, "ok", "same"],
		]);
	});

	test("the build moved on, or dropped the contract", async () => {
		const contracts = ctx.contracts
			.filter((c) => c.name !== "Owned")
			.map((c) => (c.name === "B" ? { ...c, bytecode: `${c.bytecode}00` as Hex } : c));
		const byLabel = Object.fromEntries((await checkRecords(ctx.chain.client, ctx.store.all(), contracts)).map((r) => [`${r.label}${r.version}`, r.build]));
		expect(byLabel).toMatchObject({ A2: "same", B1: "changed", Owned1: "gone" });
	});

	test("missing and different code", async () => {
		const owned = ctx.store.get("Owned", 1)!;
		const a1 = ctx.store.get("A", 1)!;
		await setCode(owned.address, "0x");
		await setCode(a1.address, ctx.store.get("B", 1)!.deployedBytecode);
		const byLabel = Object.fromEntries((await checkRecords(ctx.chain.client, ctx.store.all())).map((r) => [`${r.label}${r.version}`, r.code]));
		expect(byLabel).toEqual({ A1: "different", A2: "ok", B1: "ok", Owned1: "missing" });
	});
});

describe("quench check", () => {
	const run = (...args: string[]) => {
		const p = Bun.spawnSync([process.execPath, CLI, "check", "--root", project.dir, "--no-build", "--rpc", anvil.url, ...args], { env: { ...process.env, NO_COLOR: "1" } });
		return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
	};

	test("lists each record and fails on missing or different code", () => {
		const { code, out } = run();
		expect(code).toBe(1);
		expect(out).toContain("Anvil (31337)");
		expect(out).toMatch(/✗ A v1\s+0x[0-9a-fA-F]{40}\s+different code at this address/);
		expect(out).toMatch(/✓ A v2\s+0x[0-9a-fA-F]{40}\s+on chain/);
		expect(out).toMatch(/✗ Owned v1\s+0x[0-9a-fA-F]{40}\s+no code at this address/);
		expect(out).toContain("2 on chain · 1 missing · 1 different");
	});

	test("--json", () => {
		const { code, out } = run("--json");
		expect(code).toBe(1);
		const [chain] = JSON.parse(out);
		expect(chain).toMatchObject({ chainId: 31337, chain: "Anvil" });
		expect(chain.results).toHaveLength(4);
	});
});
