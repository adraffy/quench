import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import type { AppContext } from "../src/app.ts";
import { createContext } from "../src/app.ts";
import { finalize, prepare } from "../src/deploy.ts";
import type { Plan, SignRequest, SimulateOptions } from "../src/script/engine.ts";
import { batchCalls, execute, journalBatch, simulate } from "../src/script/engine.ts";
import type { Resolver } from "../src/ens.ts";
import { Journal } from "../src/script/journal.ts";
import { startServer } from "../src/server.ts";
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

	test("sender: QUENCH_FROM_<chainId> when there's no --from; --from wins", async () => {
		const [, bob, carol] = ctx.anvil!.accounts as [Address, Address, Address];
		process.env.QUENCH_FROM_31337 = carol.toLowerCase();
		try {
			const p = await run("env1", `.compute("me", ({ wallet }) => wallet)`);
			expect(p).toMatchObject({ sender: carol, senderSource: "env" });
			expect(formatPlan(p)).toContain("(QUENCH_FROM_31337)");
			expect((await run("env2", "", { from: carol })).senderSource).toBe("env"); // the page passing it back
			expect(await run("env3", "", { from: bob })).toMatchObject({ sender: bob, senderSource: "flag" });
			process.env.QUENCH_FROM_31337 = "carol";
			await expect(run("env4", "")).rejects.toThrow("QUENCH_FROM_31337 is not an address or an ENS name: carol");
		} finally {
			delete process.env.QUENCH_FROM_31337;
		}
	}, 60_000);

	test("sender: an ENS name, in --from or QUENCH_FROM_<chainId>", async () => {
		const bob = ctx.anvil!.accounts[1]!;
		const ens: Resolver = async (name) => (name === "bob.eth" ? { name, address: bob, via: "Ethereum" } : { name, address: null, via: "Ethereum" });
		const p = await run("ens1", `.compute("me", ({ wallet }) => wallet)`, { from: "bob.eth", ens });
		expect(p).toMatchObject({ sender: bob, senderName: "bob.eth", senderSource: "flag" });
		expect(p.units[0]!.value).toBe(bob);
		expect(formatPlan(p)).toContain("(bob.eth, --from)");
		process.env.QUENCH_FROM_31337 = "bob.eth";
		try {
			expect(await run("ens2", "", { ens })).toMatchObject({ sender: bob, senderName: "bob.eth", senderSource: "env" });
		} finally {
			delete process.env.QUENCH_FROM_31337;
		}
		await expect(run("ens3", "", { from: "nobody.eth", ens })).rejects.toThrow("--from: nobody.eth has no address");
	}, 60_000);

	test("sender without ether: simulated anyway, and the review says what's missing", async () => {
		const broke = "0x000000000000000000000000000000000000dEaD" as Address;
		const p = await run("broke1", `.deploy("c", "src/Counter.sol:Counter", [1], { as: "BrokeCounter" })`, { from: broke });
		expect(p.error).toBeUndefined();
		expect(p.units[0]!.status).toBe("deployed");
		expect(p.funds).toEqual({ balance: "0", needed: p.cost! });
		expect(formatPlan(p)).toContain("the sender has 0 Ξ; this plan needs about");
		// value it doesn't have is an error, not something to simulate around
		const v = await run("broke2", `.deploy("s", "Splitter", ({ wallet }) => [[{ account: wallet, shares: 1n }]], { value: 1n })`, { from: broke });
		expect(v.error?.message).toBe("Splitter v1: the sender has 0 ETH, less than the 0.000000000000000001 ETH this sends");
		// a funded sender has no warning
		expect((await run("broke3", `.deploy("c", "src/Counter.sol:Counter", [2], { as: "BrokeCounter2" })`)).funds).toBeUndefined();
	}, 60_000);

	test("events: what each transaction emitted, decoded, in the plan and --dry", async () => {
		const dead = "0x000000000000000000000000000000000000dEaD";
		const p = await run("events", `
			.deploy("t", "Token", ({ wallet }) => ["Ev", "EV", 18, 1000n, wallet], { as: "EvToken" })
			.call("send", ({ t }) => t.transfer("${dead}", 5n))`);
		expect(p.error).toBeUndefined();
		const [deploy, send] = p.units.flatMap((u) => u.steps);
		// the constructor's Transfer comes from the address being deployed
		expect(deploy!.events).toMatchObject([{ address: deploy!.address, contract: "EvToken", name: "Transfer", args: ["0x0000000000000000000000000000000000000000", p.sender, "1000"] }]);
		expect(send!.events).toMatchObject([{ contract: "EvToken", name: "Transfer", signature: "Transfer(address,address,uint256)", args: [p.sender, dead, "5"] }]);
		const text = formatPlan(p);
		expect(text).toContain("EvToken.Transfer(from=0x0000…0000, to=sender, amount=1000)");
		expect(text).toContain("EvToken.Transfer(from=sender, to=0x0000…dEaD, amount=5)");
	}, 60_000);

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
		// what the page needs to offer "Deploy as v2"
		expect(plan.units[0]).toMatchObject({ conflict: true, version: 1, nextVersion: 2 });
	}, 30_000);

	test("a version set in the page wins over the plan file's", async () => {
		const plan = await run("page", `.deploy("t", "Token", ["Example", "EXX", 18, 1000n, "${alice}"])`, { versions: { t: 2 } });
		expect(plan.error).toBeUndefined();
		expect(plan.units[0]).toMatchObject({ status: "deployed", version: 2, versionSet: true });
		// and a reused deploy can be redeployed as the next version the same way
		const reused = await run("again", `.deploy("t", "Token", ["Example", "EX", 18, 1000n, "${alice}"])`, { versions: { t: 2 } });
		expect(reused.units[0]).toMatchObject({ status: "deployed", version: 2 });
	}, 30_000);

	test("arguments come with their names and types", async () => {
		const plan = await run("params", `.deploy("t", "Token", ["Example", "EX", 18, 1000n, "${alice}"])`);
		expect(plan.units[0]!.params).toEqual([
			{ name: "name_", type: "string" },
			{ name: "symbol_", type: "string" },
			{ name: "decimals_", type: "uint8" },
			{ name: "supply", type: "uint256" },
			{ name: "holder", type: "address" },
		]);
		// a struct's fields come along, so the page can label them
		const split = await run("params2", `.deploy("s", "Splitter", ({ wallet }) => [[{ account: wallet, shares: 1n }]])`);
		expect(split.units[0]!.params).toEqual([{ name: "payees_", type: "tuple[]", components: [{ name: "account", type: "address" }, { name: "shares", type: "uint96" }] }]);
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

describe("live runs", () => {
	const write = (name: string, chain: string) => {
		const file = join(project.dir, "deploy", `${name}.ts`);
		writeFileSync(file, `import { parseEther, plan } from "quench";\nexport default plan()${chain};\n`);
		return file;
	};
	/** a wallet: alice signs with anvil's unlocked account; `failAt` rejects the nth request */
	const wallet = (failAt?: number) => {
		const asked: SignRequest[] = [];
		const submit = async (req: SignRequest) => {
			asked.push(req);
			if (asked.length === failAt) throw new Error("rejected in the wallet");
			return (await ctx.chain.client.request({
				method: "eth_sendTransaction",
				params: [{ from: alice, ...(req.tx.to ? { to: req.tx.to } : {}), data: req.tx.data }],
			} as never)) as Hex;
		};
		return { asked, submit };
	};
	const runLive = async (file: string, expected: Plan, w: ReturnType<typeof wallet>, values?: Record<string, unknown>) => {
		const r = execute(ctx, file, { expected, submit: w.submit, values });
		await r.done;
		return r.plan;
	};
	const activeJournal = (file: string) => existsSync(Journal.path(ctx.store.dir, `deploy/${file.split("/").at(-1)}`, alice));

	const PLAN = `
		.deploy("token", "Token", ({ wallet }) => ["Live", "LIVE", 18, parseEther("1000"), wallet], { as: "LiveToken" })
		.deploy("vault", "Vault", ({ token, wallet }) => [token, wallet, parseEther("1000")], { as: "LiveVault" })
		.call("fund", async ({ token, vault }) => {
			await token.approve(vault, parseEther("10"));
			await vault.deposit(parseEther("10"));
		})
		.compute("held", ({ vault }) => vault.totalDeposits())`;

	test("executes the reviewed plan: each transaction signed, deployments recorded", async () => {
		const file = write("live", PLAN);
		const expected = await simulate(ctx, file, { from: alice });
		expect(expected.error).toBeUndefined();
		const w = wallet();
		const plan = await runLive(file, expected, w);
		expect(plan.error).toBeUndefined();
		expect(w.asked.map((r) => `${r.unit}#${r.index}`)).toEqual(["token#0", "vault#0", "fund#0", "fund#1"]);
		expect(plan.units.map((u) => `${u.key}:${u.status}`)).toEqual(["token:deployed", "vault:deployed", "fund:done", "held:done"]);
		expect(plan.units[3]!.value).toBe("10000000000000000000");
		expect(plan.units.flatMap((u) => u.steps).every((s) => s.hash)).toBe(true);
		const vault = ctx.store.get("LiveVault", 1)!;
		expect(vault.address).toBe(expected.units[1]!.address!);
		expect(vault.deployer).toBe(alice);
		// the run finished: its journal is kept as history, and the next run starts fresh
		expect(activeJournal(file)).toBe(false);
		expect(readdirSync(join(ctx.store.dir, ".runs")).some((f) => f.startsWith("deploy_live.ts@"))).toBe(true);
		const again = await simulate(ctx, file, { from: alice });
		expect(again.units.map((u) => u.status)).toEqual(["reused", "reused", "done", "done"]);
		expect(again.resumed).toBeUndefined();
	}, 60_000);

	test("a run that fails part-way resumes without sending anything twice", async () => {
		const file = write("resume", PLAN.replaceAll("Live", "Res"));
		const expected = await simulate(ctx, file, { from: alice });
		const w1 = wallet(4); // the wallet rejects the deposit
		const first = await runLive(file, expected, w1);
		expect(first.error).toMatchObject({ unit: "fund", message: expect.stringContaining("rejected in the wallet") });
		expect(first.units.map((u) => u.status)).toEqual(["deployed", "deployed", "failed", "not run"]);
		expect(activeJournal(file)).toBe(true);

		// simulating again shows what was sent; the approve isn't sent again
		const plan = await simulate(ctx, file, { from: alice });
		expect(plan.error).toBeUndefined();
		expect(plan.resumed?.steps).toBe(3);
		expect(plan.units.map((u) => u.status)).toEqual(["deployed", "deployed", "done", "done"]);
		expect(plan.units[2]!.steps.map((s) => !!s.replayed)).toEqual([true, false]);

		const w2 = wallet();
		const second = await runLive(file, plan, w2);
		expect(second.error).toBeUndefined();
		expect(w2.asked.map((r) => `${r.unit}#${r.index}`)).toEqual(["fund#1"]);
		expect(second.units[3]!.value).toBe("10000000000000000000"); // deposited once
		expect(activeJournal(file)).toBe(false);
	}, 60_000);

	/** what a wallet does with wallet_sendCalls (non-atomic): send each call, return the hashes */
	const sendAll = async (calls: Exclude<ReturnType<typeof batchCalls>, string>) => {
		const hashes: Hex[] = [];
		for (const c of calls) {
			const hash = (await ctx.chain.client.request({ method: "eth_sendTransaction", params: [{ from: alice, to: c.tx.to, data: c.tx.data }] } as never)) as Hex;
			await ctx.chain.client.waitForTransactionReceipt({ hash }); // mined before the next is estimated
			hashes.push(hash);
		}
		return hashes;
	};

	test("a batch: sent in one wallet request, then recorded without asking again", async () => {
		const file = write("batch", PLAN.replaceAll("Live", "Bat"));
		const expected = await simulate(ctx, file, { from: alice });
		expect(expected.txGasLimit).toBe((2n ** 24n).toString()); // anvil's 30M block gas limit is higher
		const calls = batchCalls(expected);
		if (typeof calls === "string") throw new Error(calls);
		expect(calls.map((c) => `${c.unit}#${c.index}`)).toEqual(["token#0", "vault#0", "fund#0", "fund#1"]);
		const hashes = await sendAll(calls);
		expect(journalBatch(ctx, file, expected, "b1", calls, hashes)).toBe(4);

		const w = wallet();
		const r = execute(ctx, file, { expected, submit: w.submit, batch: "b1" });
		await r.done;
		expect(r.plan.error).toBeUndefined();
		expect(w.asked).toEqual([]);
		expect(r.plan.units.flatMap((u) => u.steps).map((s) => [!!s.batched, !!s.replayed])).toEqual(Array(4).fill([true, false]));
		expect(ctx.store.get("BatVault", 1)?.transactionHash).toBe(hashes[1]);
		expect(r.plan.units[3]!.value).toBe("10000000000000000000");
		expect(activeJournal(file)).toBe(false);
	}, 60_000);

	test("a batch that stopped part-way: the rest is asked for one by one", async () => {
		const file = write("halfbatch", PLAN.replaceAll("Live", "Half"));
		const expected = await simulate(ctx, file, { from: alice });
		const calls = batchCalls(expected) as Exclude<ReturnType<typeof batchCalls>, string>;
		const hashes = await sendAll(calls.slice(0, 2)); // the deploys went through, the calls didn't
		expect(journalBatch(ctx, file, expected, "b2", calls, hashes)).toBe(2);
		const w = wallet();
		const r = execute(ctx, file, { expected, submit: w.submit, batch: "b2" });
		await r.done;
		expect(r.plan.error).toBeUndefined();
		expect(w.asked.map((q) => `${q.unit}#${q.index}`)).toEqual(["fund#0", "fund#1"]);
	}, 60_000);

	test("CREATE deploys and single transactions aren't batched", async () => {
		const one = await simulate(ctx, write("one", `.deploy("t", "Token", ({ wallet }) => ["O", "O", 18, 1n, wallet], { as: "OneToken" })`), { from: alice });
		expect(batchCalls(one)).toBe("fewer than two transactions to send");
		const create = await simulate(ctx, write("create", `
			.deploy("a", "Token", ({ wallet }) => ["A", "A", 18, 1n, wallet], { as: "CrA", method: "create" })
			.deploy("b", "Token", ({ wallet }) => ["B", "B", 18, 1n, wallet], { as: "CrB" })`), { from: alice });
		expect(batchCalls(create)).toBe("a CREATE deployment can't be batched");
	}, 60_000);

	test("stops before sending anything the reviewed plan doesn't have", async () => {
		const file = write("diverge", `
			.prompt("sym", "string", { default: "A" })
			.deploy("t", "Token", ({ sym, wallet }) => ["D", sym, 18, 1n, wallet], { as: "DivToken" })`);
		const expected = await simulate(ctx, file, { from: alice });
		const w = wallet();
		const plan = await runLive(file, expected, w, { sym: "B" });
		expect(plan.error?.message).toContain("differs from the plan you reviewed");
		expect(w.asked).toEqual([]);
		expect(ctx.store.get("DivToken", 1)).toBeUndefined();
	}, 60_000);

	test("a plan file that changed shape since the simulation", async () => {
		const file = write("shape", `.compute("a", () => 1)`);
		const expected = await simulate(ctx, file, { from: alice });
		write("shape", `.compute("b", () => 1)`);
		const plan = await runLive(file, expected, wallet());
		expect(plan.error?.message).toContain("changed since it was simulated");
	}, 60_000);
});

describe("server: the page drives a run", () => {
	test("simulate as the wallet, execute, sign each request, done", async () => {
		const file = join(project.dir, "deploy", "served.ts");
		writeFileSync(file, `import { plan } from "quench";
export default plan()
	.prompt("sym", "string", { default: "S" })
	.deploy("t", "Token", ({ sym, wallet }) => ["Served", sym, 18, 5n, wallet], { as: "ServedToken" })
	.call("give", ({ t }) => t.transfer("0x000000000000000000000000000000000000dEaD", 1n));
`);
		const server = startServer(ctx, { port: 0, script: { path: file } });
		const call = async <T = any>(path: string, body?: unknown) => {
			const res = await fetch(`http://127.0.0.1:${server.port}${path}`, {
				method: body === undefined ? "GET" : "POST",
				headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
				body: body === undefined ? undefined : JSON.stringify(body),
			});
			return { status: res.status, data: (await res.json()) as T };
		};
		try {
			expect((await call("/api/session")).data.script).toEqual({ path: "deploy/served.ts" });
			const sim = (await call("/api/plan/simulate", { from: alice, values: { sym: "SRV" } })).data;
			expect(sim.plan.sender).toBe(alice);
			expect(sim.plan.units[1].args[1]).toBe("SRV");
			expect((await call("/api/run", { planId: "stale" })).status).toBe(409);

			expect((await call("/api/run", { planId: sim.plan.id })).data.status).toBe("running");
			let run;
			const signed: string[] = [];
			for (let i = 0; i < 200; i++) {
				run = (await call("/api/run")).data;
				if (run.status !== "running") break;
				if (run.request && !signed.includes(run.request.id)) {
					signed.push(run.request.id);
					const hash = await ctx.chain.client.request({
						method: "eth_sendTransaction",
						params: [{ from: alice, to: run.request.tx.to, data: run.request.tx.data }],
					} as never);
					expect((await call("/api/run/signed", { id: run.request.id, hash })).status).toBe(200);
				}
				await Bun.sleep(20);
			}
			expect(run.status).toBe("done");
			expect(signed).toHaveLength(2);
			expect(ctx.store.get("ServedToken", 1)?.args[1]).toBe("SRV");
			// a stale reply for a request that's no longer waiting is refused
			expect((await call("/api/run/signed", { id: signed[0], hash: `0x${"00".repeat(32)}` })).status).toBe(409);
		} finally {
			await server.stop();
		}
	}, 60_000);
});

describe("server: a batched run", () => {
	test("the page sends the batch, reports its receipts, and the run records it", async () => {
		const file = join(project.dir, "deploy", "served-batch.ts");
		writeFileSync(file, `import { plan } from "quench";
export default plan()
	.deploy("t", "Token", ({ wallet }) => ["SB", "SB", 18, 5n, wallet], { as: "SBToken" })
	.call("give", ({ t }) => t.transfer("0x000000000000000000000000000000000000dEaD", 1n));
`);
		const server = startServer(ctx, { port: 0, script: { path: file } });
		const call = async <T = any>(path: string, body?: unknown) => {
			const res = await fetch(`http://127.0.0.1:${server.port}${path}`, {
				method: body === undefined ? "GET" : "POST",
				headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
				body: body === undefined ? undefined : JSON.stringify(body),
			});
			return { status: res.status, data: (await res.json()) as T };
		};
		try {
			const sim = (await call("/api/plan/simulate", { from: alice })).data;
			const started = (await call("/api/run", { planId: sim.plan.id, batch: true })).data;
			expect(started.batch.status).toBe("awaiting");
			expect(started.batch.calls).toHaveLength(2);
			const { id } = started.batch;
			const receipts = [];
			for (const c of started.batch.calls) {
				const hash = await ctx.chain.client.request({ method: "eth_sendTransaction", params: [{ from: alice, to: c.tx.to, data: c.tx.data }] } as never);
				// like a wallet sending the calls in turn: each is mined before the next is estimated
				await ctx.chain.client.waitForTransactionReceipt({ hash: hash as Hex });
				receipts.push({ transactionHash: hash, status: "0x1" });
			}
			expect((await call("/api/run/batch", { id, callsId: "wallet-1" })).data.batch.status).toBe("pending");
			expect((await call("/api/run/batch", { id, callsId: "again" })).status).toBe(409);
			const done = (await call("/api/run/batch", { id, result: { status: 200, atomic: false, receipts } })).data;
			expect(done.batch).toMatchObject({ status: "done", recorded: 2 });
			let run;
			for (let i = 0; i < 200; i++) {
				run = (await call("/api/run")).data;
				expect(run.request).toBeUndefined(); // nothing to sign one by one
				if (run.status !== "running") break;
				await Bun.sleep(20);
			}
			expect(run.status).toBe("done");
			expect(ctx.store.get("SBToken", 1)?.transactionHash).toBe(receipts[0]!.transactionHash);

			// a rejected batch fails the run; nothing is sent
			const sim2 = (await call("/api/plan/simulate", { from: alice })).data;
			expect(sim2.plan.units.map((u: { status: string }) => u.status)).toEqual(["reused", "done"]);
			writeFileSync(file, readFileSync(file, "utf8").replace("SBToken", "SBToken2"));
			const sim3 = (await call("/api/plan/simulate", { from: alice })).data;
			const b = (await call("/api/run", { planId: sim3.plan.id, batch: true })).data.batch;
			const rejected = (await call("/api/run/batch", { id: b.id, error: "rejected in the wallet" })).data;
			expect(rejected.status).toBe("failed");
			expect(rejected.plan.error.message).toBe("rejected in the wallet");
		} finally {
			await server.stop();
		}
	}, 60_000);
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
