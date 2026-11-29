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
	const provider: Provider = {
		async request({ method, params }) {
			if (method === "eth_accounts" || method === "eth_requestAccounts") return selected ? [selected] : [];
			if (method === "wallet_switchEthereumChain") return null;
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
				blockExplorerUrls: chain.explorer ? [chain.explorer] : undefined,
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

export function isUserRejection(err: unknown) {
	const e = err as { code?: number; message?: string };
	return e?.code === 4001 || /user (rejected|denied)/i.test(e?.message ?? "");
}
