// EIP-6963 wallet discovery + a thin EIP-1193 wrapper. No wallet library.

import type { Address, Hex } from "viem";
import { getAddress, numberToHex } from "viem";
import { useSyncExternalStore } from "react";
import { storage as store } from "./lib/storage.ts";

export type Provider = {
	request(args: { method: string; params?: unknown }): Promise<any>;
	on?(event: string, fn: (...a: any[]) => void): void;
	removeListener?(event: string, fn: (...a: any[]) => void): void;
};

export type WalletInfo = { uuid: string; name: string; icon: string; rdns: string };
export type WalletEntry = {
	info: WalletInfo;
	provider: Provider;
	/** quench's built-in anvil wallet: pick among anvil's unlocked accounts. */
	dev?: { accounts: Address[]; select(a: Address): void };
};

type State = {
	wallets: WalletEntry[];
	current?: WalletEntry;
	account?: Address;
	chainId?: number;
	/** Account has code (smart account; EIP-7702 delegations excluded). */
	smartAccount?: boolean;
};

export const wallet: State = { wallets: [] };
const listeners = new Set<() => void>();
export const onWallet = (fn: () => void) => {
	listeners.add(fn);
	return () => void listeners.delete(fn);
};
let snapshot: State = { ...wallet };
const emit = () => {
	snapshot = { ...wallet, wallets: [...wallet.wallets] };
	listeners.forEach((fn) => fn());
};

/** React hook: the current wallet state, re-rendering on changes. */
export function useWallet(): State {
	return useSyncExternalStore(onWallet, () => snapshot);
}

let checkCode: ((a: Address) => Promise<boolean>) | undefined;
/** Hook to look up whether an account is a contract (via the server's RPC). */
export function setCodeCheck(fn: (a: Address) => Promise<boolean>) {
	checkCode = fn;
}

export function discover({ reconnect = true } = {}) {
	window.addEventListener("eip6963:announceProvider", ((e: CustomEvent<WalletEntry>) => {
		const entry = e.detail;
		if (!entry?.info?.uuid || wallet.wallets.some((w) => w.info.uuid === entry.info.uuid)) return;
		wallet.wallets.push(entry);
		emit();
		// reconnect silently to the last wallet used
		if (reconnect && !wallet.current && store.get<string>("wallet") === entry.info.rdns) void connect(entry, { silent: true });
	}) as EventListener);
	window.dispatchEvent(new Event("eip6963:requestProvider"));
	// legacy injected provider, if nothing announces itself
	setTimeout(() => {
		const eth = (window as unknown as { ethereum?: Provider }).ethereum;
		if (!wallet.wallets.length && eth) {
			wallet.wallets.push({ info: { uuid: "injected", name: "Browser wallet", icon: "", rdns: "injected" }, provider: eth });
			emit();
		}
	}, 300);
}

const onAccounts = (accounts: string[]) => void setAccount(accounts[0]);
const onChain = (id: string) => {
	wallet.chainId = Number(id);
	emit();
};

async function setAccount(a: string | undefined) {
	wallet.account = a ? getAddress(a) : undefined;
	wallet.smartAccount = undefined;
	emit();
	if (wallet.account && checkCode) {
		const acct = wallet.account;
		const isContract = await checkCode(acct).catch(() => undefined);
		if (wallet.account === acct) {
			wallet.smartAccount = isContract;
			emit();
		}
	}
}

export async function connect(entry: WalletEntry, { silent = false } = {}) {
	const p = entry.provider;
	const accounts: string[] = await p.request({ method: silent ? "eth_accounts" : "eth_requestAccounts" });
	if (!accounts.length) return;
	disconnect({ forget: false });
	wallet.current = entry;
	p.on?.("accountsChanged", onAccounts);
	p.on?.("chainChanged", onChain);
	wallet.chainId = Number(await p.request({ method: "eth_chainId" }));
	if (!entry.dev) store.set("wallet", entry.info.rdns);
	await setAccount(accounts[0]);
}

/** quench's built-in wallet for its anvil: signs with anvil's unlocked accounts via the server. */
export function addDevWallet(accounts: Address[], call: (method: string, params: unknown) => Promise<unknown>) {
	let selected = accounts[0];
	const listeners = new Map<string, Set<(...a: any[]) => void>>();
	// EIP-5792, without atomicity: the calls are sent one after another
	const batches = new Map<string, { hashes: Hex[]; failed: boolean }>();
	const provider: Provider = {
		async request({ method, params }) {
			if (method === "eth_accounts" || method === "eth_requestAccounts") return selected ? [selected] : [];
			if (method === "wallet_switchEthereumChain") return null;
			if (method === "wallet_getCapabilities") {
				const chainId = (await call("eth_chainId", [])) as string;
				return { [chainId]: { atomic: { status: "unsupported" } } };
			}
			if (method === "wallet_sendCalls") {
				const req = (params as [{ from?: Address; calls: { to: Address; data: Hex; value?: Hex }[] }])[0];
				const batch = { hashes: [] as Hex[], failed: false };
				for (const c of req.calls) {
					try {
						const hash = (await call("eth_sendTransaction", [{ from: req.from ?? selected, to: c.to, data: c.data, value: c.value }])) as Hex;
						batch.hashes.push(hash);
						// mined before the next call's gas is estimated (it may depend on this one)
						for (let i = 0; i < 600 && !(await call("eth_getTransactionReceipt", [hash])); i++) await new Promise((r) => setTimeout(r, 100));
					} catch (err) {
						if (!batch.hashes.length) throw err; // nothing sent: like a rejected request
						batch.failed = true;
						break;
					}
				}
				// not crypto.randomUUID: it's missing outside a secure context (plain http on a LAN address)
				const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
				batches.set(id, batch);
				return { id };
			}
			if (method === "wallet_getCallsStatus") {
				const batch = batches.get((params as [string])[0]);
				if (!batch) throw Object.assign(new Error("unknown batch"), { code: 5730 });
				const receipts = (await Promise.all(batch.hashes.map((h) => call("eth_getTransactionReceipt", [h])))) as ({ transactionHash: Hex; status: string } | null)[];
				if (receipts.some((r) => !r)) return { version: "2.0.0", status: 100, atomic: false };
				const failed = batch.failed || receipts.some((r) => r!.status !== "0x1");
				return { version: "2.0.0", status: failed ? 600 : 200, atomic: false, receipts: receipts.map((r) => ({ transactionHash: r!.transactionHash, status: r!.status })) };
			}
			return call(method, params ?? []);
		},
		on: (ev, fn) => void (listeners.get(ev) ?? listeners.set(ev, new Set()).get(ev)!).add(fn),
		removeListener: (ev, fn) => void listeners.get(ev)?.delete(fn),
	};
	const entry: WalletEntry = {
		info: { uuid: "quench-anvil", name: "Anvil test account", icon: "", rdns: "quench.anvil" },
		provider,
		dev: {
			accounts,
			select(a) {
				selected = a;
				listeners.get("accountsChanged")?.forEach((fn) => fn([a]));
			},
		},
	};
	wallet.wallets.unshift(entry);
	emit();
	return connect(entry, { silent: true });
}

export function disconnect({ forget = true } = {}) {
	const p = wallet.current?.provider;
	p?.removeListener?.("accountsChanged", onAccounts);
	p?.removeListener?.("chainChanged", onChain);
	wallet.current = undefined;
	wallet.account = undefined;
	wallet.chainId = undefined;
	if (forget) store.set("wallet", null);
	emit();
}

export async function switchChain(chain: { id: number; name: string; nativeCurrency: unknown; publicRpc: string | null; explorer: string | null }) {
	const p = wallet.current?.provider;
	if (!p) return;
	const chainId = numberToHex(chain.id);
	try {
		await p.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
	} catch (err) {
		if ((err as { code?: number }).code !== 4902 || !chain.publicRpc) throw err;
		await p.request({
			method: "wallet_addEthereumChain",
			params: [{
				chainId,
				chainName: chain.name,
				nativeCurrency: chain.nativeCurrency,
				rpcUrls: [chain.publicRpc],
				// wallets refuse the whole chain over an http explorer (your own, say)
				blockExplorerUrls: chain.explorer?.startsWith("https:") ? [chain.explorer] : undefined,
			}],
		});
	}
	wallet.chainId = Number(await p.request({ method: "eth_chainId" }));
	emit();
}

export async function sendTransaction(tx: { to: Address | null; data: Hex; value: bigint; gas?: bigint }): Promise<Hex> {
	const p = wallet.current?.provider;
	if (!p || !wallet.account) throw new Error("no wallet connected");
	const params: Record<string, string> = { from: wallet.account, data: tx.data };
	if (tx.to) params.to = tx.to;
	if (tx.value) params.value = numberToHex(tx.value);
	if (tx.gas) params.gas = numberToHex(tx.gas);
	return p.request({ method: "eth_sendTransaction", params: [params] });
}

// EIP-5792: several calls in one wallet request

/** `atomic`: the calls went out as one transaction (one receipt for all of them). */
export type CallsResult = { status: number; atomic?: boolean; receipts: { transactionHash?: Hex; status?: string }[] };

/** Whether the wallet takes wallet_sendCalls on this chain (atomically or not). */
/**
 * Whether the wallet takes wallet_sendCalls (EIP-5792) on this chain, and if so whether it sends a
 * batch as one transaction (atomic: an EIP-7702 or smart account). A wallet that doesn't say is
 * taken to be atomic, since that's the case with a gas limit to respect.
 */
export async function batchSupport(chainId: number): Promise<{ atomic: boolean } | null> {
	const p = wallet.current?.provider;
	if (!p || !wallet.account) return null;
	try {
		const caps = (await p.request({ method: "wallet_getCapabilities", params: [wallet.account, [numberToHex(chainId)]] })) as Record<string, unknown> | null;
		if (!caps || typeof caps !== "object") return null;
		const chain = (caps[numberToHex(chainId)] ?? caps[String(chainId)] ?? {}) as { atomic?: { status?: string }; atomicBatch?: { supported?: boolean } };
		const atomic = chain.atomic?.status ? chain.atomic.status !== "unsupported" : chain.atomicBatch ? chain.atomicBatch.supported !== false : true;
		return { atomic };
	} catch {
		return null;
	}
}

/** Send calls as one request; resolves with the wallet's id for them. */
export async function sendCalls(chainId: number, calls: { to: Address; data: Hex; value: string }[]): Promise<string> {
	const p = wallet.current?.provider;
	if (!p || !wallet.account) throw new Error("no wallet connected");
	const base = {
		from: wallet.account,
		chainId: numberToHex(chainId),
		calls: calls.map((c) => ({ to: c.to, data: c.data, value: numberToHex(BigInt(c.value)) })),
	};
	let res: unknown;
	try {
		res = await p.request({ method: "wallet_sendCalls", params: [{ version: "2.0.0", atomicRequired: false, ...base }] });
	} catch (err) {
		// wallets on the first draft of EIP-5792 only know version "1.0"
		if (isUserRejection(err) || !/version/i.test((err as Error)?.message ?? "")) throw err;
		res = await p.request({ method: "wallet_sendCalls", params: [{ version: "1.0", ...base }] });
	}
	const id = typeof res === "string" ? res : (res as { id?: string })?.id;
	if (!id) throw new Error("the wallet didn't return an id for the batch");
	return id;
}

/** The batch's status, or undefined while it's pending. Handles v2 (numeric) and v1 ("CONFIRMED") replies. */
export async function callsStatus(id: string): Promise<CallsResult | undefined> {
	const p = wallet.current?.provider;
	if (!p) throw new Error("no wallet connected");
	const r = (await p.request({ method: "wallet_getCallsStatus", params: [id] })) as { status?: number | string; atomic?: boolean; receipts?: CallsResult["receipts"] };
	const status = r.status === "CONFIRMED" ? 200 : r.status === "PENDING" ? 100 : Number(r.status);
	if (!status || status < 200) return undefined;
	return { status, atomic: r.atomic, receipts: r.receipts ?? [] };
}

export function isUserRejection(err: unknown) {
	const e = err as { code?: number; message?: string };
	return e?.code === 4001 || /user (rejected|denied)/i.test(e?.message ?? "");
}
