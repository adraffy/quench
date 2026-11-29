// The example project behind `bun run try` builds and deploys end to end.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import type { Address, Hex } from "viem";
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
	const { data } = await api<{ id: string; name: string; deployable: boolean }[]>("/api/contracts");
	const deployable = data.filter((c) => c.deployable).map((c) => c.id).sort();
	expect(deployable).toEqual([
		"src/Counter.sol:Counter",
		"src/Counter.sol:CounterFactory",
		"src/Registry.sol:Registry",
		"src/Splitter.sol:Splitter",
		"src/Token.sol:Token",
		"src/Treasury.sol:Treasury",
		"src/Vault.sol:Vault",
		"src/legacy/Counter.sol:Counter",
	]);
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

test("Registry: bytes32, enum and string[]", async () => {
	const root = "0x" + "00".repeat(32);
	const r = await deploy("Registry", [from, root, "1", ["admin", "root"]]);
	expect(r.version).toBe(1);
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
