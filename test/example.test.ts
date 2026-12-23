// The example project behind `bun run try` builds and deploys end to end.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import { encodeFunctionData } from "viem";
import { startApp } from "../src/app.ts";
import "./helpers.ts"; // isolates the global config dir

const EXAMPLE = join(import.meta.dir, "example");

let app: Awaited<ReturnType<typeof startApp>>;
let from: Address;

async function api<T = any>(path: string, body?: unknown): Promise<{ status: number; data: T }> {
	const res = await fetch(`http://127.0.0.1:${app.server.port}${path}`, {
		method: body === undefined ? "GET" : "POST",
		headers: { authorization: `Bearer ${app.server.token}`, "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	return { status: res.status, data: (await res.json()) as T };
}

async function deploy(contract: string, args: unknown[], value?: string, label?: string) {
	const prep = await api("/api/prepare", { contract, args, value, label, from });
	expect(prep.data.errors).toEqual([]);
	const sent = await api<{ result: Hex }>("/api/dev/rpc", {
		method: "eth_sendTransaction",
		params: [{ from, to: prep.data.tx.to, data: prep.data.tx.data, value: `0x${BigInt(prep.data.tx.value).toString(16)}` }],
	});
	const done = await api("/api/submitted", { prepareId: prep.data.prepareId, txHash: sent.data.result });
	expect(done.status).toBe(200);
	return done.data.record as { address: Address; label: string; version: number };
}

beforeAll(async () => {
	app = await startApp({ cwd: EXAMPLE, anvil: true, port: 0, quiet: true });
	from = app.ctx.anvil!.accounts[0]!;
}, 60_000);

afterAll(async () => {
	await app?.server.stop();
	app?.ctx.cleanup();
});

test("every example contract is deployable", async () => {
	const { data } = await api<{ id: string; name: string; deployable: boolean; category: string }[]>("/api/contracts");
	const deployable = data.filter((c) => c.deployable).map((c) => c.id).sort();
	expect(deployable).toEqual([
		"src/Box.sol:Box",
		"src/Box.sol:BoxV2",
		"src/Counter.sol:Counter",
		"src/Counter.sol:CounterFactory",
		"src/Guestbook.sol:Guestbook",
		"src/Ledger.sol:Ledger",
		"src/Registry.sol:Registry",
		"src/Splitter.sol:Splitter",
		"src/Token.sol:Token",
		"src/Treasury.sol:Treasury",
		"src/Vault.sol:Vault",
		"src/legacy/Counter.sol:Counter",
		// Percent, a library of internal functions only, is copied into Ledger: nothing to deploy
		"src/libraries/Stats.sol:Stats",
		// a test helper, so the example has a second top folder
		"test/mocks/Rejector.sol:Rejector",
	]);
	expect(data.find((c) => c.name === "Rejector")?.category).toBe("test");
});

test("Treasury: owner = msg.sender is flagged with CREATE2, not with CREATE", async () => {
	const create2 = await api("/api/prepare", { contract: "Treasury", args: [], from });
	expect(create2.data.warnings.join()).toContain("owner() would be the CREATE2 factory");
	const create = await api("/api/prepare", { contract: "Treasury", args: [], from, method: "create" });
	expect(create.data.warnings.join()).not.toContain("CREATE2 factory");
});

test("Counter: two contracts in one file, and the same name in another folder", async () => {
	const ambiguous = await api("/api/prepare", { contract: "Counter", args: ["1"], from });
	expect(ambiguous.data.errors[0].message).toBe('"Counter" is ambiguous: src/Counter.sol:Counter, src/legacy/Counter.sol:Counter');
	const counter = await deploy("src/Counter.sol:Counter", ["5"]);
	const legacy = await deploy("src/legacy/Counter.sol:Counter", [], undefined, "LegacyCounter");
	const factory = await deploy("CounterFactory", []);
	expect([counter.label, legacy.label, factory.label]).toEqual(["Counter", "LegacyCounter", "CounterFactory"]);
});

test("Token → Vault: the IERC20 param suggests the token; an EOA asset reverts with a decoded error", async () => {
	const token = await deploy("Token", ["Example", "EX", "18", "1000000 ether", from]);
	const { data: c } = await api(`/api/candidates?type=${encodeURIComponent("contract IERC20")}`);
	expect(c.matched).toBe(true);
	expect(c.deployments.map((d: { address: Address }) => d.address)).toEqual([token.address]);

	const bad = await api("/api/prepare", { contract: "Vault", args: [from, from, "1000 ether"], from });
	expect(bad.data.errors[0].message).toMatch(/NotAContract/);

	const vault = await deploy("Vault", [token.address, from, "1000 ether"]);
	expect(vault.label).toBe("Vault");
});

test("Registry's storage layout: owner and mode packed into slot 0", async () => {
	const { status, data } = await api("/api/storage?contract=src/Registry.sol:Registry");
	expect(status).toBe(200);
	expect(data.variables.map((v: { name: string; slot: string; offset: number }) => `${v.name}@${v.slot}+${v.offset}`)).toEqual(["owner@0+0", "mode@0+20", "records@1+0"]);
	expect((await api("/api/storage?contract=nope")).status).toBe(404);
});

test("Registry: bytes32, enum and string[]", async () => {
	const root = "0x" + "00".repeat(32);
	const r = await deploy("Registry", [from, root, "Allowlist", ["admin", "root"]]);
	expect(r.version).toBe(1);
	expect(app.ctx.store.get("Registry", 1)).toMatchObject({ enums: { "Registry.Mode": ["Open", "Allowlist", "Closed"] } });
	expect(String(app.ctx.store.get("Registry", 1)!.args[2])).toBe("1");
});

test("Splitter: payable with an array of structs", async () => {
	const s = await deploy("Splitter", [[{ account: from, shares: "1" }, { account: app.ctx.anvil!.accounts[1], shares: "3" }]], "1 ether");
	const balance = await app.ctx.chain.client.getBalance({ address: s.address });
	expect(balance).toBe(10n ** 18n);
});

test("a contract's sources, NatSpec and ABI", async () => {
	const id = app.ctx.contracts.find((c) => c.name === "Vault")!.id;
	const { data } = await api(`/api/contract?contract=${encodeURIComponent(id)}`);
	expect(data.sources.map((s: { path: string; main: boolean; readable: boolean; changed: boolean }) => [s.path, s.main, s.readable, s.changed])).toEqual([
		["src/Vault.sol", true, true, false],
		["src/interfaces/IERC20.sol", false, true, false],
	]);
	expect(data.sources[0].license).toBe("MIT");
	expect(data.docs.notice).toContain("Holds deposits of one token");
	expect(data.abi.some((x: { name?: string }) => x.name === "deposit")).toBe(true);

	const raw = (path: string) =>
		fetch(`http://127.0.0.1:${app.server.port}${path}`, { headers: { authorization: `Bearer ${app.server.token}` } });
	const src = await raw(`/api/source?contract=${encodeURIComponent(id)}&path=src/interfaces/IERC20.sol`);
	expect(src.status).toBe(200);
	expect(await src.text()).toContain("interface IERC20");
	// only files compiled for the contract, inside the project
	for (const path of ["foundry.toml", "src/Token.sol", "../package.json", "/etc/hosts"]) {
		expect((await raw(`/api/source?contract=${encodeURIComponent(id)}&path=${encodeURIComponent(path)}`)).status).toBe(404);
	}
	const abi = await raw(`/api/abi?contract=${encodeURIComponent(id)}`);
	expect(abi.headers.get("content-disposition")).toContain("Vault.abi.json");
	expect(JSON.parse(await abi.text())).toEqual(data.abi);
});

test("Ledger links the Stats library: deployed first (salt 0, like forge script), then linked by default", async () => {
	const STATS = "src/libraries/Stats.sol:Stats";
	const { data: contracts } = await api("/api/contracts");
	const info = (id: string) => contracts.find((c: { id: string }) => c.id === id);
	expect(info(STATS)).toMatchObject({ library: true, deployable: true });
	expect(info("src/Ledger.sol:Ledger")).toMatchObject({ links: [STATS] });

	// nothing to link to yet
	const before = await api("/api/libraries?contract=src/Ledger.sol:Ledger");
	expect(before.data).toMatchObject([{ fqn: STATS, name: "Stats", contract: STATS, choices: [{ deterministic: true, onChain: false, records: [] }] }]);
	expect(before.data[0].default).toBeUndefined();
	const blocked = await api("/api/prepare", { contract: "Ledger", args: ["250"], from });
	expect(blocked.data.errors).toEqual([{ path: `libraries.${STATS}`, message: "Stats isn't deployed on Anvil: deploy it first, or give the address of one" }]);

	const stats = await deploy("Stats", []);
	expect(stats.address).toBe(before.data[0].choices[0].address);
	const after = await api("/api/libraries?contract=src/Ledger.sol:Ledger");
	expect(after.data[0]).toMatchObject({ default: stats.address, choices: [{ address: stats.address, onChain: true, records: [{ label: "Stats", version: 1, sameCode: true }] }] });

	const ledger = (await deploy("Ledger", ["250"])) as { address: Address; libraries?: Record<string, Address> };
	expect(ledger.libraries).toEqual({ [STATS]: stats.address });
	const { client } = app.ctx.chain;
	const abi = [
		{ type: "function", name: "add", inputs: [{ name: "amount", type: "uint256" }], outputs: [], stateMutability: "nonpayable" },
		{ type: "function", name: "average", inputs: [], outputs: [{ name: "", type: "uint256" }], stateMutability: "view" },
	] as const;
	for (const amount of [1000n, 3000n]) {
		const hash = await client.request({ method: "eth_sendTransaction", params: [{ from, to: ledger.address, data: encodeFunctionData({ abi, functionName: "add", args: [amount] }) }] } as never);
		await client.waitForTransactionReceipt({ hash: hash as Hex });
	}
	// less the 2.5% fee (Percent, inlined), averaged by Stats (linked)
	expect(await client.readContract({ address: ledger.address, abi, functionName: "average" })).toBe(1950n);

	const { data: checks } = await api("/api/check");
	for (const label of ["Stats", "Ledger"]) expect(checks.find((c: { label: string }) => c.label === label)).toMatchObject({ code: "ok", build: "same" });

	// another address: it must have code, and other code than the build's library is flagged
	const none = await api("/api/prepare", { contract: "Ledger", args: ["250"], from, libraries: { [STATS]: from } });
	expect(none.data.errors).toEqual([{ path: `libraries.${STATS}`, message: `no code at ${from}` }]);
	const other = await api("/api/prepare", { contract: "Ledger", args: ["250"], from, libraries: { [STATS]: ledger.address } });
	expect(other.data.warnings).toContain(`the Stats at ${ledger.address} isn't the Stats in this build`);
	expect(other.data.libraries).toEqual({ [STATS]: ledger.address });
}, 60_000);

test("what makes a contract nameable in ENS", async () => {
	const { data } = await api("/api/contracts");
	const nameable = (id: string) => data.find((c: { id: string }) => c.id === id).nameable;
	expect(nameable("src/Vault.sol:Vault")).toEqual(["Ownable"]);
	expect(nameable("src/Guestbook.sol:Guestbook")).toEqual(["Ownable", "IContractNamer"]);
	expect(nameable("src/Token.sol:Token")).toEqual([]);
	expect(nameable("src/libraries/Stats.sol:Stats")).toBeUndefined();
});

test("NatSpec: the contract's @title/@notice/@dev and its constructor's @param", async () => {
	const { data } = await api("/api/contracts");
	const byId = (id: string) => data.find((c: { id: string }) => c.id === id);
	const token = byId("src/Token.sol:Token");
	expect(token.natspec.notice).toStartWith("Minimal ERC-20.");
	expect(token.natspec.details).toBe("No mint or burn: the whole supply exists from the start.");
	expect(token.natspec.ctor.params.holder).toBe("Who gets the supply.");
	expect(byId("src/Vault.sol:Vault").natspec.title).toBe("Token vault");
	// a constructor without NatSpec: no ctor (and never Object's own "constructor")
	expect(byId("src/Treasury.sol:Treasury").natspec.ctor).toBeUndefined();
	expect(byId("src/Counter.sol:CounterFactory").natspec).toBeUndefined();
});
