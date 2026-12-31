import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import { createWalletClient, http } from "viem";
import { foundry } from "viem/chains";
import { createContext, startApp } from "../src/app.ts";
import { loadArtifacts } from "../src/artifacts.ts";
import { codeHash } from "../src/codehash.ts";
import { forgeBuild, loadProject } from "../src/project.ts";
import { startAnvil, tempProject } from "./helpers.ts";

// anvil's accounts are unlocked, so the node signs; no keys involved
const ALICE: Address = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";

let anvil: Awaited<ReturnType<typeof startAnvil>>;
let project: ReturnType<typeof tempProject>;
let app: Awaited<ReturnType<typeof startApp>>;
let base: string;
let token: string;

async function api<T = any>(path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; data: T }> {
	const res = await fetch(base + path, {
		method: body === undefined ? "GET" : "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	return { status: res.status, data: (await res.json()) as T };
}

async function send(tx: { to: Address | null; data: Hex; value: string | bigint }, from = ALICE) {
	const wallet = createWalletClient({ chain: foundry, transport: http(anvil.url) });
	return wallet.sendTransaction({ account: from, to: tx.to ?? undefined, data: tx.data, value: BigInt(tx.value) } as never);
}

async function deploy(input: Record<string, unknown>) {
	const prep = await api("/api/prepare", { from: ALICE, ...input });
	expect(prep.data.errors).toEqual([]);
	const hash = await send(prep.data.tx);
	const done = await api("/api/submitted", { prepareId: prep.data.prepareId, txHash: hash });
	expect(done.status).toBe(200);
	return { prep: prep.data, record: done.data.record };
}

beforeAll(async () => {
	anvil = await startAnvil();
	project = tempProject();
	app = await startApp({ cwd: project.dir, rpc: anvil.url, port: 0, quiet: true });
	base = `http://127.0.0.1:${app.server.port}`;
	token = app.server.token;
}, 60_000);

afterAll(async () => {
	await app?.server.stop();
	app?.ctx.cleanup();
	anvil?.stop();
	project?.cleanup();
});

describe("server", () => {
	test("requires the token", async () => {
		const res = await fetch(base + "/api/session");
		expect(res.status).toBe(401);
	});

	test("rejects foreign Host headers", async () => {
		const res = await fetch(base + "/api/session", { headers: { host: "evil.example:80", authorization: `Bearer ${token}` } });
		expect(res.status).toBe(403);
	});

	test("serves the UI page, styles and bundled script", async () => {
		const page = await fetch(base + "/");
		expect(page.status).toBe(200);
		expect(await page.text()).toContain('src="/main.js"');
		const css = await fetch(base + "/main.css");
		expect(css.status).toBe(200);
		const cssText = await css.text();
		expect(cssText).toContain("--primary");
		// utility classes must be generated (they were missing for global installs under ~/.bun)
		for (const cls of [".flex{", ".grid{", ".rounded-md{", ".animate-spin{"]) expect(cssText).toContain(cls);
		const js = await fetch(base + "/main.js");
		expect(js.status).toBe(200);
		expect(js.headers.get("content-type")).toContain("javascript");
		expect((await js.text()).length).toBeGreaterThan(1000);
		const icon = await fetch(base + "/icon.svg");
		expect(icon.status).toBe(200);
		expect(icon.headers.get("content-type")).toContain("image/svg+xml");
		expect((await fetch(base + "/../package.json")).status).toBe(404);
	}, 30_000);

	test("ping (the page's heartbeat)", async () => {
		const { status, data } = await api("/api/ping");
		expect(status).toBe(200);
		expect(data.ok).toBe(true);
		expect(typeof data.started).toBe("number");
		expect((await fetch(base + "/api/ping")).status).toBe(401); // no token: page shows "restarted"
	});

	test("code: EOA vs contract", async () => {
		expect((await api(`/api/code?address=${ALICE}`)).data.contract).toBe(false);
		expect((await api("/api/code?address=0x4e59b44847b379578588920cA78FbF26c0B4956C")).data.contract).toBe(true);
	});

	test("session: an --rpc pointing at anvil is detected via anvil_nodeInfo", async () => {
		const { data } = await api("/api/session");
		expect(data.chain.id).toBe(31337);
		expect(data.create2).toBe(true);
		expect(data.anvil.fork).toBeNull();
		expect(data.anvil.spawned).toBe(false);
		expect(data.anvil.accounts[0]).toBe(ALICE);
		expect(data.chain.explorer).toBeNull();
		expect(data.verifiers.sourcify).toMatch(/anvil/);
	});

	test("records on anvil go to a temp folder, not deployments/", () => {
		expect(app.ctx.store.dir.startsWith(project.dir)).toBe(false);
	});

	test("contracts: deployable, categories, ctor", async () => {
		const { data } = await api<any[]>("/api/contracts");
		const byName = Object.fromEntries(data.map((c) => [c.name, c]));
		expect(byName.A.deployable).toBe(true);
		expect(byName.IA.deployable).toBe(false);
		expect(byName.Base.deployable).toBe(false);
		expect(byName.B.category).toBe("src");
		expect(byName.B.ctor.inputs.map((i: any) => i.internalType)).toEqual([
			"contract IA",
			"uint256",
			"enum B.Kind",
			"struct B.Cfg",
			"address[2]",
		]);
	});
});

describe("deploy flow", () => {
	let aAddress: Address;

	test("deploy A via CREATE2 and record it", async () => {
		const { prep, record } = await deploy({ contract: "A" });
		expect(prep.label).toBe("A");
		expect(prep.version).toBe(1);
		expect(record.address).toBe(prep.predictedAddress);
		const file = join(app.ctx.store.dir, "A", "v1.json");
		expect(existsSync(file)).toBe(true);
		const saved = JSON.parse(readFileSync(file, "utf8"));
		expect(saved.artifact).toBe("src/Fixtures.sol:A");
		expect(saved.method).toBe("create2");
		expect(saved.abi.length).toBeGreaterThan(0);
		aAddress = record.address;
	});

	test("same version again is an error", async () => {
		const { data } = await api("/api/prepare", { from: ALICE, contract: "A", version: 1 });
		expect(data.ok).toBe(false);
		expect(data.errors[0].message).toMatch(/already deployed/);
	});

	test("next version defaults to v2", async () => {
		const { data } = await api("/api/prepare", { from: ALICE, contract: "A" });
		expect(data.ok).toBe(true);
		expect(data.version).toBe(2);
	});

	test("candidates for `contract IA` include A", async () => {
		const { data } = await api(`/api/candidates?type=${encodeURIComponent("contract IA")}`);
		expect(data.matched).toBe(true);
		expect(data.deployments.map((d: any) => d.address)).toEqual([aAddress]);
	});

	test("deploy B with structs, enums, fixed arrays, value", async () => {
		const { record } = await deploy({
			contract: "B",
			args: [
				aAddress,
				"1e18",
				"1",
				{ a: aAddress, b: "7", c: ["0x" + "11".repeat(32)] },
				[aAddress, ALICE.toLowerCase()],
			],
			value: "1 gwei",
		});
		expect(record.args[1]).toBe(String(10n ** 18n));
	});

	test("arg errors carry their path", async () => {
		const { data } = await api("/api/prepare", {
			from: ALICE,
			contract: "B",
			args: [aAddress, "1", "0", { a: aAddress, b: "-1", c: [] }, [aAddress, aAddress]],
		});
		expect(data.ok).toBe(false);
		expect(data.errors[0].path).toBe("cfg.b");
	});

	test("value on a non-payable constructor is an error", async () => {
		const { data } = await api("/api/prepare", { from: ALICE, contract: "A", value: "1" });
		expect(data.errors.some((e: any) => e.path === "value")).toBe(true);
	});

	test("constructor reverts are decoded", async () => {
		const { data } = await api("/api/prepare", { from: ALICE, contract: "Reverter", args: ["5"] });
		expect(data.ok).toBe(false);
		expect(data.errors[0].message).toMatch(/Nope\(5\)/);
	});

	test("CREATE from an EOA", async () => {
		const { prep, record } = await deploy({ contract: "Owned", method: "create" });
		expect(prep.tx.to).toBeNull();
		expect(record.method).toBe("create");
	});

	test("a version already recorded: the address it would have, and whether that's the one in use", async () => {
		const at = async (extra: object) => (await api("/api/prepare", { args: [], from: ALICE, contract: "A", label: "Taken", version: 1, ...extra })).data;
		const { record, prep } = await deploy({ contract: "A", label: "Taken" });
		const same = await at({});
		expect(same).toMatchObject({ ok: false, predictedAddress: record.address, salt: prep.salt, nextVersion: 2 });
		expect(same.tx).toBeUndefined();
		expect(same.errors).toEqual([{ path: "version", title: "Address in use", message: "Taken v1 is already deployed here." }]);
		const other = await at({ salt: `0x${"11".repeat(32)}` });
		expect(other.predictedAddress).not.toBe(record.address);
		expect(other.errors).toEqual([{ path: "version", title: "Version in use", message: `Taken v1 is already deployed, at ${record.address}.` }]);
	});

	test("custom label + versions must increase", async () => {
		await deploy({ contract: "A", label: "Other", version: 3 });
		const { data } = await api("/api/prepare", { from: ALICE, contract: "A", label: "Other", version: 2 });
		expect(data.errors[0].message).toMatch(/versions must increase/);
	});

	test("background submit: tracked as pending, then recorded by the server", async () => {
		const prep = await api("/api/prepare", { from: ALICE, contract: "A", label: "Bg" });
		const hash = await send(prep.data.tx);
		const sub = await api("/api/submitted", { prepareId: prep.data.prepareId, txHash: hash, background: true });
		expect(sub.status).toBe(200);
		expect(sub.data.pending).toMatchObject({ id: prep.data.prepareId, label: "Bg", version: 1, address: prep.data.predictedAddress, txHash: hash });
		// submitting again (e.g. a retried request) returns the same entry
		expect((await api("/api/submitted", { prepareId: prep.data.prepareId, txHash: hash, background: true })).data.pending.id).toBe(prep.data.prepareId);
		let entry: any;
		for (let i = 0; i < 50; i++) {
			entry = (await api<any[]>("/api/pending")).data.find((p) => p.id === prep.data.prepareId);
			if (entry?.status !== "pending") break;
			await Bun.sleep(100);
		}
		expect(entry.status).toBe("confirmed");
		expect(entry.record.address).toBe(prep.data.predictedAddress);
		expect((await api<any[]>("/api/deployments")).data.some((d) => d.label === "Bg")).toBe(true);
	});

	test("background submit of a wrong tx: the pending entry fails, nothing recorded", async () => {
		const prep = await api("/api/prepare", { from: ALICE, contract: "A", label: "BgFake" });
		const hash = await send({ to: ALICE, data: "0x", value: 0n });
		await api("/api/submitted", { prepareId: prep.data.prepareId, txHash: hash, background: true });
		let entry: any;
		for (let i = 0; i < 50; i++) {
			entry = (await api<any[]>("/api/pending")).data.find((p) => p.id === prep.data.prepareId);
			if (entry?.status !== "pending") break;
			await Bun.sleep(100);
		}
		expect(entry.status).toBe("failed");
		expect(entry.error).toContain("no code at");
	});

	test("submitted rejects a tx that didn't deploy the prepared contract", async () => {
		const prep = await api("/api/prepare", { from: ALICE, contract: "A", label: "Fake" });
		const hash = await send({ to: ALICE, data: "0x", value: 0n });
		const res = await api("/api/submitted", { prepareId: prep.data.prepareId, txHash: hash });
		expect(res.status).toBe(409);
		expect(existsSync(join(app.ctx.store.dir, "Fake"))).toBe(false);
	});
});

describe("codeHash", () => {
	test("ignores comments, changes with logic", async () => {
		const p = tempProject();
		try {
			const proj = await loadProject(p.dir, { quiet: true });
			const hashOf = () => {
				const a = loadArtifacts(proj).find((c) => c.name === "A")!;
				return { hash: codeHash(a.bytecode, a.deployedBytecode), raw: a.bytecode };
			};
			const h1 = hashOf();
			const file = join(p.dir, "src", "Fixtures.sol");
			const src = readFileSync(file, "utf8");
			writeFileSync(file, src.replace("contract A is IA {", "// a comment\ncontract A is IA {"));
			await forgeBuild(p.dir);
			const h2 = hashOf();
			expect(h2.raw).not.toBe(h1.raw); // metadata hash changed
			expect(h2.hash).toBe(h1.hash);
			writeFileSync(file, src.replace("return 1;", "return 2;"));
			await forgeBuild(p.dir);
			expect(hashOf().hash).not.toBe(h1.hash);
		} finally {
			p.cleanup();
		}
	}, 60_000);
});

test("createContext fails clearly outside a foundry project", async () => {
	expect(createContext({ cwd: "/", build: false })).rejects.toThrow(/no foundry.toml/);
});
