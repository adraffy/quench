import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import type { AppContext } from "../src/app.ts";
import { createContext } from "../src/app.ts";
import { finalize, prepare } from "../src/deploy.ts";
import type { SimulateOptions } from "../src/script/engine.ts";
import { simulate } from "../src/script/engine.ts";
import { formatPlan, planJSON } from "../src/script/plan.ts";
import { EXAMPLE, startAnvil, tempProject } from "./helpers.ts";

let anvil: Awaited<ReturnType<typeof startAnvil>>;
let project: ReturnType<typeof tempProject>;
let ctx: AppContext;
let alice: Address;

/** Write a plan (the chain after `plan()`) into the temp project and simulate it. */
async function run(name: string, chain: string, opts: SimulateOptions = {}) {
	const file = join(project.dir, "deploy", `${name}.ts`);
	writeFileSync(file, `import { parseEther, plan } from "quench";\nexport default plan()${chain};\n`);
	return simulate(ctx, file, opts);
}

const summary = (plan: Awaited<ReturnType<typeof run>>) => plan.units.map((u) => `${u.key}:${u.status}`);

/** Really deploy on the target chain (as picker mode would), so plans can reuse it. */
async function deployForReal(contract: string, args: unknown[], label?: string) {
	const { prepared, result } = await prepare(ctx, { contract, args, label, from: alice });
	if (!prepared) throw new Error(JSON.stringify(result.errors));
	const hash = (await ctx.chain.client.request({
		method: "eth_sendTransaction",
		params: [{ from: alice, to: prepared.tx.to, data: prepared.tx.data }],
	} as never)) as Hex;
	return finalize(ctx, prepared, hash);
}

beforeAll(async () => {
	anvil = await startAnvil();
	project = tempProject(EXAMPLE);
	ctx = await createContext({ cwd: project.dir, rpc: anvil.url, quiet: true });
	alice = ctx.anvil!.accounts[0]!;
}, 60_000);

afterAll(() => {
	ctx?.cleanup();
	anvil?.stop();
	project?.cleanup();
});

describe("units", () => {
	test("the example: every unit, exact dependencies, logs and values", async () => {
		const plan = await simulate(ctx, join(project.dir, "deploy", "example.ts"));
		expect(plan.error).toBeUndefined();
		expect(summary(plan)).toEqual(["symbol:done", "token:deployed", "vault:deployed", "fund:done", "held:done", "registry:deployed"]);
		const [symbol, token, vault, fund, held, registry] = plan.units;
		expect(symbol!.value).toBe("EX");
		expect(symbol!.source).toBe("default");
		expect(token!.deps).toEqual(["symbol", "wallet"]);
		expect(vault!.deps).toEqual(["token", "wallet"]);
		expect(vault!.args![0]).toBe(token!.address);
		expect(fund!.deps).toEqual(["token", "vault"]);
		expect(fund!.steps.map((s) => s.fn)).toEqual(["approve(address,uint256)", "deposit(uint256)"]);
		expect(fund!.logs).toEqual(["deposited 100 EX"]);
		expect(held!.value).toBe("100000000000000000000");
		expect(registry!.deps).toEqual(["wallet"]);
		expect(plan.prompts).toEqual([{ key: "symbol", type: "string", label: "Token symbol", description: undefined, default: "EX", value: "EX", source: "default" }]);
		expect(BigInt(plan.gas)).toBeGreaterThan(1_000_000n);
		expect(ctx.store.all()).toEqual([]); // nothing recorded for real
	}, 30_000);

	test("--set values for prompts are typed by the prompt", async () => {
		const plan = await simulate(ctx, join(project.dir, "deploy", "example.ts"), { values: { symbol: "EXX" } });
		expect(plan.units[0]!.value).toBe("EXX");
		expect(plan.units[0]!.source).toBe("set");
		const bad = await run("uintprompt", `.prompt("n", "uint8")`, { values: { n: "300" } });
		expect(bad.error?.message).toContain("out of range for uint8");
	}, 30_000);

	test("a prompt without a value or default", async () => {
		const plan = await run("noval", `.prompt("cap", "uint256").compute("x", ({ cap }) => cap)`);
		expect(plan.error?.message).toBe('prompt "cap" (uint256) needs a value: --set cap=…');
		expect(summary(plan)).toEqual(["cap:failed", "x:not run"]);
	}, 30_000);

	test("JSON and text output", async () => {
		const plan = await run("tiny", `.deploy("t", "Token", ({ wallet }) => ["T", "T", 18, 1n, wallet])`);
		const j = JSON.parse(planJSON(plan));
		expect(j.units[0].status).toBe("deployed");
		expect(j.units[0].args[3]).toBe("1");
		const text = formatPlan(plan);
		expect(text).toContain("Token v1");
		expect(text).toContain("deploy (create2)");
		expect(text).toContain("1 transaction");
	}, 30_000);

	test("sender: --from, else a placeholder", async () => {
		const bob = ctx.anvil!.accounts[1]!;
		expect((await run("s1", "")).senderSource).toBe("placeholder");
		const p = await run("s2", `.compute("me", ({ wallet }) => wallet)`, { from: bob });
		expect(p.sender).toBe(bob);
		expect(p.units[0]!.value).toBe(bob);
	}, 30_000);

	test("labels: the same contract twice with as:, and use()", async () => {
		const plan = await run("labels", `
			.deploy("usdc", "Token", ({ wallet }) => ["USD Coin", "USDC", 6, 1n, wallet], { as: "USDC" })
			.deploy("dai", "Token", ({ wallet }) => ["Dai", "DAI", 18, 1n, wallet], { as: "DAI" })
			.use("again", "USDC")
			.compute("sym", ({ again }) => again.symbol())`);
		expect(plan.error).toBeUndefined();
		expect(plan.units.map((u) => `${u.key}:${u.label ?? u.value}`)).toEqual(["usdc:USDC", "dai:DAI", "again:USDC", "sym:USDC"]);
	}, 30_000);

	test("the same label twice in one plan is an error", async () => {
		const plan = await run("dup", `
			.deploy("a", "Token", ({ wallet }) => ["A", "A", 18, 1n, wallet])
			.deploy("b", "Token", ({ wallet }) => ["B", "B", 18, 1n, wallet])`);
		expect(plan.error?.message).toContain('"a" already deploys Token v1');
	}, 30_000);

	test("null args skip a deploy", async () => {
		const plan = await run("skip", `
			.prompt("want", "bool", { default: false })
			.deploy("t", "Token", ({ want, wallet }) => (want ? ["T", "T", 18, 1n, wallet] : null))`);
		expect(summary(plan)).toEqual(["want:done", "t:skipped"]);
		expect(plan.gas).toBe("0");
	}, 30_000);
});

describe("versions", () => {
	let token: Awaited<ReturnType<typeof deployForReal>>;

	beforeAll(async () => {
		token = await deployForReal("Token", ["Example", "EX", "18", "1000", alice]);
	}, 30_000);

	test("same code and args: reused, not redeployed", async () => {
		const plan = await run("reuse", `.deploy("t", "Token", ["Example", "EX", 18, 1000n, "${alice}"])`);
		expect(plan.error).toBeUndefined();
		expect(plan.units[0]!.status).toBe("reused");
		expect(plan.units[0]!.address).toBe(token.address);
		expect(plan.gas).toBe("0");
	}, 30_000);

	test("different args: an error that says what changed and how to fix it", async () => {
		const plan = await run("diff", `.deploy("t", "Token", ["Example", "EXX", 18, 1000n, "${alice}"])`);
		expect(plan.error?.unit).toBe("t");
		expect(plan.error?.message).toContain("Token v1 is already deployed");
		expect(plan.error?.message).toContain('args[1] symbol_  "EX" → "EXX"');
		expect(plan.error?.message).toContain("{ version: 2 }");
	}, 30_000);

	test("a new version deploys", async () => {
		const plan = await run("v2", `.deploy("t", "Token", ["Example", "EXX", 18, 1000n, "${alice}"], { version: 2 })`);
		expect(plan.units[0]!.status).toBe("deployed");
		expect(plan.units[0]!.version).toBe(2);
	}, 30_000);

	test("use() and at()", async () => {
		const plan = await run("use", `
			.use("t", "Token")
			.at("same", "IERC20", ({ t }) => t.address)
			.compute("bal", ({ same }) => same.balanceOf("${alice}"))`);
		expect(plan.error).toBeUndefined();
		expect(plan.units.map((u) => u.kind)).toEqual(["use", "at", "compute"]);
		expect(plan.units[2]!.value).toBe("1000");
	}, 30_000);
});

describe("errors", () => {
	test("using a later unit", async () => {
		const plan = await run("later", `
			.deploy("vault", "Vault", ({ token, wallet }) => [token, wallet, 1n])
			.deploy("token", "Token", ({ wallet }) => ["T", "T", 18, 1n, wallet])`);
		expect(plan.error?.message).toBe('"vault" uses "token", which comes later in the plan');
		expect(plan.error?.at).toContain("later.ts");
		expect(summary(plan)).toEqual(["vault:failed", "token:not run"]);
	}, 30_000);

	test("using a name that doesn't exist", async () => {
		const plan = await run("typo", `.compute("x", ({ tokn }) => tokn)`);
		expect(plan.error?.message).toBe('"x" uses "tokn", but there\'s no unit by that name');
	}, 30_000);

	test("transactions only in call units", async () => {
		const plan = await run("txcompute", `
			.deploy("t", "Token", ({ wallet }) => ["T", "T", 18, 1n, wallet], { as: "Scratch" })
			.compute("x", ({ t, wallet }) => t.approve(wallet, 1n))`);
		expect(plan.error?.message).toContain('sends a transaction; do that in a call() unit, not in "x" (a compute)');
	}, 30_000);

	test("unknown function, with the list of what exists", async () => {
		const plan = await run("nofn", `
			.deploy("t", "Token", ({ wallet }) => ["T", "T", 18, 1n, wallet], { as: "Scratch2" })
			.call("m", ({ t }) => t.mint(1n))`);
		expect(plan.error?.message).toContain('has no function "mint"');
		expect(plan.error?.message).toContain("approve");
		expect(plan.error?.unit).toBe("m");
	}, 30_000);

	test("constructor reverts are decoded", async () => {
		const plan = await run("revert", `.deploy("v", "Vault", ({ wallet }) => [wallet, wallet, 1n])`);
		expect(plan.error?.message).toContain("NotAContract");
	}, 30_000);

	test("bad arguments name the parameter", async () => {
		const plan = await run("badarg", `.deploy("t", "Token", ({ wallet }) => ["T", "T", 300, 1n, wallet])`);
		expect(plan.error?.message).toContain("decimals_");
		expect(plan.error?.message).toContain("out of range");
	}, 30_000);

	test("a unit that throws", async () => {
		const plan = await run("throws", `.compute("x", () => { throw new Error("boom"); })`);
		expect(plan.error).toMatchObject({ unit: "x", n: 1, message: "boom" });
	}, 30_000);

	test("invalid plans fail when loaded", async () => {
		await expect(run("dupkey", `.compute("a", () => 1).compute("a", () => 2)`)).rejects.toThrow('two units named "a"');
		await expect(run("reserved", `.compute("wallet", () => 1)`)).rejects.toThrow('"wallet" is reserved');
	}, 30_000);
});

describe("cli", () => {
	const cli = join(import.meta.dir, "..", "src", "cli.ts");
	const quench = (...args: string[]) => {
		const p = Bun.spawnSync([process.execPath, cli, "--root", project.dir, "--no-build", ...args], { env: { ...process.env, NO_COLOR: "1" } });
		return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
	};

	test("--dry prints the plan and exits 0; --set reaches prompts", () => {
		const r = quench(join(project.dir, "deploy", "example.ts"), "--rpc", anvil.url, "--dry", "--set", "symbol=CLI");
		expect(r.code).toBe(0);
		expect(r.out).toContain("↳ Token.approve");
		expect(r.out).toContain('"CLI" (--set, string)');
		expect(r.out).toContain("5 transactions");
	}, 60_000);

	test("--json prints only JSON on stdout", () => {
		const r = quench(join(project.dir, "deploy", "example.ts"), "--rpc", anvil.url, "--json");
		expect(r.code).toBe(0);
		expect(JSON.parse(r.out).units).toHaveLength(6);
	}, 60_000);

	test("a failing plan exits 1", () => {
		const r = quench(join(project.dir, "deploy", "throws.ts"), "--rpc", anvil.url, "--dry");
		expect(r.code).toBe(1);
		expect(r.out).toContain("✗ x (#1): boom");
	}, 60_000);

	test("--set must be key=value", () => {
		const r = quench(join(project.dir, "deploy", "example.ts"), "--rpc", anvil.url, "--dry", "--set", "oops");
		expect(r.code).toBe(1);
		expect(r.err).toContain("--set expects key=value");
	}, 60_000);
});
