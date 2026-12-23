// Importing deployments quench didn't make: hardhat-deploy's and rocketh's files, forge's broadcast
// files (from a real `forge script`), and contracts by their address.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import { encodeAbiParameters, encodeDeployData, encodeFunctionData, getAddress, HttpRequestError } from "viem";
import type { AppContext } from "../src/app.ts";
import { createContext } from "../src/app.ts";
import type { Contract } from "../src/artifacts.ts";
import { findContracts } from "../src/artifacts.ts";
import { checkRecords } from "../src/check.ts";
import type { Found } from "../src/import.ts";
import { examine, findAt, findSources, importAll, readSource, sourceIn } from "../src/import.ts";
import { planVersions } from "../src/importplan.ts";
import { linkContract } from "../src/link.ts";
import { patient, rpcError } from "../src/patience.ts";
import { bundledProxy, proxyArgs } from "../src/proxy.ts";
import { simulate } from "../src/script/engine.ts";
import { startServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { cannotVerify } from "../src/verify.ts";
import { EXAMPLE, startAnvil, tempProject } from "./helpers.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const ROOT = `0x${"ab".repeat(32)}` as Hex;

describe("planVersions", () => {
	const at = (label: string, block?: number) => ({ label, block, txIndex: 0 });
	test("a new label starts at v1; one label's deployments are numbered oldest first", () => {
		expect(planVersions([at("A", 9), at("B", 5), at("A", 3)], [])).toEqual([{ version: 2 }, { version: 1 }, { version: 1 }]);
	});
	test("a label with records goes on from its latest, unless this is older", () => {
		const records = [{ label: "A", version: 2, block: 10, txIndex: 0 }];
		expect(planVersions([at("A", 11)], records)).toEqual([{ version: 3 }]);
		expect(planVersions([at("A", 9)], records)).toEqual([{ blocked: "A v2 is recorded and this was deployed before it: import it under another label" }]);
		expect(planVersions([at("A")], records)).toEqual([{ blocked: "A v2 is recorded and it isn't known which was deployed first: import it under another label" }]);
	});
});

describe("patient", () => {
	const limited = () => new HttpRequestError({ url: "http://rpc", status: 429, body: {} });
	test("asks again after a refusal, and gives up with a reason", async () => {
		let asked = 0;
		const ask = patient([5, 5, 5]);
		expect(await ask(async () => (++asked < 3 ? Promise.reject(limited()) : "answer"))).toBe("answer");
		expect(asked).toBe(3);
		const slow = patient([50]);
		const answer = slow(async () => (slow.waiting() || asked++ > 3 ? "answer" : Promise.reject(limited())));
		await Bun.sleep(5);
		expect(slow.waiting()).toBe(true);
		expect([await answer, slow.waiting()]).toEqual(["answer", false]);
		const err = await ask(() => Promise.reject(limited())).catch((e) => e);
		expect(rpcError(err)).toContain("too many requests");
	});
	test("anything else fails at once", async () => {
		let asked = 0;
		const err = await patient([5])(() => (asked++, Promise.reject(new HttpRequestError({ url: "http://rpc", status: 500, body: {} })))).catch((e) => e);
		expect([asked, rpcError(err)]).toEqual([1, "the RPC answered HTTP 500"]);
	});
});

describe("on a chain", () => {
	let anvil: Awaited<ReturnType<typeof startAnvil>>;
	let project: ReturnType<typeof tempProject>;
	let ctx: AppContext;
	let from: Address;
	const contract = (name: string) => findContracts(ctx.contracts, name)[0]!;

	/** Deploy without quench. */
	async function deploy(c: Contract, args: unknown[] = []) {
		const data = encodeDeployData({ abi: c.abi, bytecode: c.bytecode, args } as never);
		const hash = (await ctx.chain.client.request({ method: "eth_sendTransaction", params: [{ from, data }] } as never)) as Hex;
		const receipt = await ctx.chain.client.waitForTransactionReceipt({ hash });
		return { c, args, hash, receipt, address: getAddress(receipt.contractAddress!) };
	}
	type Deployed = Awaited<ReturnType<typeof deploy>>;

	/** hardhat-deploy's file for it. */
	const hardhat = (d: Deployed) => ({
		address: d.address,
		abi: d.c.abi,
		transactionHash: d.hash,
		receipt: { blockNumber: Number(d.receipt.blockNumber), transactionIndex: d.receipt.transactionIndex },
		args: d.args,
		numDeployments: 3,
		metadata: d.c.rawMetadata,
		bytecode: d.c.bytecode,
		deployedBytecode: d.c.deployedBytecode,
	});
	const folder = (name: string, files: Record<string, unknown>) => {
		const dir = join(project.dir, "deployments", name);
		mkdirSync(dir, { recursive: true });
		for (const [f, j] of Object.entries(files)) writeFileSync(join(dir, f), typeof j === "string" ? j : JSON.stringify(j));
		return `deployments/${name}`;
	};
	const look = async (path: string) => examine(ctx, readSource(sourceIn(project.dir, path), ctx.contracts));

	beforeAll(async () => {
		anvil = await startAnvil();
		project = tempProject(EXAMPLE);
		ctx = await createContext({ cwd: project.dir, rpc: anvil.url, quiet: true });
		from = getAddress(ctx.anvil!.accounts[0]!);
	}, 90_000);
	beforeEach(() => {
		for (const d of ["deployments", "broadcast"]) rmSync(join(project.dir, d), { recursive: true, force: true });
		// records in the project's deployments/31337, as on a real chain
		ctx.store = new Store(project.dir, 31337);
	});
	afterAll(() => {
		ctx?.cleanup();
		anvil?.stop();
		project?.cleanup();
	});

	test("a hardhat-deploy folder: records with the chain's receipts and the arguments that were sent", async () => {
		const registry = await deploy(contract("Registry"), [from, ROOT, 1, ["a", "bc"]]);
		const treasury = await deploy(contract("Treasury"));
		// a file whose arguments aren't the ones sent: the transaction wins
		const wrong = { ...hardhat(registry), args: [from, ROOT, "0", []] };
		const path = folder("local", { ".chainId": "31337", "Registry.json": wrong, "Vaulted.json": hardhat(treasury), "Notes.json": { hello: 1 }, "Gone.json": { ...hardhat(treasury), address: `0x${"12".repeat(20)}` }, "Other.json": { ...hardhat(treasury), address: registry.address } });
		expect(findSources(project.dir).map(({ dir: _, ...s }) => s)).toEqual([{ kind: "hardhat-deploy", path, chainId: 31337, files: 5 }]);

		const found = await look(path);
		expect(found.map((f) => [f.label, f.code, f.build, f.blocked])).toEqual([
			["Gone", "missing", "same", "no code at this address on Anvil"],
			["Other", "different", "same", "other code is at this address than the file has"],
			["Registry", "ok", "same", undefined],
			["Vaulted", "ok", "same", undefined],
		]);
		const steps: string[] = [];
		const results = await importAll(ctx, found.filter((f) => !f.blocked), (p) => steps.push(`${p.done}/${p.total}`));
		expect(steps).toEqual(["0/2", "1/2", "2/2"]);
		expect(results.map((r) => r.error)).toEqual([undefined, undefined]);
		const r = ctx.store.get("Registry", 1)!;
		expect(r).toMatchObject({ address: registry.address, artifact: "src/Registry.sol:Registry", args: [from, ROOT, 1, ["a", "bc"]], method: "create", transactionHash: registry.hash, deployer: from, block: Number(registry.receipt.blockNumber), imported: { from: "hardhat-deploy", file: `${path}/Registry.json` } });
		expect(r.receipt?.gasUsed).toBe(registry.receipt.gasUsed.toString());
		expect(ctx.store.get("Vaulted", 1)!.artifact).toBe("src/Treasury.sol:Treasury");
		// the rest of quench treats them like its own
		expect((await checkRecords(ctx.chain.client, ctx.store.all(), ctx.contracts)).map((c) => [c.code, c.build])).toEqual([["ok", "same"], ["ok", "same"]]);
		expect(cannotVerify(r, ctx.contracts)).toBeUndefined();
		// again: they're recorded
		expect((await look(path)).filter((f) => f.recorded).map((f) => f.blocked)).toEqual(["recorded as Registry v1", "recorded as Registry v1", "recorded as Vaulted v1"]);
	});

	test("a plan reuses an imported contract with the same code and arguments", async () => {
		const registry = await deploy(contract("Registry"), [from, ROOT, 0, []]);
		await importAll(ctx, await look(folder("local", { ".chainId": "31337", "Registry.json": hardhat(registry) })));
		const file = join(project.dir, "deploy", "reuse.ts");
		const plan = (mode: number) => writeFileSync(file, `import { plan } from "quench";\nexport default plan().deploy("registry", "Registry", ["${from}", "${ROOT}", ${mode}, []], { version: 1 });\n`);
		plan(0);
		const same = await simulate(ctx, file, { from });
		expect(same.units[0]).toMatchObject({ status: "reused", address: registry.address });
		plan(1);
		expect((await simulate(ctx, file, { from })).error?.message).toContain("args[2] mode_  Open → Allowlist");
	}, 30_000);

	test("rocketh's files: encoded arguments, hex blocks, and a proxy in three files", async () => {
		const impl = await deploy(contract("Box"));
		const init = encodeFunctionData({ abi: impl.c.abi, functionName: "initialize", args: [from, 5n] } as never);
		const proxy = await deploy(bundledProxy(), proxyArgs({ kind: "erc1967", implementation: impl.address }, init));
		const rocketh = (d: Deployed, abi = d.c.abi) => ({
			address: d.address.toLowerCase(),
			abi,
			contractName: d.c.name,
			sourceName: d.c.path,
			metadata: d.c.rawMetadata.replace(d.c.path, `project/${d.c.path}`),
			bytecode: d.c.bytecode,
			deployedBytecode: d.c.deployedBytecode,
			argsData: encodeAbiParameters(d.c.ctor?.inputs ?? [], d.args),
			transaction: { hash: d.hash },
			receipt: { blockNumber: `0x${d.receipt.blockNumber.toString(16)}`, transactionIndex: "0x0" },
		});
		const path = folder("live", { ".chain": { chainId: "31337", genesisHash: ROOT }, ".migrations.json": {}, "Box_Implementation.json": rocketh(impl), "Box_Proxy.json": rocketh(proxy), "Box.json": rocketh(proxy, impl.c.abi) });
		const found = await look(path);
		expect(found.map((f) => [f.label, f.artifact, f.implementation])).toEqual([["Box", proxy.c.fqn, impl.address], ["Box_Implementation", "src/Box.sol:Box", undefined]]);
		expect((await importAll(ctx, found)).map((r) => r.error)).toEqual([undefined, undefined]);
		const r = ctx.store.get("Box", 1)!;
		expect(r.proxy).toMatchObject({ kind: "erc1967", implementation: impl.address, implementationLabel: "Box_Implementation", implementationVersion: 1 });
		expect(r.abi).toEqual(impl.c.abi);
		expect(r.args).toEqual([impl.address, init]);
	});

	test("a file with only an address and an ABI: the build has the code, and the chain the transaction", async () => {
		const treasury = await deploy(contract("Treasury"));
		const path = folder("old", { "Treasury.json": { address: treasury.address, abi: treasury.c.abi } });
		const [f] = await look(path);
		expect(f).toMatchObject({ code: "ok", build: "same", artifact: "src/Treasury.sol:Treasury" });
		await importAll(ctx, [f!]);
		expect(ctx.store.get("Treasury", 1)).toMatchObject({ transactionHash: treasury.hash, args: [], method: "create" });
	});

	test("a file that names a transaction the chain doesn't have: the real one is found in its block", async () => {
		const treasury = await deploy(contract("Treasury"));
		await importAll(ctx, await look(folder("local", { ".chainId": "31337", "Treasury.json": { ...hardhat(treasury), transactionHash: ROOT } })));
		expect(ctx.store.get("Treasury", 1)).toMatchObject({ transactionHash: treasury.hash, method: "create" });
	});

	test("code this build doesn't have: recorded from its file, split from its arguments by the metadata, and not verifiable here", async () => {
		const registry = await deploy(contract("Registry"), [from, ROOT, 1, ["x"]]);
		const path = folder("old", { "Registry.json": { address: registry.address, abi: registry.c.abi } });
		const all = ctx.contracts;
		ctx.contracts = all.filter((c) => c.name !== "Registry");
		try {
			const [f] = await look(path);
			expect(f).toMatchObject({ code: "unknown", build: "gone", artifact: "Registry" });
			expect(f!.blocked).toBeUndefined();
			await importAll(ctx, [f!]);
			const r = ctx.store.get("Registry", 1)!;
			expect(r.args).toEqual([from, ROOT, 1, ["x"]]);
			expect(r.bytecode).toBe(registry.c.bytecode);
			expect(cannotVerify(r, ctx.contracts)).toBe("Registry v1 was imported, and this build doesn't have its code, so there's no source here to verify it with");
		} finally {
			ctx.contracts = all;
		}
	});

	test("an older deployment doesn't become the latest version of a label", async () => {
		const first = await deploy(contract("Treasury"));
		const second = await deploy(contract("Treasury"));
		await importAll(ctx, await look(folder("new", { ".chainId": "31337", "Treasury.json": hardhat(second) })));
		const found = await look(folder("archive", { ".chainId": "31337", "Treasury.json": hardhat(first) }));
		expect((await importAll(ctx, found))[0]!.error).toContain("Treasury v1 is recorded and this was deployed before it");
		const [renamed] = await importAll(ctx, found.map((f) => ({ ...f, label: "OldTreasury" })));
		expect(renamed!.record?.version).toBe(1);
	});

	test("by address: the contract, its arguments and its transaction", async () => {
		const registry = await deploy(contract("Registry"), [from, ROOT, 1, []]);
		const [f] = await findAt(ctx, registry.address.toLowerCase());
		expect(f).toMatchObject({ label: "Registry", code: "ok", build: "same", kind: "address" });
		expect(f!.blocked).toBeUndefined();
		await importAll(ctx, [f!]);
		expect(ctx.store.get("Registry", 1)).toMatchObject({ args: [from, ROOT, 1, []], transactionHash: registry.hash, imported: { from: "address" } });
		expect(findAt(ctx, from)).rejects.toThrow("no code at");
		// a transaction that deployed something else
		const other = await deploy(contract("Treasury"));
		const again = await deploy(contract("Treasury"));
		const [wrong] = await findAt(ctx, other.address, again.hash);
		expect((await importAll(ctx, [wrong!]))[0]!.error).toContain("didn't deploy");
	});

	test("by address, for a label that has a record: the next version, or refused when it's older", async () => {
		const first = await deploy(contract("Treasury"));
		const second = await deploy(contract("Treasury"));
		const third = await deploy(contract("Treasury"));
		await importAll(ctx, await findAt(ctx, second.address));
		const [newer] = await findAt(ctx, third.address);
		expect(newer!.block).toBe(Number(third.receipt.blockNumber));
		expect((await importAll(ctx, [newer!]))[0]!.record?.version).toBe(2);
		expect((await importAll(ctx, await findAt(ctx, first.address)))[0]!.error).toContain("was deployed before it");
	});

	test("by address: a proxy comes with its implementation, and code nobody knows is refused", async () => {
		const impl = await deploy(contract("Box"));
		const proxy = await deploy(bundledProxy("ownable"), proxyArgs({ kind: "ownable", implementation: impl.address, owner: from }, "0x"));
		// Box can upgrade itself, so it's treated as UUPS whichever proxy it's behind
		const found = await findAt(ctx, proxy.address);
		expect(found.map((f) => [f.label, f.address, f.implementation, f.blocked])).toEqual([["BoxImpl", impl.address, undefined, undefined], ["Box", proxy.address, impl.address, undefined]]);
		await importAll(ctx, found);
		expect(ctx.store.get("Box", 1)!.proxy).toMatchObject({ implementationLabel: "BoxImpl", implementation: impl.address });
		const odd = { ...contract("Treasury"), abi: [], bytecode: "0x6001600c60003960016000f300" as Hex };
		const [unknown] = await findAt(ctx, (await deploy(odd)).address);
		expect(unknown!.blocked).toBe("this build has no contract with its code");
	});

	test("a linked library's address is read from the code", async () => {
		const stats = await deploy(contract("Stats"));
		const ledger = await deploy(linkContract(contract("Ledger"), { "src/libraries/Stats.sol:Stats": stats.address }), [250n]);
		const [f] = await findAt(ctx, ledger.address);
		expect(f!.libraries).toEqual({ "src/libraries/Stats.sol:Stats": stats.address });
		await importAll(ctx, [f!]);
		expect((await checkRecords(ctx.chain.client, ctx.store.all(), ctx.contracts)).map((c) => [c.code, c.build])).toEqual([["ok", "same"]]);
	});

	test("forge's broadcast files, and other code than the build's is refused", async () => {
		const script = join(project.dir, "script");
		mkdirSync(script, { recursive: true });
		writeFileSync(join(script, "Two.s.sol"), `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import {Registry} from "../src/Registry.sol";
import {Treasury} from "../src/Treasury.sol";
interface Vm { function startBroadcast() external; }
contract Two {
	function run() external {
		Vm(address(uint160(uint256(keccak256("hevm cheat code"))))).startBroadcast();
		new Registry(msg.sender, bytes32(uint256(7)), Registry.Mode(1), new string[](0));
		new Treasury{salt: bytes32(uint256(1))}();
	}
}
`);
		const p = Bun.spawnSync(["forge", "script", "script/Two.s.sol:Two", "--rpc-url", anvil.url, "--broadcast", "--unlocked", "--sender", from], { cwd: project.dir, stdout: "pipe", stderr: "pipe" });
		expect(p.stderr.toString() + (p.exitCode ? p.stdout.toString() : "")).not.toContain("Error");
		const path = "broadcast/Two.s.sol/31337";
		expect(findSources(project.dir).map((s) => [s.path, s.kind, s.chainId])).toEqual([[path, "forge", 31337]]);
		const found = await look(path);
		expect(found.map((f) => [f.label, f.build, f.blocked])).toEqual([["Registry", "same", undefined], ["Treasury", "same", undefined]]);
		await importAll(ctx, found);
		expect(ctx.store.get("Registry", 1)).toMatchObject({ args: [from, `0x${"7".padStart(64, "0")}`, 1, []], method: "create", imported: { from: "forge" } });
		expect(ctx.store.get("Treasury", 1)).toMatchObject({ method: "create2", salt: `0x${"1".padStart(64, "0")}` });

		const source = sourceIn(project.dir, path);
		const [f] = readSource(source, ctx.contracts.filter((c) => c.name !== "Registry")) as Found[];
		expect(f).toMatchObject({ label: "Registry", problem: expect.stringContaining("this build has no such code") });
	}, 60_000);

	test("the CLI: lists, looks, imports", async () => {
		const treasury = await deploy(contract("Treasury"));
		const path = folder("local", { ".chainId": "31337", "Treasury.json": hardhat(treasury), "Gone.json": { ...hardhat(treasury), address: `0x${"12".repeat(20)}` } });
		const run = async (...args: string[]) => {
			const p = Bun.spawn(["bun", CLI, "import", ...args, "--root", project.dir, "--no-build"], { stdout: "pipe", stderr: "pipe", env: { ...process.env, NO_COLOR: "1" } });
			const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
			return { out: Bun.stripANSI(out + err), code };
		};
		expect((await run()).out).toContain(`${path}  hardhat-deploy`);
		const dry = await run(path, "--rpc", anvil.url, "--dry");
		expect(dry.out).toMatch(/\+ Treasury +0x\w+ +v1 · same code as the build/);
		expect(dry.out).toMatch(/! Gone +0x\w+ +no code at this address/);
		expect(new Store(project.dir, 31337).all()).toEqual([]);
		const real = await run(path, "--rpc", anvil.url);
		expect(real).toMatchObject({ code: 0, out: expect.stringContaining("1 imported into") });
		expect(JSON.parse(readFileSync(join(project.dir, "deployments/31337/Treasury/v1.json"), "utf8")).address).toBe(treasury.address);
		const other = await deploy(contract("Treasury"));
		expect((await run(other.address, "--rpc", anvil.url, "--as", "Vaulted")).out).toMatch(/✓ Vaulted +0x\w+ +v1/);
		expect(await run("deployments", "--rpc", anvil.url)).toMatchObject({ code: 1, out: expect.stringContaining("name one of its folders: local") });
		expect(await run(path, "--as", "X")).toMatchObject({ code: 1, out: expect.stringContaining("--tx and --as go with an address") });
	}, 60_000);

	test("the server: folders for this chain, what's in one, and importing the chosen rows", async () => {
		const treasury = await deploy(contract("Treasury"));
		const path = folder("local", { ".chainId": "31337", "Treasury.json": hardhat(treasury) });
		folder("elsewhere", { ".chainId": "5", "Treasury.json": hardhat(treasury) });
		const server = startServer(ctx, { port: 0 });
		const call = async (p: string, body?: unknown) => {
			const r = await fetch(`http://127.0.0.1:${server.port}${p}`, { headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" }, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) });
			return { status: r.status, body: (await r.json()) as any };
		};
		try {
			expect((await call("/api/import")).body).toEqual([{ kind: "hardhat-deploy", path, chainId: 31337, files: 1 }]);
			expect((await call("/api/import/find", { folder: "deployments/elsewhere" })).body.error).toContain("is for chain 5");
			const { body } = await call("/api/import/find", { folder: path });
			expect(body).toMatchObject([{ label: "Treasury", code: "ok", build: "same" }]);
			expect((await call("/api/import/progress")).body).toEqual({ done: 1, total: 1, waiting: false });
			expect((await call("/api/import", { rows: [{ id: "nope", label: "X" }] })).status).toBe(404);
			expect((await call("/api/import", { rows: [{ id: body[0].id, label: "../up" }] })).body[0].error).toContain("invalid label");
			const done = await call("/api/import", { rows: [{ id: body[0].id, label: "Safe" }] });
			expect(done.body).toMatchObject([{ record: { label: "Safe", version: 1, imported: { from: "hardhat-deploy" } } }]);
		} finally {
			await server.stop();
		}
	});

	test("the server: Choose… asks for a folder, one at a time, until the page goes away", async () => {
		// a page on this machine, whatever the tests run on
		const env = { DISPLAY: process.env.DISPLAY, SSH_CONNECTION: process.env.SSH_CONNECTION, SSH_CLIENT: process.env.SSH_CLIENT, SSH_TTY: process.env.SSH_TTY };
		for (const k of Object.keys(env)) delete process.env[k];
		process.env.DISPLAY = ":0";
		let answer: string | null = join(project.dir, "deployments");
		let wait = false;
		const closed = Promise.withResolvers<void>();
		const server = startServer(ctx, {
			port: 0,
			chooseFolder: async (from, signal) => {
				expect(from).toBe(ctx.project.root);
				if (wait) await new Promise<void>((done) => signal!.addEventListener("abort", () => (closed.resolve(), done())));
				return answer;
			},
		});
		const post = (path: string, signal?: AbortSignal) => fetch(`http://127.0.0.1:${server.port}${path}`, { method: "POST", body: "{}", signal, headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" } });
		try {
			folder("local", { ".chainId": "31337" });
			expect(await (await post("/api/import/choose")).json()).toEqual({ folder: "deployments" });
			answer = null;
			expect(await (await post("/api/import/choose")).json()).toEqual({ folder: null });
			wait = true;
			const page = new AbortController();
			const first = post("/api/import/choose", page.signal).catch(() => "gone");
			await Bun.sleep(50);
			expect((await post("/api/import/choose")).status).toBe(409);
			page.abort();
			expect(await first).toBe("gone");
			await closed.promise;
			process.env.SSH_CONNECTION = "1.2.3.4 5 6.7.8.9 22";
			expect((await post("/api/import/choose")).status).toBe(403);
		} finally {
			for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
			await server.stop();
		}
	});
});
