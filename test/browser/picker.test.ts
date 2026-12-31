import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import { encodeFunctionData, parseAbi } from "viem";
import { findContracts } from "../../src/artifacts.ts";
import { startSignatureApi } from "../helpers.ts";
import { Page, skipBrowser } from "./page.ts";
import { CHAIN_ID, injectWallet, read, startChain, startQuench } from "./setup.ts";

const abi = parseAbi(["function totalSupply() view returns (uint256)", "function value() view returns (uint256)", "function step() view returns (uint256)", "function note() view returns (uint256)", "function owner() view returns (address)", "function mode() view returns (uint256)"]);
const call = (functionName: "totalSupply" | "value" | "step" | "note" | "owner" | "mode") => encodeFunctionData({ abi, functionName });
const T = 60_000;

/** A contract with no upgrade code, and the next version of it. */
const NOTE = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
contract Note {
    uint256 public note;
    function initialize(uint256 n) external { require(note == 0); note = n; }
}
contract NoteV2 is Note {
    uint256 public step;
    function migrate(uint256 s) external { step = s; }
}
`;

describe.skipIf(skipBrowser)("the picker, on --anvil", () => {
	let q: Awaited<ReturnType<typeof startQuench>>;
	let page: Page;
	const rpcUrl = () => q.ctx.chain.rpcUrl;
	// a contract with records has their count after its name
	const pick = (name: string) => page.click(new RegExp(`^${name}( \\d+)?$`), { in: "aside" });
	/** Deploys what the preview shows, and returns the address it ended up at. */
	const send = async (button: RegExp, done: string) => {
		await page.click(button, { in: "Preview" });
		await page.see(done, { in: "Preview" });
		return (await page.see(/0x[0-9a-fA-F]{40}/, { in: "Preview" }))[0] as Address;
	};

	beforeAll(async () => {
		q = await startQuench({ anvil: true, sources: { "Note.sol": NOTE } });
		page = await Page.open(q.url);
	}, T);
	afterAll(async () => {
		try {
			page?.close();
		} finally {
			await q?.stop();
		}
	});

	test("a contract: the form's errors, the preview, the deploy, its record", async () => {
		await pick("Token");
		await page.see("Needs decimals_, supply, holder", { in: "Preview" });
		expect(await page.evaluate<string>(`document.querySelector("[aria-label='Docs: verification'], [aria-label='Docs: proxies and upgrades']")?.href`)).toBe("https://github.com/adraffy/quench/blob/main/README.md#behind-a-proxy");
		expect(await page.enabled("Deploy", { in: "Preview" })).toBe(false);
		await page.fill("name_", "Browser");
		await page.fill("symbol_", "BRW");
		await page.fill("decimals_", "300");
		await page.fill("supply", "1.5 ether");
		await page.fill("holder", "0x1234");
		await page.see(/decimals_: .*uint8/, { in: "Preview" });
		await page.see("holder: ", { in: "Preview" });
		await page.fill("decimals_", "18");
		await page.click("my address", { in: "Constructor" });
		const predicted = (await page.see(/Predicted address (0x[0-9a-fA-F]{40})/, { in: "Preview" }))[1];
		expect(await send(/^Deploy Token v1/, "Token v1 deployed")).toBe(predicted as Address);
		expect(await read(rpcUrl(), predicted as Address, call("totalSupply"))).toBe(15n * 10n ** 17n);

		await page.click(/^Deployments/, { in: "header" });
		await page.see(new RegExp(`Token v1 .*${predicted}.*on chain`), { in: "table" });
		await page.click("Deploy", { in: "header" });
	}, T);

	test("the form survives a reload, and the next deploy is the next version", async () => {
		await pick("Token");
		await page.reload();
		await page.see("Token", { in: "main h1" });
		expect(await page.value("name_")).toBe("Browser");
		await page.see("Token v1 deployed", { in: "Preview" });
		await page.click("Deploy another");
		await page.see("Record Token v2", { in: "Preview" });
	}, T);

	test("an external library, deployed from its slot and linked", async () => {
		await pick("Ledger");
		await page.fill("feeBps_", "250");
		await page.click(/^Deploy/, { in: "Libraries" });
		await page.see(/Links Stats/, { in: "Preview" });
		await send(/^Deploy Ledger v1/, "Ledger v1 deployed");
	}, T);

	test("an enum is picked by name", async () => {
		await pick("Registry");
		await page.fill("owner_", q.ctx.anvil!.accounts[0]!, { in: "Constructor" });
		await page.fill("root_", `0x${"00".repeat(32)}`, { in: "Constructor" });
		await page.click(/^Choose…$/, { in: "Constructor" });
		await page.click(/^Closed/, { in: "[role=listbox]" });
		const registry = await send(/^Deploy Registry v1/, "Registry v1 deployed");
		expect(await read(rpcUrl(), registry, call("mode"))).toBe(2n);
	}, T);

	test("what makes a contract nameable is listed", async () => {
		await pick("Guestbook");
		await page.see("Nameable via Ownable or IContractNamer", { in: "Preview" });
	}, T);

	test("Download: the contract's selectors, and a report of it all", async () => {
		await pick("Guestbook");
		await page.fill("owner_", q.ctx.anvil!.accounts[0]!, { in: "Constructor" });
		await page.fill("namer_", q.ctx.anvil!.accounts[0]!, { in: "Constructor" });
		await page.evaluate("void (URL.createObjectURL = (b) => { window.__saved = b.text(); return 'blob:none'; }, HTMLAnchorElement.prototype.click = function () { window.__savedAs = this.download; })");
		const download = async (item: RegExp, file: string) => {
			await page.click("Download", { in: "Preview" });
			await page.click(item);
			await page.until("the file", async () => (await page.evaluate<string>("window.__savedAs")) === file);
			await page.until("the menu to close", () => page.evaluate<boolean>("!document.querySelector('[role=menu]')"));
			return page.evaluate<string>("window.__saved");
		};
		const rows = JSON.parse(await download(/^Selectors JSON/, "Guestbook.selectors.json")) as { signature: string; hex: string }[];
		expect(rows.find((r) => r.signature === "owner()")?.hex).toBe("0x8da5cb5b");
		expect(rows.map((r) => r.signature)).not.toContain("transfer(address,uint256)");
		const text = await download(/^Report Markdown/, "Guestbook-v1.md");
		expect(text).toStartWith("# Guestbook v1\n");
		for (const part of ["**Predicted address**", "## Constructor arguments", "`0x8da5cb5b`", "| `IContractNamer` |", "## Storage"]) expect(text).toContain(part);
	}, T);

	test("a version that's taken: the address and salt as usual, and that the address is in use", async () => {
		await pick("BoxV2");
		const address = (await page.see(/Predicted address (0x[0-9a-fA-F]{40})/, { in: "Preview" }))[1];
		await send(/^Deploy BoxV2 v1/, "BoxV2 v1 deployed");
		await page.click("Deploy another");
		await page.fill("Version", "1", { in: "Record" });
		expect((await page.see(/Predicted address (0x[0-9a-fA-F]{40}).*Address in use BoxV2 v1 is already deployed here\./, { in: "Preview" }))[1]).toBe(address!);
		await page.click("Use v2", { in: "Preview" });
		await page.see("Deploy BoxV2 v2", { in: "Preview" });
	}, T);

	test("ticking the proxy box adds a section above it, and the box stays where it is", async () => {
		await pick("Token");
		await page.see("Behind an ERC-1967 proxy", { in: "Record" });
		const tops = await page.evaluate<number[]>(`(async () => {
			const box = [...document.querySelectorAll("label")].find((l) => l.innerText.startsWith("Behind an ERC-1967")).querySelector("[role=checkbox]");
			const top = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(Math.round(box.getBoundingClientRect().top)))));
			const has = () => [...document.querySelectorAll("legend")].some((l) => l.innerText.includes("Initializer"));
			box.scrollIntoView({ block: "center", behavior: "instant" });
			const before = await top();
			box.click();
			const ticked = await top();
			if (!has()) throw new Error("no Initializer section");
			box.click();
			const after = await top();
			if (has()) throw new Error("the Initializer section stayed");
			return [ticked - before, after - before];
		})()`);
		// WebKit scrolls by whole pixels
		expect(tops.every((moved) => Math.abs(moved) <= 1)).toBe(true);
	}, T);

	test("a deployment's details: its arguments by name, and the form filled with them again", async () => {
		await pick("Registry");
		await page.fill("owner_", q.ctx.anvil!.accounts[1]!, { in: "Constructor" });
		await page.click(/^Deployments/, { in: "header" });
		await page.click("Registry v1", { in: "table" });
		await page.see(/owner_ address .* mode_ uint8 Closed \(2\) .*reserved string\[\] 0 items/, { in: "[role=dialog]" });
		await page.see(/CREATE2/, { in: "[role=dialog]" });
		await page.click("Use these arguments", { in: "[role=dialog]" });
		await page.see("Registry", { in: "main h1" });
		expect(await page.value("owner_", { in: "Constructor" })).toBe(q.ctx.anvil!.accounts[0]!);
		await page.see("Record Registry v2", { in: "Preview" });
	}, T);

	test("selectors: found by hash and by name, else hashed or looked up online", async () => {
		await page.click("Selectors", { in: "header" });
		await page.fill("Search selectors", "0xa9059cbb");
		await page.see(/transfer\(address,uint256\) Token IERC20/, { in: "main" });
		await page.fill("Search selectors", "ierc20");
		await page.click("IERC20 6", { in: "main" });
		await page.see(/0x70a08231 balanceOf\(address\)/, { in: "main" });
		await page.evaluate("void (navigator.clipboard.write = async ([item]) => { window.__copied = await (await item.getType('text/plain')).text(); })");
		await page.click("Copy ABI", { in: "main" });
		const copied = await page.until("the ABI to be copied", () => page.evaluate<string>("window.__copied"));
		expect(encodeFunctionData({ abi: JSON.parse(copied), functionName: "balanceOf", args: [`0x${"11".repeat(20)}`] })).toStartWith("0x70a08231");
		await page.fill("Search selectors", "resolve(bytes name, bytes data)");
		await page.see(/resolve\(bytes,bytes\) as a function or error 0x9061b923 as an event 0x9061b923[0-9a-f]{56}/, { in: "main" });
		await page.fill("Search selectors", "IERC20");
		await page.evaluate("void (URL.createObjectURL = (b) => { window.__saved = b.text(); return 'blob:none'; }, HTMLAnchorElement.prototype.click = function () { window.__savedAs = this.download; })");
		await page.click("Export", { in: "main" });
		await page.see("The row that matches");
		await page.click(/^Markdown table/);
		expect(await page.until("the file", () => page.evaluate<string>("window.__savedAs"))).toBe("selectors.md");
		expect(await page.evaluate<string>("window.__saved")).toBe("| Interface | ERC-165 id | File |\n| --- | --- | --- |\n| `IERC20` | `0x36372b07` | src/interfaces/IERC20.sol |\n");
		const signatures = startSignatureApi();
		try {
			await page.fill("Search selectors", "0x9061b923");
			await page.see("Nothing in this build matches", { in: "main" });
			expect(signatures.requests).toHaveLength(0);
			await page.click("Search online", { in: "main" });
			await page.see(/resolve\(bytes,bytes\) A function or error, from Sourcify/, { in: "main" });
		} finally {
			signatures.stop();
		}
		await page.fill("Search selectors", "transfer(");
		await page.click("Functions 1", { in: "main" });
		await page.click("Token", { in: "main" });
		await page.see(/Write · \d+/i, { in: "[role=dialog]" });
		await page.click("Close", { in: "[role=dialog]" });
		await page.click("Deploy", { in: "header" });
	}, T);

	test("a reply that's cut off part-way is a failed request, not data", async () => {
		await pick("Treasury");
		// the page asks for the verification jobs when a deploy finishes
		await page.evaluate(`void (() => {
			const real = window.fetch;
			window.fetch = (url, init) => (String(url) === "/api/verify" ? ((window.__cut = true), Promise.resolve(new Response('[{"label":'))) : real(url, init));
			window.__restore = () => void (window.fetch = real);
		})()`);
		await send(/^Deploy Treasury v1/, "Treasury v1 deployed");
		await page.until("the page to ask", () => page.evaluate<boolean>("!!window.__cut"));
		await page.see("Treasury", { in: "main h1" });
		await page.evaluate("window.__restore()");
	}, T);

	test("UUPS: deployed in two steps, then upgraded to the next contract", async () => {
		await pick("Box");
		await page.click(/^Behind an ERC-1967 proxy/);
		await page.click("my address", { in: "Initializer" });
		await page.fill("value_", "42", { in: "Initializer" });
		await page.see("Step 1 of 2: the implementation", { in: "Preview" });
		await page.click(/^Deploy BoxImpl v1/, { in: "Preview" });
		await page.see("Step 2 of 2: the proxy", { in: "Preview" });
		const proxy = await send(/^Deploy Box v1 behind a proxy/, "Box v1 deployed");
		expect(await read(rpcUrl(), proxy, call("value"))).toBe(42n);

		await pick("BoxV2");
		await page.click(/^Behind an ERC-1967 proxy/);
		await page.see("Box v1 is a UUPS proxy already");
		await page.click(/^none/, { in: "Call on upgrade" });
		await page.click(/^migrate/, { in: "[role=listbox]" });
		await page.fill("step_", "5", { in: "Call on upgrade" });
		await page.click(/^Deploy BoxImpl v2/, { in: "Preview" });
		await page.click(/^Upgrade Box v1/, { in: "Preview" });
		await page.see("Box v1 upgraded", { in: "Preview" });
		await page.see(proxy, { in: "Preview" });
		expect(await read(rpcUrl(), proxy, call("value"))).toBe(42n);
		expect(await read(rpcUrl(), proxy, call("step"))).toBe(5n);
	}, T);

	test("ownable: a contract with no upgrade code, deployed and upgraded by the proxy's owner", async () => {
		await pick("Note");
		await page.click(/^Behind an ERC-1967 proxy/);
		await page.see("Nameable via Ownable (the proxy's owner)", { in: "Preview" });
		await page.fill("n", "7", { in: "Initializer" });
		await page.click("my address", { in: "Record" });
		await page.click(/^Deploy NoteImpl v1/, { in: "Preview" });
		await page.see("quench's OwnableProxy", { in: "Preview" });
		const proxy = await send(/^Deploy Note v1 behind a proxy/, "Note v1 deployed");
		expect(await read(rpcUrl(), proxy, call("owner"))).toBe(BigInt(q.ctx.anvil!.accounts[0]!));

		await pick("NoteV2");
		await page.click(/^Behind an ERC-1967 proxy/);
		await page.see("Note v1 is an ownable proxy already");
		await page.click(/^Deploy NoteImpl v2/, { in: "Preview" });
		// another account can't: the proxy says why, and there's nothing to press
		await page.see("Step 2 of 2", { in: "Preview" });
		await page.click(/^#0/, { in: "header" });
		await page.click(/^#1/, { in: "[role=listbox]" });
		await page.see("NotProxyOwner", { in: "Preview" });
		expect(await page.enabled(/^Upgrade/, { in: "Preview" })).toBe(false);
		await page.click(/^#1/, { in: "header" });
		// the whole menu fits: the accounts above the selected one aren't scrolled out of it
		await page.see(/^#0 .*#9/, { in: "[role=listbox]" });
		expect(await page.evaluate<boolean>(`(() => {
			const r = [...document.querySelectorAll("[role=option]")].find((o) => o.innerText.startsWith("#0")).getBoundingClientRect();
			return !!document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest("[role=option]");
		})()`)).toBe(true);
		await page.click(/^#0/, { in: "[role=listbox]" });
		await page.click(/^Upgrade Note v1/, { in: "Preview" });
		await page.see("Note v1 upgraded", { in: "Preview" });
		expect(await read(rpcUrl(), proxy, call("note"))).toBe(7n);
		expect(await read(rpcUrl(), proxy, call("step"))).toBe(0n);
		expect(q.ctx.store.latest("Note")?.proxy?.implementationVersion).toBe(2);
	}, T);

	test("CREATE3: the address before and after, and the Hexcavator links", async () => {
		const link = () => page.evaluate<string>(`document.querySelector("a[href*=hexcavator]")?.href`);
		await pick("CounterFactory");
		await page.see(/Predicted address/, { in: "Preview" });
		expect(await link()).toMatch(/#create2=0x4e59b44847b379578588920cA78FbF26c0B4956C&hash=0x[0-9a-f]{64}$/);
		await page.see(/CREATE2 .*\+900 gas/, { in: "Record" });
		await page.see(/CREATE3 .*\+41,500 gas/, { in: "Record" });
		await page.click(/^CREATE3/, { in: "Record" });
		// its salt starts with the account: until then it's the CREATE2 preview
		const predicted = (await page.see(new RegExp(`Predicted address (0x[0-9a-f]{40}).*${q.ctx.anvil!.accounts[0]}00`, "i"), { in: "Preview" }))[1];
		expect(await link()).toEndWith(`#create3=${q.ctx.anvil!.accounts[0]}`);
		expect(await send(/^Deploy CounterFactory v1/, "CounterFactory v1 deployed")).toBe(predicted as Address);
		expect(q.ctx.store.get("CounterFactory", 1)).toMatchObject({ method: "create3", address: predicted });
	}, T);

	test("import: a hardhat-deploy folder, then a contract by its address", async () => {
		const { client } = q.ctx.chain;
		const treasury = findContracts(q.ctx.contracts, "Treasury")[0]!;
		const deploy = async () => {
			const hash = (await client.request({ method: "eth_sendTransaction", params: [{ from: q.ctx.anvil!.accounts[0], data: treasury.bytecode }] } as never)) as Hex;
			return (await client.waitForTransactionReceipt({ hash })).contractAddress!;
		};
		const dir = join(q.ctx.project.root, "deployments", "local");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "Safe.json"), JSON.stringify({ address: await deploy(), abi: treasury.abi, bytecode: treasury.bytecode, deployedBytecode: treasury.deployedBytecode, args: [] }));
		writeFileSync(join(dir, "Gone.json"), JSON.stringify({ address: `0x${"12".repeat(20)}`, abi: treasury.abi }));

		await page.click(/^Deployments/, { in: "header" });
		await page.click("Import");
		await page.see("same as the build", { in: "[role=dialog]" });
		await page.see("no code at this address on Anvil", { in: "[role=dialog]" });
		await page.click(/^Import 1$/, { in: "[role=dialog]" });
		await page.gone("Import deployments on Anvil");
		await page.see(/Safe v1\s*imported/);

		await page.click("Import");
		await page.click(/deployments\/local/, { in: "[role=dialog]" });
		await page.click("A contract's address", { in: "[role=listbox]" });
		await page.fill("Address", await deploy(), { in: "[role=dialog]" });
		await page.click("Find", { in: "[role=dialog]" });
		await page.see("same as the build", { in: "[role=dialog]" });
		await page.click(/^Import 1$/, { in: "[role=dialog]" });
		await page.gone("Import deployments on Anvil");
		// Treasury may have versions from the tests above: this is the next one
		await page.see(/Treasury v\d+\s*imported/);
		await page.click("Deploy", { in: "header" });
	}, T);

	test("after a rebuild: the new functions, and the new ABI rather than the one loaded before", async () => {
		await page.evaluate("void (navigator.clipboard.write = async ([item]) => { window.__copied = await (await item.getType('text/plain')).text(); })");
		const copy = async () => {
			await page.evaluate("void (window.__copied = undefined)");
			await page.click("Copy ABI", { in: "main" });
			return page.until("the ABI to be copied", () => page.evaluate<string>("window.__copied"));
		};
		await page.click("Selectors", { in: "header" });
		await page.click(/^All/, { in: "main" });
		await page.fill("Search selectors", "IERC20");
		expect(await copy()).not.toContain("addedLater");

		const file = join(q.dir, "src/interfaces/IERC20.sol");
		writeFileSync(file, `${readFileSync(file, "utf8")}\ninterface IERC20Later is IERC20 { function addedLater() external; }\n`.replace(/interface IERC20 \{/, "interface IERC20 {\n    error addedLaterError();"));
		const { origin, hash } = new URL(q.url);
		const res = await fetch(`${origin}/api/rebuild`, { method: "POST", headers: { authorization: `Bearer ${hash.slice(3)}`, "content-type": "application/json" }, body: "{}" });
		expect(res.status).toBe(200);
		await page.fill("Search selectors", "addedLater()");
		await page.see(/function 0x[0-9a-f]{8} addedLater\(\)/, { in: "main" });
		await page.fill("Search selectors", "0x36372b07");
		expect(await copy()).toContain("addedLaterError");
	}, T);
});

describe.skipIf(skipBrowser)("the picker, with a browser wallet", () => {
	let chain: Awaited<ReturnType<typeof startChain>>;
	let q: Awaited<ReturnType<typeof startQuench>>;

	beforeAll(async () => {
		chain = await startChain();
		q = await startQuench({ rpc: chain.url });
	}, T);
	afterAll(async () => {
		await q?.stop();
		chain?.stop();
	});

	test("connect, wrong network, a refused signature, then a deploy that's recorded", async () => {
		expect(q.ctx.anvil).toBeUndefined();
		const page = await Page.open(q.url);
		await page.see("No browser wallet found");
		await injectWallet(page, chain, { chainId: 1 });
		await page.click("Treasury", { in: "aside" });
		await page.click("Connect wallet", { in: "header" });
		await page.see(new RegExp(chain.accounts[0]!.slice(0, 6), "i"), { in: "header" });
		await page.see("Your wallet is on chain 1");
		await page.click("Switch to Chain 94242");
		await page.gone("Your wallet is on chain 1");

		await page.evaluate(`window.__wallet.signs = 0`);
		await page.click(/^Deploy Treasury v1/, { in: "Preview" });
		await page.until("the wallet to be asked", () => page.evaluate<boolean>(`window.__wallet.requests.includes("eth_sendTransaction")`));
		// refusing isn't an error: the button is back
		await page.see(/Deploy Treasury v1/, { in: "Preview" });
		expect(q.ctx.store.latest("Treasury")).toBeUndefined();

		await page.evaluate(`window.__wallet.signs = Infinity`);
		await page.click(/^Deploy Treasury v1/, { in: "Preview" });
		await page.see("Treasury v1 deployed", { in: "Preview" });
		const file = join(q.dir, "deployments", String(CHAIN_ID), "Treasury", "v1.json");
		expect(existsSync(file)).toBe(true);
		expect(JSON.parse(readFileSync(file, "utf8")).deployer.toLowerCase()).toBe(chain.accounts[0]!.toLowerCase());

		// back later: the wallet reconnects by itself, without asking
		await page.reload();
		await injectWallet(page, chain, { connected: true });
		await page.see(new RegExp(chain.accounts[0]!.slice(0, 6), "i"), { in: "header" });
		expect(await page.evaluate<boolean>(`window.__wallet.requests.includes("eth_requestAccounts")`)).toBe(false);
		page.close();
	}, T);
});
