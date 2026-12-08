"use client";

import {
  BNB,
  createClient,
  buildClaimRefundCall,
  erc8183Addresses,
  hireErc8183Agent,
  signerFromPasskey,
  type Client,
  type Session,
  type Signer,
} from "@altananetwork/sdk";
import { createPublicClient, encodeFunctionData, erc20Abi, http } from "viem";
import { useQuery as useTanstackQuery, useQueryClient } from "@tanstack/react-query";
import { useAction, useMutation, useQuery as useConvexQuery } from "convex/react";
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type PropsWithChildren,
} from "react";
import type { Address, Hex } from "viem";

import {
  agentPaymentsApi,
  walletActionsApi,
  agentSessionsApi,
  type AgentQuote,
  type AgentSessionRow,
} from "@/convex/api";
import { useNow } from "@/hooks/use-now";
import { convexClient } from "@/providers/convex-provider";
import type { AgentCategory } from "@/types/agent";
import {
  ALTANA_CHAIN_ID,
  ALTANA_WALLET_LABEL,
  KEYSTORE_GET_KEYS_ABI,
  KEYSTORE_REGISTRATION_FEE_ABI,
  assertIntentAffordable,
  buildSessionPermissions,
  expiryFromNow,
  ESCROW_PAYMENT_GAS,
  RELAYED_INTENT_GAS_ALLOWANCE,
  readFirstActionSurcharge,
  sessionPolicyFor,
  type RecoverabilityState,
} from "./altana-policy";
import {
  ERC8183_CHAIN_ID,
  JOB_DEADLINE_SECONDS,
  formatTokenAmount,
  buildJobDescription,
} from "./erc8183-policy";
import {
  forgetLocalWallet,
  getAltanaServerSnapshot,
  getAltanaSnapshot,
  saveWallet,
  subscribeToAltanaStorage,
} from "./altana-storage";
import {
  buildBnbConversionCall,
  preflightBnbConversion,
  quoteBnbForExactTokenOutput,
  type BnbConversionQuote,
} from "./pancakeswap-bnb-swap";
import {
  assertTradeCallsAllowed,
  buildTradeCalls,
  quoteTrade,
  type TradeRoute,
  type TradeSide,
} from "./pancakeswap-trade";
import { toUserMessage } from "./wallet-errors";
import {
  buildWithdrawCall,
  withdrawRefusal,
  type WithdrawAsset,
} from "./withdraw-policy";
import { requireSessionToken, useWalletSession } from "./wallet-session";
import { reportToConsole } from "@/lib/console-report";

/** The routers a trade key may be given an allowance to, and the swap calls it may make (convex/lib/tradeKeyPolicy.ts). */
const PANCAKE_V2 = "0x10ed43c718714eb63d5aa57b78b54704e256024e";
const PANCAKE_V3 = "0x1b81d678ffb9c0263b24a97847620c99d213eb14";
const TRADE_KEY_ROUTERS = new Set([PANCAKE_V2, PANCAKE_V3]);
const TRADE_KEY_CALLS = new Set([
  `${PANCAKE_V2} swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256,uint256,address[],address,uint256)`,
  `${PANCAKE_V2} swapExactETHForTokensSupportingFeeOnTransferTokens(uint256,address[],address,uint256)`,
  `${PANCAKE_V2} swapExactTokensForETHSupportingFeeOnTransferTokens(uint256,uint256,address[],address,uint256)`,
  `${PANCAKE_V3} exactInputSingle((address,address,uint24,address,uint256,uint256,uint256,uint160))`,
]);

/**
 * Dolphin's Altana wallet - a passkey-backed smart account, separate from the
 * wagmi/injected wallet in wallet-provider.tsx. See altana-policy.ts for why it
 * is a second wallet rather than an upgrade of the user's existing one.
 *
 * Mirrors convex-provider.tsx's "degrade, don't crash" pattern: a module-level
 * client created lazily, and a real "this browser cannot do it" state rather
 * than a throw, so a page that merely renders this provider never breaks.
 *
 * SSR: Next prerenders every page under app/, so nothing here may touch a
 * browser-only API during the server pass. The stored credential arrives
 * through useSyncExternalStore (see altana-storage.ts) and the balance through
 * TanStack Query - deliberately no useState+useEffect pair, which is the exact
 * shape that threw React error #418 on this site once already.
 */

/**
 * The SDK's own BNB config, resolved HERE rather than in altana-policy.ts.
 * The policy module stays free of SDK imports so the native Expo bundle never
 * has to carry the SDK (measured - see the note beside ALTANA_CHAIN_ID). This
 * assertion is what stops the two from silently disagreeing about which chain
 * a wallet is on.
 */
const ALTANA_NETWORK = BNB;

if (ALTANA_NETWORK.chainId !== ALTANA_CHAIN_ID) {
  throw new Error(
    `Altana network mismatch: policy says chain ${ALTANA_CHAIN_ID}, SDK config is ` +
      `chain ${ALTANA_NETWORK.chainId}. Reconcile altana-policy.ts with the SDK before shipping.`,
  );
}

if (ERC8183_CHAIN_ID !== ALTANA_NETWORK.chainId) {
  throw new Error(
    `ERC-8183 policy says chain ${ERC8183_CHAIN_ID}, but the wallet is on ` +
      `chain ${ALTANA_NETWORK.chainId}. A paid hire must settle on the chain the wallet holds funds on.`,
  );
}

/**
 * The ERC-8183 deployment for this chain, resolved from the SDK rather than
 * written down here - same rule as ALTANA_NETWORK above and the same reason:
 * an address a human typed is an address a human can mistype, and this one
 * decides where a user's money goes.
 */
const ERC8183 = erc8183Addresses(ALTANA_NETWORK.chainId);

/**
 * A plain read client for the two KeyStore calls recoverability needs.
 *
 * Separate from the SDK's own client because the SDK does not expose its
 * `readActiveKeys` / `readRegistrationFee` helpers (they live in `internal/`).
 * Both the RPC URL and the contract addresses come from the SDK's NetworkConfig,
 * so nothing here is a hand-typed address.
 */
const keystoreReader = createPublicClient({
  chain: ALTANA_NETWORK.chain,
  transport: http(ALTANA_NETWORK.publicRpcUrl),
});

/*
 * A single PancakeSwap trade through the relay. Billed at 652,854 gas when
 * measured on 2026-10-01; 900,000 keeps a margin without demanding the 1.5M
 * ceiling, which turned away trades a wallet could afford.
 */
const SINGLE_SWAP_GAS = BigInt(900_000);

let cachedClient: Client | null = null;

function altanaClient(): Client {
  cachedClient ??= createClient({
    chains: [ALTANA_NETWORK],
    defaultChainId: ALTANA_NETWORK.chainId,
    // SDK 1.2.0 registers every new wallet as an ERC-8004 agent after its first
    // action, in a transaction of its own paid from the wallet, and does it by
    // default. A Dolphin Wallet is a person's wallet, not an agent: that would be
    // an unasked-for charge, and it would list empty "agents" in the very registry
    // Dolphin's catalog reads. Off, so the upgrade from 0.8.0 changes nothing.
    agentIdentity: false,
    // ERC-8021 attribution: every execute() carries "altana,dolphin", so Altana can count
    // what comes from Dolphin. A tag on our own transactions, no extra one (Gabby, 8 Dec).
    appCode: "dolphin",
  });
  return cachedClient;
}

/**
 * WebAuthn is the only signer this SDK version offers a person, so a runtime
 * without navigator.credentials genuinely cannot hold a Dolphin wallet.
 * Verified this session: React Native's global navigator is
 * `{product: 'ReactNative'}`, and Node's has no credentials either.
 */
function passkeysAvailable(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof navigator !== "undefined" &&
    Boolean(navigator.credentials) &&
    typeof navigator.credentials.create === "function"
  );
}

const UNSUPPORTED_REASON =
  "This browser has no WebAuthn support, so it cannot hold a Dolphin Wallet. " +
  "Altana's SDK offers no other signer a person can safely use - see altana-policy.ts.";

/* ------------------------------------------------------------------------- */

/** U (United Stables) on BNB Chain - the same address as convex/lib/x402.ts U_TOKEN. */
const U_TOKEN_ADDRESS = "0xcE24439F2D9C6a2289F741120FE202248B666666" as Address;

export type AltanaWalletStatus =
  | "unsupported"
  | "loading"
  | "no-wallet"
  | "connected";

export type GrantSessionInput = {
  agentKey: string;
  agentName: string;
  category: AgentCategory;
  spendCapWei: bigint;
  durationDays: number;
  /** The wagmi address on the matching agentHires row, when connected. */
  hirerWalletAddress: string | null;
};

export type PayForAgentInput = {
  agentKey: string;
  category: AgentCategory;
  /** The already-negotiated quote. Never re-derived on the client. */
  quote: AgentQuote;
  /** The wagmi address on the matching agentHires row, when connected. */
  hirerWalletAddress: string | null;
};

export type QuoteBnbPaymentInput = PayForAgentInput & {
  slippageBps?: number;
};

export type PayForAgentWithBnbInput = QuoteBnbPaymentInput & {
  /** Optional final guard from the UI's last displayed quote. */
  maxBnbInWei?: string;
};

/** One call in an agent-built batch, validated server-side. */
export type AgentCall = Readonly<{ to: string; data: string; value: string; label: string | null }>;

/** A transaction an agent BUILT and the user signs. See convex/lib/agentTransaction.ts. */
export type AgentTransactionPlan = Readonly<{
  chainId: number;
  calls: readonly AgentCall[];
  atomicRequired: boolean;
  payer: string | null;
  summary: Readonly<Record<string, string>>;
  raw: string;
}>;

export type PaidJob = {
  jobId: string;
  transactionHash: string | null;
  jobStatus: string;
  budgetRaw: string;
  /** What the seller said when told its escrow was funded. */
  sellerAccepted: boolean;
  sellerReply: string;
};

/** One ERC-20 balance, read on-chain. Decimals and symbol come from the token. */
export type TokenHolding = {
  address: string;
  raw: bigint;
  decimals: number;
  symbol: string;
};

export type AltanaWalletValue = Readonly<{
  status: AltanaWalletStatus;
  /** Why a wallet cannot exist here. Null unless status is "unsupported". */
  unsupportedReason: string | null;
  address: Address | null;
  chainId: number;
  networkLabel: string;

  /**
   * Whether THIS wallet's admin key is in Altana's on-chain KeyStore, which is
   * exactly whether a passkey could rebuild it on another device. Read live -
   * "unknown" while unread or on error, and never defaulted either way.
   */
  recoverability: RecoverabilityState;
  recoverabilityError: string | null;
  isCheckingRecoverability: boolean;
  refreshRecoverability: () => void;

  /**
   * Live KeyStore registration fee in wei. Oracle-priced and observed to move
   * between reads, so it is never cached to a constant. Null while unread.
   */
  registrationFeeWei: bigint | null;

  /**
   * Registers this wallet's admin key on-chain so it becomes recoverable,
   * without doing anything else. Costs the fee above plus relay gas, both paid
   * by the wallet - so the caller must have shown the price and got consent.
   */
  registerWallet: () => Promise<void>;
  /** Reclaim a funded escrow whose deadline passed without delivery. */
  claimEscrowRefund: (jobId: string) => Promise<void>;
  /** Sign a batch an agent built. Returns the tx hash or relay calls id. */
  /** `builtBy` names the agent in Agent activity; the recorded movements come from the chain. */
  executeAgentPlan: (plan: AgentTransactionPlan, builtBy?: { agentKey: string; agentName: string }) => Promise<string>;

  /** Native balance in wei. Null while unread - never shown as zero. */
  balanceWei: bigint | null;
  balanceError: string | null;
  isReadingBalance: boolean;
  refreshBalance: () => void;

  /**
   * Sessions as Convex holds them - the single source of truth, so this list
   * and any hire record cannot disagree. `undefined` while loading, and while
   * Convex is unconfigured (in which case grants are refused rather than
   * recorded nowhere).
   */
  sessions: AgentSessionRow[] | undefined;
  /** Sessions whose signing key is held in THIS tab. A reload empties it. */
  liveSessionKeys: readonly string[];
  /** True when session state cannot be recorded, so grants are refused. */
  sessionsUnavailable: boolean;

  isBusy: boolean;
  error: string | null;

  createWallet: () => Promise<void>;
  recoverWallet: () => Promise<void>;
  forgetWallet: () => void;

  grantSession: (input: GrantSessionInput) => Promise<void>;
  revokeSession: (publicKey: string) => Promise<void>;

  /**
   * NO-TAP TRADING (convex/autotrade.ts). Grants an agent's trade key - whose
   * private half the backend holds, sealed - with this wallet's passkey. Only
   * the public key is handled here. Returns the grant's transaction hash.
   */
  grantAgentTradeKey: (input: {
    sessionPublicKey: string;
    sessionAddress: string;
    permissionsJson: string;
    expiry: number;
    /** Capped allowances to the V2 router, set by the passkey - the key itself cannot approve. */
    approvals: { token: string; spender: string; amount: string }[];
  }) => Promise<string | null>;
  /** Revokes an agent's trade key on-chain and zeroes the allowances its grant set, with the passkey. */
  revokeAgentTradeKey: (sessionPublicKey: string, approvalTokens?: readonly string[]) => Promise<void>;

  /**
   * Reads one ERC-20 balance from this wallet. Takes the token address rather
   * than consulting a list, because the only token that matters is the one the
   * agent being hired actually quoted - there is deliberately no hardcoded
   * token list anywhere in this flow.
   */
  readTokenBalance: (token: string) => Promise<TokenHolding>;

  /**
   * Quotes the BNB needed to acquire any missing payment token through
   * PancakeSwap before the ERC-8183 escrow payment. Null means this wallet
   * already has enough of the seller's quoted token.
   */
  quoteBnbPayment: (input: QuoteBnbPaymentInput) => Promise<BnbConversionQuote | null>;

  /**
   * Pays an agent's published price by funding an ERC-8183 escrow job, then
   * has Dolphin verify that job on-chain and tell the seller to start work.
   * Signed here, in the browser, by the passkey - never on a server.
   */
  payForAgent: (input: PayForAgentInput) => Promise<PaidJob>;

  /**
   * Converts BNB held by the Dolphin Wallet into the quoted token through
   * PancakeSwap, then runs the normal ERC-8183 escrow payment.
   */
  payForAgentWithBnb: (input: PayForAgentWithBnbInput) => Promise<PaidJob>;

  /**
   * How much BNB must stay behind for a withdrawal's own gas, plus the
   * one-time KeyStore charge on a wallet's first action. Read live.
   */
  readWithdrawReserveWei: () => Promise<bigint>;

  /**
   * Sends BNB or a token from the Dolphin Wallet to the person's own
   * connected wallet (see withdraw-policy.ts for the one-destination rule).
   * Signed here by the passkey. Returns the transaction hash when the relay
   * reports one.
   */
  withdraw: (input: {
    asset: WithdrawAsset;
    amountRaw: bigint;
    to: Address;
  }) => Promise<{ transactionHash: string | null }>;

  /**
   * Pays a trader's builder in U, once, for running their strategy (convex/traderSales.ts). The
   * recipient and exact amount come from the backend's reservation, never from typing; the backend
   * then reads the receipt itself before anything unlocks. Recorded in Agent activity like any action.
   */
  payTraderBuilder: (input: { to: Address; amountRaw: bigint; agentKey: string; agentName: string }) => Promise<{ transactionHash: string }>;

  /**
   * A chat trade ticket, signed (see pancakeswap-trade.ts). Re-quotes at
   * signing time and refuses if the fresh quote would pay less than the
   * `minimumOutRaw` the ticket showed. Returns the route that was signed.
   */
  trade: (input: {
    tokenIn: TradeSide;
    tokenOut: TradeSide;
    amountInRaw: bigint;
    minimumOutRaw: bigint;
  }) => Promise<{ transactionHash: string | null; route: TradeRoute }>;
}>;

const AltanaContext = createContext<AltanaWalletValue | null>(null);

function subscribeNoop() {
  return () => {};
}

export function AltanaWalletProvider({ children }: PropsWithChildren) {
  // Server render and first client render both see false, so the markup
  // agrees; the real value lands on the post-hydration pass.
  const isClient = useSyncExternalStore(
    subscribeNoop,
    () => true,
    () => false,
  );

  const stored = useSyncExternalStore(
    subscribeToAltanaStorage,
    getAltanaSnapshot,
    getAltanaServerSnapshot,
  );

  const now = useNow();
  const queryClient = useQueryClient();

  // The admin signer, rebuilt from the stored credential on demand. A ref, not
  // state: it is a cache, never something a render should depend on.
  const signerRef = useRef<Signer | null>(null);
  // Session signers, keyed by public key. Memory-only and deliberately never
  // persisted - see altana-storage.ts.
  const [liveSessions, setLiveSessions] = useState<Record<string, Session>>({});
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const supported = isClient && passkeysAvailable();
  const address = stored?.address ?? null;

  // Convex is the source of truth for grants. When it is unconfigured these
  // hooks are skipped and grantSession refuses outright, rather than handing
  // out authority nothing would have a record of.
  const sessionsUnavailable = convexClient === null;
  const sessions = useConvexQuery(
    agentSessionsApi.agentSessions.getSessionsForAltanaWallet,
    address && !sessionsUnavailable ? { altanaWalletAddress: address } : "skip",
  );
  const recordGrant = useMutation(agentSessionsApi.agentSessions.recordSessionGrant);
  const markRevoked = useMutation(agentSessionsApi.agentSessions.markSessionRevoked);
  /**
   * Both of those writes are authenticated (2026-09-06) and neither was passing
   * a token, so both would have failed the same way hiring did. The identity
   * wallet's session is what proves the caller - NOT the Altana wallet, which
   * is a passkey account the backend has no signature from.
   */
  const identitySession = useWalletSession();
  // Actions, not mutations: both reach outside Convex - one to read the escrow
  // kernel on BSC, one to POST to the seller's endpoint past the CORS wall a
  // browser cannot get through.
  const recordPayment = useAction(agentPaymentsApi.agentPayments.recordJobPayment);
  const notifyFunded = useAction(agentPaymentsApi.agentPayments.notifyJobFunded);
  const recordRefund = useAction(agentPaymentsApi.agentPayments.recordJobRefund);
  /*
   * EVERY ACTION IS RECORDED (owner's rule, 2026-09-26). Each trade and
   * withdrawal is written to Agent activity once the relay confirms it. The
   * backend reads the receipt itself, so what is recorded is what the chain
   * says moved. A failure to RECORD is logged, never shown as a failed trade:
   * the money already moved.
   */
  const recordActionRemote = useAction(walletActionsApi.walletActions.record);
  const recordAction = useCallback(
    (input: {
      wallet: string;
      transactionHash: string | null | undefined;
      kind: "trade" | "withdraw" | "agent";
      purpose: "chat" | "hire" | "withdraw" | "agent";
      to?: string;
      agentKey?: string;
      agentName?: string;
    }) => {
      if (!input.transactionHash) {
        console.warn(`[wallet] ${input.kind} confirmed without a transaction hash, so it could not be recorded.`);
        return;
      }
      void recordActionRemote({
        altanaWalletAddress: input.wallet,
        transactionHash: input.transactionHash,
        kind: input.kind,
        purpose: input.purpose,
        ...(input.to ? { to: input.to } : {}),
        ...(input.agentKey ? { agentKey: input.agentKey } : {}),
        ...(input.agentName ? { agentName: input.agentName } : {}),
      }).catch((cause: unknown) => {
        reportToConsole(`wallet: ${input.kind} not recorded`, cause, "warn");
      });
    },
    [recordActionRemote],
  );

  const balanceQuery = useTanstackQuery({
    queryKey: ["altana-balance", ALTANA_NETWORK.chainId, address],
    enabled: Boolean(address),
    // A balance is a live on-chain fact, not cacheable identity data. Same
    // reasoning as the 30-60s refetch project-scope.md §5 sets for live stats.
    staleTime: 30_000,
    refetchInterval: 60_000,
    queryFn: async () => {
      const result = await altanaClient().balances({
        wallet: { address: address as Address },
        chainId: ALTANA_NETWORK.chainId,
      });
      return result.native;
    },
  });

  /**
   * The recoverability read. A wallet's KeyStore entry changes at most once in
   * its life (registration is one-way), so unlike the balance this does not
   * need polling - but it MUST be re-read after any admin action, which is why
   * every such path below invalidates it.
   */
  const recoverabilityQuery = useTanstackQuery({
    queryKey: ["altana-recoverability", ALTANA_NETWORK.chainId, address],
    enabled: Boolean(address),
    staleTime: 60_000,
    queryFn: async () => {
      const keys = await keystoreReader.readContract({
        address: ALTANA_NETWORK.keyStore,
        abi: KEYSTORE_GET_KEYS_ABI,
        functionName: "getKeys",
        args: [address as Address],
      });
      // The SDK's own rule, quoted in internal/keystore.d.ts: "Empty array =
      // not yet registered." Nothing is inferred beyond that.
      return keys.length > 0;
    },
  });

  const registrationFeeQuery = useTanstackQuery({
    queryKey: ["altana-registration-fee", ALTANA_NETWORK.chainId],
    // Read regardless of wallet, so the price can be shown before a user
    // commits. Short staleTime because the fee is oracle-priced and was
    // observed moving between two reads minutes apart.
    staleTime: 60_000,
    queryFn: () =>
      keystoreReader.readContract({
        address: ALTANA_NETWORK.keyStoreController,
        abi: KEYSTORE_REGISTRATION_FEE_ABI,
        functionName: "getRegistrationFeeInWei",
      }),
  });

  const refreshRecoverability = useCallback(() => {
    void queryClient.invalidateQueries({
      queryKey: ["altana-recoverability", ALTANA_NETWORK.chainId, address],
    });
  }, [address, queryClient]);

  const refreshBalance = useCallback(() => {
    void queryClient.invalidateQueries({
      queryKey: ["altana-balance", ALTANA_NETWORK.chainId, address],
    });
  }, [address, queryClient]);

  /**
   * Creates a new Dolphin Wallet behind one platform passkey prompt.
   *
   * The address that comes back is COUNTERFACTUAL: no transaction has happened,
   * the account is not deployed, and `balances` reads it as zero until someone
   * funds it. That is why the wallet screen's funding banner is not an error
   * state - it is the normal condition of a wallet that has just been made.
   *
   * Only the public credential handle is persisted (see altana-storage.ts). The
   * private half never leaves the device's secure element, so this app is never
   * in a position to lose or leak it.
   */
  const createWallet = useCallback(async () => {
    setIsBusy(true);
    setError(null);
    try {
      const result = await altanaClient().createPasskeyWallet({
        name: ALTANA_WALLET_LABEL,
      });
      signerRef.current = result.signer;
      saveWallet({ address: result.address, credential: result.signer.credential });
    } catch (cause) {
      setError(toUserMessage(cause, "Your wallet could not complete that action. Try again."));
    } finally {
      setIsBusy(false);
    }
  }, []);

  /**
   * Rebuilds an existing wallet from its passkey alone - no seed phrase, no
   * export, nothing for the user to have kept.
   *
   * Only works for a wallet whose admin key is already in Altana's on-chain
   * KeyStore, which happens on its FIRST admin-signed transaction and not at
   * creation. A wallet created and never used cannot be recovered, which is the
   * entire reason the recoverability panel exists and reads `getKeys` live
   * rather than reassuring by default.
   */
  const recoverWallet = useCallback(async () => {
    setIsBusy(true);
    setError(null);
    try {
      const result = await altanaClient().recoverFromPasskey({
        chainId: ALTANA_NETWORK.chainId,
      });
      signerRef.current = result.signer;
      saveWallet({ address: result.address, credential: result.signer.credential });
    } catch (cause) {
      setError(toUserMessage(cause, "Your wallet could not complete that action. Try again."));
    } finally {
      setIsBusy(false);
    }
  }, []);

  /**
   * Forgets this BROWSER's record of the wallet. Nothing else.
   *
   * The wallet still exists on-chain, the passkey still exists on the device,
   * its balance is untouched, and every session granted from it stays exactly
   * as active as it was. This clears local state only - the in-memory signer,
   * any session keys held for this tab, and the stored credential handle. The
   * UI must never imply that it destroys anything, because it cannot.
   */
  const forgetWallet = useCallback(() => {
    signerRef.current = null;
    setLiveSessions({});
    setError(null);
    forgetLocalWallet();
  }, []);

  /** Rebuilds the admin signer from the stored credential when not in memory. */
  const adminSigner = useCallback((): Signer => {
    if (signerRef.current) return signerRef.current;
    const wallet = getAltanaSnapshot();
    if (!wallet) throw new Error("No Dolphin Wallet on this device.");
    const rebuilt = signerFromPasskey(wallet.credential);
    signerRef.current = rebuilt;
    return rebuilt;
  }, []);

  const grantSession = useCallback(
    async (input: GrantSessionInput): Promise<void> => {
      const wallet = getAltanaSnapshot();
      if (!wallet) {
        throw new Error("Create a Dolphin Wallet before granting a session.");
      }
      if (sessionsUnavailable) {
        // Refuse rather than grant real spend authority that nothing would
        // have a durable record of. A permission a user cannot later find is
        // a permission they cannot knowingly revoke.
        throw new Error(
          "Dolphin's backend is not configured, so a session grant could not be " +
            "recorded anywhere. Refusing to grant spend authority that would not " +
            "show up on your wallet screen.",
        );
      }

      const policy = sessionPolicyFor(input.category);
      if (policy.kind !== "scoped-session") {
        // Fails closed: a caller cannot talk this provider into granting spend
        // authority for a category the policy holds to be information-only.
        throw new Error(policy.reason);
      }

      // Throws rather than ever emitting permissions without `calls`.
      const permissions = buildSessionPermissions(policy, input.spendCapWei);
      const expiry = expiryFromNow(input.durationDays);

      setIsBusy(true);
      setError(null);
      try {
        const granted = await altanaClient().grantSession({
          wallet: { address: wallet.address },
          signer: adminSigner(),
          chainId: ALTANA_NETWORK.chainId,
          permissions,
          expiry,
          register: true,
        });

        // Recorded only AFTER the grant actually landed. Convex cannot sign,
        // so a row written first would be a claim about something that had not
        // happened - exactly the shape AGENTS.md §5 rules out.
        await recordGrant({
          sessionToken: requireSessionToken(identitySession),
          agentKey: input.agentKey,
          agentName: input.agentName,
          altanaWalletAddress: wallet.address,
          hirerWalletAddress: input.hirerWalletAddress,
          sessionPublicKey: granted.publicKey,
          allowlist: policy.allowlist.map((c) => ({
            address: c.address,
            label: c.label,
          })),
          spendCapWei: input.spendCapWei.toString(),
          spendPeriod: permissions.spend[0].period,
          expiry,
          grantTransactionHash: granted.transactionHash ?? null,
        });

        setLiveSessions((current) => ({ ...current, [granted.publicKey]: granted }));
        // An admin intent registers the wallet's key as a side effect (see
        // registerWallet), so this may have just become recoverable. Re-read
        // rather than let the screen go on showing a now-stale "not yet".
        refreshRecoverability();
      } catch (cause) {
        setError(toUserMessage(cause, "Your wallet could not complete that action. Try again."));
        throw cause;
      } finally {
        setIsBusy(false);
      }
    },
    [
      adminSigner,
      identitySession,
      recordGrant,
      refreshRecoverability,
      sessionsUnavailable,
    ],
  );

  const grantAgentTradeKey = useCallback(
    async (input: {
      sessionPublicKey: string;
      sessionAddress: string;
      permissionsJson: string;
      expiry: number;
      approvals: { token: string; spender: string; amount: string }[];
    }) => {
      const wallet = getAltanaSnapshot();
      if (!wallet) throw new Error("Create a Dolphin Wallet before letting an agent trade from it.");
      const stored = JSON.parse(input.permissionsJson) as {
        calls: { to: string; signature?: string }[];
        spend: { limit: string; period: "day"; token?: string }[];
      };
      // Same rule as buildSessionPermissions: never grant without a call list.
      if (!Array.isArray(stored.calls) || stored.calls.length === 0) {
        throw new Error("Refusing to grant a trade key with no call list - it would allow any contract.");
      }
      const permissions = {
        calls: stored.calls.map((call) =>
          call.signature ? { to: call.to as Address, signature: call.signature } : { to: call.to as Address },
        ),
        spend: stored.spend.map((cap) => ({
          limit: BigInt(cap.limit),
          period: cap.period,
          ...(cap.token ? { token: cap.token as Address } : {}),
        })),
      };
      // The grant needs only the key's PUBLIC half. This stand-in cannot sign:
      // the private key stays sealed in Dolphin's backend.
      const publicOnly = {
        type: "privateKey" as const,
        address: input.sessionAddress as Address,
        publicKey: input.sessionPublicKey as Hex,
        signDigest: async (): Promise<Hex> => {
          throw new Error("This trade key signs only on Dolphin's backend.");
        },
      };
      /*
       * Checked here too, before the passkey signs (owner, 2026-10-19: V3's single-pool swap added, its
       * multicall never): allowances only to PancakeSwap's two routers, only capped; calls only to the
       * swap functions a trade key may make. Mirrors convex/lib/tradeKeyPolicy.ts.
       */
      if (input.approvals.some((approval) => !TRADE_KEY_ROUTERS.has(approval.spender.toLowerCase()) || BigInt(approval.amount) <= BigInt(0))) {
        throw new Error("Refusing an allowance to anything but PancakeSwap's routers.");
      }
      if (stored.calls.some((call) => !call.signature || !TRADE_KEY_CALLS.has(`${call.to.toLowerCase()} ${call.signature}`))) {
        throw new Error("Refusing a trade key that may call something other than PancakeSwap's swaps.");
      }
      setIsBusy(true);
      setError(null);
      try {
        /*
         * First the capped allowances, with the passkey: the key cannot approve
         * anything itself (convex/autotrade.ts, hardened 2026-09-29). An
         * allowance to the router alone moves nothing - only a call from this
         * wallet can spend it.
         */
        if (input.approvals.length > 0) {
          const approved = await altanaClient().execute({
            wallet: { address: wallet.address },
            signer: adminSigner(),
            calls: input.approvals.map((approval) => ({
              to: approval.token as Address,
              data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [approval.spender as Address, BigInt(approval.amount)] }),
            })),
            chainId: ALTANA_NETWORK.chainId,
          });
          if (approved.status === "FAILED") throw new Error("The allowances were not set, so no trade key was granted.");
          recordAction({ wallet: wallet.address, transactionHash: approved.transactionHash, kind: "agent", purpose: "agent", agentName: "Trade key allowances" });
        }
        const granted = await altanaClient().grantSession({
          wallet: { address: wallet.address },
          signer: adminSigner(),
          chainId: ALTANA_NETWORK.chainId,
          permissions,
          expiry: input.expiry,
          sessionSigner: publicOnly,
          // Account-only: enforced by the wallet contract identically, without the KeyStore fee.
          register: false,
        });
        return granted.transactionHash ?? null;
      } catch (cause) {
        setError(toUserMessage(cause, "Your wallet could not grant the trade key. Try again."));
        throw cause;
      } finally {
        setIsBusy(false);
      }
    },
    [adminSigner, recordAction],
  );

  const revokeAgentTradeKey = useCallback(
    async (sessionPublicKey: string, approvalTokens: readonly string[] = []) => {
      const wallet = getAltanaSnapshot();
      if (!wallet) throw new Error("No Dolphin Wallet on this device.");
      setIsBusy(true);
      setError(null);
      try {
        await altanaClient().revokeSession({
          wallet: { address: wallet.address },
          signer: adminSigner(),
          session: sessionPublicKey as Hex,
          chainId: ALTANA_NETWORK.chainId,
        });
        // And the allowances its grant set, back to zero.
        if (approvalTokens.length > 0) {
          const zeroed = await altanaClient().execute({
            wallet: { address: wallet.address },
            signer: adminSigner(),
            // Both routers, for every token the grant approved: a key granted before V3 just zeroes a zero.
            calls: [...new Set(approvalTokens.map((token) => token.toLowerCase()))].flatMap((token) => [...TRADE_KEY_ROUTERS].map((spender) => ({ token, spender }))).map(({ token, spender }) => ({
              to: token as Address,
              data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender as Address, BigInt(0)] }),
            })),
            chainId: ALTANA_NETWORK.chainId,
          });
          recordAction({ wallet: wallet.address, transactionHash: zeroed.transactionHash, kind: "agent", purpose: "agent", agentName: "Trade key allowances cleared" });
        }
      } catch (cause) {
        setError(toUserMessage(cause, "Your wallet could not revoke that key. Try again."));
        throw cause;
      } finally {
        setIsBusy(false);
      }
    },
    [adminSigner, recordAction],
  );

  const revokeSession = useCallback(
    async (publicKey: string) => {
      const wallet = getAltanaSnapshot();
      if (!wallet) throw new Error("No Dolphin Wallet on this device.");

      setIsBusy(true);
      setError(null);
      try {
        // revokeSession accepts a bare public key, which is exactly why a
        // session granted before a page reload is still revocable.
        await altanaClient().revokeSession({
          wallet: { address: wallet.address },
          signer: adminSigner(),
          session: publicKey as Hex,
          chainId: ALTANA_NETWORK.chainId,
        });

        if (!sessionsUnavailable) {
          await markRevoked({
            sessionPublicKey: publicKey,
            sessionToken: requireSessionToken(identitySession),
          });
        }
        setLiveSessions((current) => {
          const next = { ...current };
          delete next[publicKey];
          return next;
        });
      } catch (cause) {
        setError(toUserMessage(cause, "Your wallet could not complete that action. Try again."));
        throw cause;
      } finally {
        setIsBusy(false);
      }
    },
    [adminSigner, identitySession, markRevoked, sessionsUnavailable],
  );

  const registerWallet = useCallback(async (): Promise<void> => {
    const wallet = getAltanaSnapshot();
    if (!wallet) throw new Error("No Dolphin Wallet on this device.");

    /*
     * Checked before the passkey prompt, for the reason in
     * assertIntentAffordable. The wallet panel already refuses to offer this
     * button below the fee, but that check compares against the fee ALONE and
     * this intent also has to pay gas - so a wallet holding exactly the fee
     * passed it and then failed at the relay with "Reason: 0x".
     */
    const [nativeBalance, surchargeWei] = await Promise.all([
      altanaClient().balances({
        wallet: { address: wallet.address },
        chainId: ALTANA_NETWORK.chainId,
      }),
      readFirstActionSurcharge({
        publicClient: keystoreReader,
        keyStore: ALTANA_NETWORK.keyStore as Address,
        keyStoreController: ALTANA_NETWORK.keyStoreController as Address,
        walletAddress: wallet.address as Address,
      }),
    ]);
    await assertIntentAffordable({
      publicClient: keystoreReader,
      nativeBalanceWei: nativeBalance.native,
      items: [
        {
          label: "wallet setup, so your passkey can rebuild this wallet",
          wei: surchargeWei,
        },
      ],
    });

    setIsBusy(true);
    setError(null);
    try {
      // An admin-signed intent with NO calls of its own. submitCalls prepends
      // the KeyStore registration to any admin intent whose wallet is not yet
      // registered, so the whole intent becomes exactly that one call - the
      // smallest thing that makes a wallet recoverable, and no side effects.
      //
      // Deliberately NOT a contrived transfer or self-call: those would move
      // value or burn extra gas to achieve the same registration.
      await altanaClient().execute({
        wallet: { address: wallet.address },
        signer: adminSigner(),
        calls: [],
        chainId: ALTANA_NETWORK.chainId,
      });

      // Re-read rather than assume it worked. The whole point of this feature
      // is that the screen states a checked fact, and that has to keep being
      // true immediately after the action that changed it.
      refreshRecoverability();
      refreshBalance();
    } catch (cause) {
      setError(toUserMessage(cause, "Your wallet could not complete that action. Try again."));
      throw cause;
    } finally {
      setIsBusy(false);
    }
  }, [adminSigner, refreshBalance, refreshRecoverability]);

  /**
   * TAKE THE MONEY BACK FROM A JOB NOBODY DELIVERED.
   *
   * ---------------------------------------------------------------------------
   * WHY THIS DID NOT EXIST UNTIL 2026-09-12
   * ---------------------------------------------------------------------------
   * The same shape as cancelHire's own note: the SDK has shipped
   * `buildClaimRefundCall` the whole time and NOTHING in Dolphin called it. The
   * manage screen told users a job was "Refundable after <date>" and then
   * offered no way to claim it, which is a promise the app could not keep.
   *
   * It became urgent rather than theoretical when a seller rejected a funded
   * job outright (see buildJobDescription): the escrow was real, the work was
   * never going to happen, and the buyer's only exit was a function no screen
   * exposed.
   *
   * The kernel enforces the timing, not this code - `claimRefund` reverts
   * before `expiredAt`. The guard below is so a user reads a sentence instead
   * of a revert.
   */
  const claimEscrowRefund = useCallback(
    async (jobId: string): Promise<void> => {
      const wallet = getAltanaSnapshot();
      if (!wallet) throw new Error("No Dolphin Wallet on this device.");

      const nativeBalance = await altanaClient().balances({
        wallet: { address: wallet.address },
        chainId: ALTANA_NETWORK.chainId,
      });
      // A refund moves no BNB of its own - it only costs gas to ask.
      await assertIntentAffordable({
        publicClient: keystoreReader,
        nativeBalanceWei: nativeBalance.native,
        items: [],
      });

      setIsBusy(true);
      setError(null);
      try {
        const result = await altanaClient().execute({
          wallet: { address: wallet.address },
          signer: adminSigner(),
          calls: buildClaimRefundCall(ALTANA_NETWORK.chainId, BigInt(jobId)),
          chainId: ALTANA_NETWORK.chainId,
        });
        if (result.status === "FAILED") {
          throw new Error(
            `The refund for job ${jobId} was not accepted by the chain. An escrow cannot be ` +
              "reclaimed before its deadline passes - check the refundable-after date and try again then.",
          );
        }
        /*
         * KEEP THE HASH. (2026-09-26) This used to be discarded, so a refund
         * that went through left nothing to link to in the wallet's history.
         * Convex checks the receipt and the job before it stores anything.
         * Best effort: the refund already happened on-chain, so a failure
         * to RECORD it must not be reported to the person as a failed refund.
         */
        if (result.transactionHash) {
          void recordRefund({
            jobId,
            altanaWalletAddress: wallet.address,
            transactionHash: result.transactionHash,
          }).catch((cause: unknown) => {
            reportToConsole("wallet: refund not recorded", cause, "warn");
          });
        }
        refreshBalance();
        refreshRecoverability();
      } catch (cause) {
        setError(toUserMessage(cause, "That refund could not be claimed. Try again."));
        throw cause;
      } finally {
        setIsBusy(false);
      }
    },
    [adminSigner, recordRefund, refreshBalance, refreshRecoverability],
  );

  /**
   * SIGN A TRANSACTION AN AGENT BUILT.
   *
   * ---------------------------------------------------------------------------
   * THE THIRD OPTION (2026-09-12)
   * ---------------------------------------------------------------------------
   * Dolphin has refused to let agents execute, correctly: an agent acting for
   * you needs something to sign, and the choices were a session key handed to a
   * stranger's server or the user approving every step. altana-policy.ts
   * records that stalemate; FEATURE_SESSION_EXECUTION has been off since.
   *
   * Topaz was already publishing the way out. Its `*_build_*_calldata` tools
   * compute a route and return UNSIGNED calls; nothing is granted to the agent
   * and no key is shared. The agent did the work, the user's own wallet signs.
   *
   * WHY THIS WALLET AND NOT A BROWSER EXTENSION. A Topaz swap comes back as
   * five ordered calls with `atomicRequired: true` - clear a legacy allowance,
   * reset to Permit2, approve, Permit2-approve, swap. An EOA signs those one at
   * a time and can stop after three, leaving a live approval and no swap. This
   * wallet is an EIP-7702 account whose relay executes `calls[]` as ONE intent,
   * so the atomicity the agent asks for is native rather than hoped for. The
   * batching Dolphin already built for escrow funding is exactly what this
   * needed.
   *
   * Dolphin renders every call and its label before this runs. It does not
   * vouch for what they do - `to` is an address a stranger chose.
   */
  const executeAgentPlan = useCallback(
    async (plan: AgentTransactionPlan, builtBy?: { agentKey: string; agentName: string }): Promise<string> => {
      const wallet = getAltanaSnapshot();
      if (!wallet) throw new Error("Create a Dolphin Wallet before signing an agent transaction.");

      if (plan.chainId !== ALTANA_NETWORK.chainId) {
        throw new Error(
          `This transaction was built for chain ${plan.chainId}; your Dolphin Wallet is on chain ` +
            `${ALTANA_NETWORK.chainId}.`,
        );
      }
      if (plan.calls.length === 0) {
        throw new Error("This agent returned no calls to sign.");
      }
      /*
       * The agent built this FOR an account. If it built it for a different
       * one, the approvals and recipients inside the calldata point somewhere
       * that is not this wallet - signing it would spend from here for someone
       * else's benefit.
       */
      if (plan.payer && plan.payer.toLowerCase() !== wallet.address.toLowerCase()) {
        throw new Error(
          `This transaction was built for ${plan.payer}, not for your Dolphin Wallet ` +
            `(${wallet.address}). Refusing to sign a batch addressed to another account.`,
        );
      }

      const calls = plan.calls.map((call) => ({
        to: call.to as Address,
        data: call.data as Hex,
        value: BigInt(call.value),
      }));
      const totalValueWei = calls.reduce((sum, call) => sum + call.value, BigInt(0));

      const nativeBalance = await altanaClient().balances({
        wallet: { address: wallet.address },
        chainId: ALTANA_NETWORK.chainId,
      });
      const surchargeWei = await readFirstActionSurcharge({
        publicClient: keystoreReader,
        keyStore: ALTANA_NETWORK.keyStore as Address,
        keyStoreController: ALTANA_NETWORK.keyStoreController as Address,
        walletAddress: wallet.address as Address,
      });
      await assertIntentAffordable({
        publicClient: keystoreReader,
        nativeBalanceWei: nativeBalance.native,
        items: [
          { label: "BNB this transaction sends", wei: totalValueWei },
          {
            label:
              "one-time wallet setup, charged once so this wallet is recoverable from your passkey",
            wei: surchargeWei,
          },
        ],
      });

      setIsBusy(true);
      setError(null);
      try {
        const result = await altanaClient().execute({
          wallet: { address: wallet.address },
          signer: adminSigner(),
          calls,
          chainId: ALTANA_NETWORK.chainId,
        });
        if (result.status === "FAILED") {
          throw new Error(
            "The chain rejected this agent's transaction. Nothing was spent beyond gas. The agent " +
              "may have built it against stale prices or allowances - ask it to build a fresh one.",
          );
        }
        recordAction({
          wallet: wallet.address,
          transactionHash: result.transactionHash,
          kind: "agent",
          purpose: "agent",
          ...(builtBy ?? {}),
        });
        refreshBalance();
        refreshRecoverability();
        return result.transactionHash ?? result.callsId;
      } catch (cause) {
        setError(toUserMessage(cause, "That transaction could not be signed. Try again."));
        throw cause;
      } finally {
        setIsBusy(false);
      }
    },
    [adminSigner, recordAction, refreshBalance, refreshRecoverability],
  );

  const readTokenBalance = useCallback(async (token: string): Promise<TokenHolding> => {
    const wallet = getAltanaSnapshot();
    if (!wallet) throw new Error("No Dolphin Wallet on this device.");

    const result = await altanaClient().balances({
      wallet: { address: wallet.address },
      chainId: ALTANA_NETWORK.chainId,
      tokens: [token as Address],
    });
    const holding = result.tokens?.[0];
    if (!holding) {
      throw new Error(`Could not read a balance for token ${token} on this wallet.`);
    }
    if (!holding.ok) {
      // An unreadable balance reads as unreadable, never as zero - the same
      // rule the native balance already follows. "Could not read" and "is
      // empty" are different claims and only one of them permits a payment.
      throw new Error(`Could not read the token balance: ${holding.error}`);
    }
    return {
      address: holding.address,
      raw: holding.raw,
      decimals: holding.decimals,
      symbol: holding.symbol,
    };
  }, []);

  const quoteBnbPayment = useCallback(
    async (input: QuoteBnbPaymentInput) => {
      const wallet = getAltanaSnapshot();
      if (!wallet) throw new Error("Create a Dolphin Wallet before paying for a hire.");

      const holding = await readTokenBalance(input.quote.paymentToken);
      const price = BigInt(input.quote.priceRaw);
      if (holding.raw >= price) return null;

      return quoteBnbForExactTokenOutput({
        publicClient: keystoreReader,
        account: wallet.address,
        quote: input.quote,
        tokenShortfallRaw: price - holding.raw,
        slippageBps: input.slippageBps,
      });
    },
    [readTokenBalance],
  );

  const payForAgent = useCallback(
    async (input: PayForAgentInput): Promise<PaidJob> => {
      const wallet = getAltanaSnapshot();
      if (!wallet) {
        throw new Error("Create a Dolphin Wallet before paying for a hire.");
      }
      if (sessionsUnavailable) {
        // Same refusal as grantSession, for the same reason and with more at
        // stake: a payment nothing would have a record of is a payment the
        // user could never point at afterwards.
        throw new Error(
          "Dolphin's backend is not configured, so a payment could not be verified or recorded " +
            "anywhere. Refusing to spend from your wallet with no record of what it bought.",
        );
      }

      const { quote } = input;

      // Cross-check the seller's named escrow against the SDK's own deployment
      // record. The seller tells Dolphin which contract to put money into;
      // agreeing with it blindly would let a compromised endpoint name any
      // contract at all. Both sides must say the same thing or nothing moves.
      if (quote.verifyingContract.toLowerCase() !== ERC8183.commerce.toLowerCase()) {
        throw new Error(
          `This agent asked for payment into ${quote.verifyingContract}, but the ERC-8183 escrow ` +
            `kernel on this chain is ${ERC8183.commerce}. Dolphin will not fund an escrow contract ` +
            "the SDK's own deployment record does not recognise.",
        );
      }
      if (quote.paymentToken.toLowerCase() !== ERC8183.paymentToken.toLowerCase()) {
        throw new Error(
          `This agent quoted in token ${quote.paymentToken}, but the ERC-8183 kernel settles in ` +
            `${ERC8183.paymentToken}. A job funded in a different token would not pay this agent.`,
        );
      }
      if (quote.chainId !== ALTANA_NETWORK.chainId) {
        throw new Error(
          `This agent quoted on chain ${quote.chainId}; your Dolphin Wallet holds funds on chain ` +
            `${ALTANA_NETWORK.chainId}.`,
        );
      }

      // Balance is checked before signing rather than after failing. A user
      // should be told what they are short of, not watch a transaction revert.
      const holding = await readTokenBalance(quote.paymentToken);
      const price = BigInt(quote.priceRaw);
      if (holding.raw < price) {
        throw new Error(
          `This agent charges ${quote.priceRaw} atomic units of ${holding.symbol} and this Dolphin ` +
            `Wallet holds ${holding.raw.toString()}. Fund the wallet before paying.`,
        );
      }

      /*
       * THE SAME PRECONDITION, ON THE PATH THAT DOES NOT CONVERT.
       *
       * The escrow itself is denominated in $U and the balance check above
       * covers it - but the INTENT still spends BNB: the relay's gas, plus the
       * KeyStore registration it prepends when this is the wallet's first admin
       * action. A wallet funded with $U and no BNB reached `execute()` and got
       * "Reason: 0x", which is the same failure the conversion path already
       * guards. Gas uses the shared allowance rather than a measurement: the
       * hire batch's five calls are interdependent (setBudget targets the job
       * createJob makes), so simulating them one at a time would revert.
       */
      const [nativeBalance, surchargeWei] = await Promise.all([
        altanaClient().balances({
          wallet: { address: wallet.address },
          chainId: ALTANA_NETWORK.chainId,
        }),
        readFirstActionSurcharge({
          publicClient: keystoreReader,
          keyStore: ALTANA_NETWORK.keyStore as Address,
          keyStoreController: ALTANA_NETWORK.keyStoreController as Address,
          walletAddress: wallet.address as Address,
        }),
      ]);
      await assertIntentAffordable({
        publicClient: keystoreReader,
        nativeBalanceWei: nativeBalance.native,
        gasUnits: ESCROW_PAYMENT_GAS,
        items: [
          {
            label:
              "one-time wallet setup, charged once so this wallet is recoverable from your passkey",
            wei: surchargeWei,
          },
        ],
      });

      setIsBusy(true);
      setError(null);
      try {
        // THE PAYMENT. Five calls - createJob, registerJob, setBudget, approve
        // and fund - batched into one atomic relay intent and signed by the
        // passkey. Note there is no separate Permit2 approval step to walk the
        // user through: this rail batches its own token approval, unlike x402.
        const funded = await hireErc8183Agent(
          { address: wallet.address },
          adminSigner(),
          {
            provider: quote.provider as Address,
            /*
             * The seller's SIGNED ENVELOPE, not the prose task. A
             * signed-envelope seller verifies the funded job carries the
             * quote it signed and rejects it otherwise - see
             * buildJobDescription for the live rejection that proved it.
             */
            task: buildJobDescription(quote),
            budget: price,
            deadlineSeconds: JOB_DEADLINE_SECONDS,
          },
          { network: ALTANA_NETWORK },
        );

        // Recorded only AFTER the escrow is funded, and even then Convex does
        // not take this result's word for it - recordJobPayment reads the job
        // back off the kernel itself and refuses if anything disagrees. Same
        // principle as recordSessionGrant, one notch stricter because this one
        // is about money.
        const verified = await recordPayment({
          agentKey: input.agentKey,
          altanaWalletAddress: wallet.address,
          hirerWalletAddress: input.hirerWalletAddress,
          escrowContract: quote.verifyingContract,
          jobId: funded.jobId.toString(),
          transactionHash: funded.transactionHash ?? null,
          paymentToken: quote.paymentToken,
          paymentTokenSymbol: quote.paymentTokenSymbol,
          paymentTokenDecimals: quote.paymentTokenDecimals,
        });

        // Only now does the seller get told to start work. Notifying earlier
        // would ask an agent to work against an escrow Dolphin had not
        // confirmed. A failure here does not undo the payment, so it is
        // reported rather than thrown - the escrow exists either way and the
        // user needs to see what the seller said.
        let sellerAccepted = false;
        let sellerReply = "";
        try {
          const notified = await notifyFunded({
            agentKey: input.agentKey,
            jobId: funded.jobId.toString(),
          });
          sellerAccepted = notified.accepted;
          sellerReply = notified.detail;
        } catch (cause) {
          sellerReply = toUserMessage(cause, "Your wallet could not complete that action. Try again.");
        }

        refreshBalance();
        // Paying is an admin intent too, so it also registers the key. Same
        // reasoning as grantSession above.
        refreshRecoverability();
        return {
          jobId: funded.jobId.toString(),
          transactionHash: funded.transactionHash ?? null,
          jobStatus: verified.jobStatus,
          budgetRaw: verified.budgetRaw,
          sellerAccepted,
          sellerReply,
        };
      } catch (cause) {
        setError(toUserMessage(cause, "Your wallet could not complete that action. Try again."));
        throw cause;
      } finally {
        setIsBusy(false);
      }
    },
    [
      adminSigner,
      notifyFunded,
      readTokenBalance,
      recordPayment,
      refreshBalance,
      refreshRecoverability,
      sessionsUnavailable,
    ],
  );

  const payForAgentWithBnb = useCallback(
    async (input: PayForAgentWithBnbInput): Promise<PaidJob> => {
      const wallet = getAltanaSnapshot();
      if (!wallet) {
        throw new Error("Create a Dolphin Wallet before paying for a hire.");
      }
      if (sessionsUnavailable) {
        throw new Error(
          "Dolphin's backend is not configured, so a payment could not be verified or recorded " +
            "anywhere. Refusing to spend from your wallet with no record of what it bought.",
        );
      }
      if (input.quote.verifyingContract.toLowerCase() !== ERC8183.commerce.toLowerCase()) {
        throw new Error(
          `This agent asked for payment into ${input.quote.verifyingContract}, but the ERC-8183 escrow ` +
            `kernel on this chain is ${ERC8183.commerce}. Dolphin will not fund an escrow contract ` +
            "the SDK's own deployment record does not recognise.",
        );
      }
      if (input.quote.paymentToken.toLowerCase() !== ERC8183.paymentToken.toLowerCase()) {
        throw new Error(
          `This agent quoted in token ${input.quote.paymentToken}, but the ERC-8183 kernel settles in ` +
            `${ERC8183.paymentToken}. A job funded in a different token would not pay this agent.`,
        );
      }
      if (input.quote.chainId !== ALTANA_NETWORK.chainId) {
        throw new Error(
          `This agent quoted on chain ${input.quote.chainId}; your Dolphin Wallet holds funds on chain ` +
            `${ALTANA_NETWORK.chainId}.`,
        );
      }

      const conversion = await quoteBnbPayment(input);
      if (conversion) {
        const maxBnbWei = BigInt(conversion.maxBnbWei);
        if (input.maxBnbInWei && maxBnbWei > BigInt(input.maxBnbInWei)) {
          throw new Error(
            "The BNB conversion price moved above the amount shown on screen. Refresh the quote and try again.",
          );
        }

        const nativeBalance = await altanaClient().balances({
          wallet: { address: wallet.address },
          chainId: ALTANA_NETWORK.chainId,
        });

        const swapCall = buildBnbConversionCall({
          quote: input.quote,
          conversion,
          recipient: wallet.address,
        });

        /*
         * Built before the preflight and reused by it, so what is checked is
         * byte-identical to what is signed. Checking a call assembled
         * separately from the one submitted would be measuring a different
         * transaction - the same mistake convex/lib/probe.ts is on the record
         * for making against the hire path.
         */
        /*
         * The relay prepends a KeyStore registration to a wallet's FIRST admin
         * intent, carrying its own BNB value - roughly 5x a 0.1 U hire. Read it
         * here so the refusal below can name it, instead of the relay failing on
         * a cost nothing ever mentioned.
         */
        const firstActionSurchargeWei = await readFirstActionSurcharge({
          publicClient: keystoreReader,
          keyStore: ALTANA_NETWORK.keyStore as Address,
          keyStoreController: ALTANA_NETWORK.keyStoreController as Address,
          walletAddress: wallet.address as Address,
        });

        await preflightBnbConversion({
          publicClient: keystoreReader,
          account: wallet.address as Address,
          call: swapCall,
          conversion,
          nativeBalanceWei: nativeBalance.native,
          firstActionSurchargeWei,
        });

        setIsBusy(true);
        setError(null);
        try {
          const swapped = await altanaClient().execute({
            wallet: { address: wallet.address },
            signer: adminSigner(),
            calls: swapCall,
            chainId: ALTANA_NETWORK.chainId,
          });
          if (swapped.status !== "CONFIRMED") {
            throw new Error(`PancakeSwap conversion returned ${swapped.status}.`);
          }
          recordAction({
            wallet: wallet.address,
            transactionHash: swapped.transactionHash,
            kind: "trade",
            purpose: "hire",
          });
          refreshBalance();
          refreshRecoverability();
        } catch (cause) {
          setError(toUserMessage(cause, "Your wallet could not complete that action. Try again."));
          throw cause;
        } finally {
          setIsBusy(false);
        }
      }

      return payForAgent(input);
    },
    [
      adminSigner,
      payForAgent,
      quoteBnbPayment,
      recordAction,
      refreshBalance,
      refreshRecoverability,
      sessionsUnavailable,
    ],
  );

  /*
   * `gasUnits`: what the relayed step is budgeted at. Withdrawals keep the
   * 1.5M ceiling; a single swap uses SINGLE_SWAP_GAS (2026-10-02: the owner's
   * 0.00005 BNB trade was refused from a wallet that could pay it, because the
   * ceiling is twice what the relay charges for a swap).
   */
  const readWithdrawReserveWei = useCallback(async (gasUnits: bigint = RELAYED_INTENT_GAS_ALLOWANCE): Promise<bigint> => {
    const wallet = getAltanaSnapshot();
    if (!wallet) throw new Error("No Dolphin Wallet on this device.");
    const [gasPriceWei, surchargeWei] = await Promise.all([
      keystoreReader.getGasPrice(),
      readFirstActionSurcharge({
        publicClient: keystoreReader,
        keyStore: ALTANA_NETWORK.keyStore as Address,
        keyStoreController: ALTANA_NETWORK.keyStoreController as Address,
        walletAddress: wallet.address as Address,
      }),
    ]);
    return gasUnits * gasPriceWei + surchargeWei;
  }, []);

  const withdraw = useCallback(
    async (input: {
      asset: WithdrawAsset;
      amountRaw: bigint;
      to: Address;
    }): Promise<{ transactionHash: string | null }> => {
      const wallet = getAltanaSnapshot();
      if (!wallet) throw new Error("No Dolphin Wallet on this device.");

      const [balances, reserveWei] = await Promise.all([
        altanaClient().balances({
          wallet: { address: wallet.address },
          chainId: ALTANA_NETWORK.chainId,
        }),
        readWithdrawReserveWei(),
      ]);

      // Re-checked at signing time against a fresh read: the balance on
      // screen may be minutes old.
      const available =
        input.asset.kind === "native"
          ? balances.native > reserveWei
            ? balances.native - reserveWei
            : BigInt(0)
          : (await readTokenBalance(input.asset.token)).raw;
      const refusal = withdrawRefusal({
        amountRaw: input.amountRaw,
        available,
        from: wallet.address,
        to: input.to,
        symbol: input.asset.symbol,
      });
      if (refusal) throw new Error(refusal);

      // A token withdrawal still pays its gas (and any first-action setup) in
      // BNB from this wallet: say so before signing, not after a revert.
      if (input.asset.kind === "token" && balances.native < reserveWei) {
        throw new Error(
          `Sending ${input.asset.symbol} needs a little BNB in the Dolphin Wallet for network gas: ` +
            `about ${formatTokenAmount(reserveWei, 18)} BNB. It holds ${formatTokenAmount(balances.native, 18)} BNB. ` +
            "Add a little BNB and try again.",
        );
      }

      setIsBusy(true);
      setError(null);
      try {
        const result = await altanaClient().execute({
          wallet: { address: wallet.address },
          signer: adminSigner(),
          calls: [buildWithdrawCall(input.asset, input.to, input.amountRaw)],
          chainId: ALTANA_NETWORK.chainId,
        });
        if (result.status === "FAILED") {
          throw new Error("The chain did not accept that withdrawal. Nothing was sent. Try again.");
        }
        recordAction({
          wallet: wallet.address,
          transactionHash: result.transactionHash,
          kind: "withdraw",
          purpose: "withdraw",
          to: input.to,
        });
        refreshBalance();
        refreshRecoverability();
        return { transactionHash: result.transactionHash ?? null };
      } catch (cause) {
        setError(toUserMessage(cause, "That withdrawal could not be sent. Try again."));
        throw cause;
      } finally {
        setIsBusy(false);
      }
    },
    [adminSigner, readTokenBalance, readWithdrawReserveWei, recordAction, refreshBalance, refreshRecoverability],
  );

  const payTraderBuilder = useCallback(
    async (input: { to: Address; amountRaw: bigint; agentKey: string; agentName: string }): Promise<{ transactionHash: string }> => {
      const wallet = getAltanaSnapshot();
      if (!wallet) throw new Error("No Dolphin Wallet on this device.");
      const [balances, reserveWei, held] = await Promise.all([
        altanaClient().balances({ wallet: { address: wallet.address }, chainId: ALTANA_NETWORK.chainId }),
        readWithdrawReserveWei(),
        readTokenBalance(U_TOKEN_ADDRESS),
      ]);
      // Re-checked at signing time: the balance on screen may be minutes old.
      if (held.raw < input.amountRaw) {
        throw new Error(`The Dolphin Wallet holds ${formatTokenAmount(held.raw, 18)} U, less than the ${formatTokenAmount(input.amountRaw, 18)} U this costs. Add U and try again.`);
      }
      if (balances.native < reserveWei) {
        throw new Error(
          `Paying in U needs a little BNB in the Dolphin Wallet for network gas: about ${formatTokenAmount(reserveWei, 18)} BNB. ` +
            `It holds ${formatTokenAmount(balances.native, 18)} BNB. Add a little BNB and try again.`,
        );
      }
      setIsBusy(true);
      setError(null);
      try {
        const result = await altanaClient().execute({
          wallet: { address: wallet.address },
          signer: adminSigner(),
          calls: [buildWithdrawCall({ kind: "token", token: U_TOKEN_ADDRESS, symbol: "U", decimals: 18 }, input.to, input.amountRaw)],
          chainId: ALTANA_NETWORK.chainId,
        });
        if (result.status === "FAILED" || !result.transactionHash) {
          throw new Error("The chain did not accept that payment. Nothing was sent. Try again.");
        }
        recordAction({
          wallet: wallet.address,
          transactionHash: result.transactionHash,
          kind: "agent",
          purpose: "agent",
          agentKey: input.agentKey,
          agentName: input.agentName,
        });
        refreshBalance();
        return { transactionHash: result.transactionHash };
      } catch (cause) {
        setError(toUserMessage(cause, "That payment could not be sent. Try again."));
        throw cause;
      } finally {
        setIsBusy(false);
      }
    },
    [adminSigner, readTokenBalance, readWithdrawReserveWei, recordAction, refreshBalance],
  );

  const trade = useCallback(
    async (input: {
      tokenIn: TradeSide;
      tokenOut: TradeSide;
      amountInRaw: bigint;
      minimumOutRaw: bigint;
    }): Promise<{ transactionHash: string | null; route: TradeRoute }> => {
      const wallet = getAltanaSnapshot();
      if (!wallet) throw new Error("No Dolphin Wallet on this device. Create one on the Wallet page first.");

      /*
       * Fresh quote at signing time. The ticket's quote may be seconds or
       * minutes old; what is signed is priced now, and it must still pay at
       * least what the ticket promised as its minimum.
       */
      const [routes, balances, reserveWei] = await Promise.all([
        quoteTrade({
          publicClient: keystoreReader as unknown as Parameters<typeof quoteTrade>[0]["publicClient"],
          tokenIn: input.tokenIn,
          tokenOut: input.tokenOut,
          amountInRaw: input.amountInRaw,
        }),
        altanaClient().balances({ wallet: { address: wallet.address }, chainId: ALTANA_NETWORK.chainId }),
        readWithdrawReserveWei(SINGLE_SWAP_GAS),
      ]);
      const route = routes[0];
      if (!route) throw new Error("PancakeSwap has no pool that can take this trade right now. Nothing was signed.");
      if (route.amountOutRaw < input.minimumOutRaw) {
        throw new Error(
          `The price moved: this trade would now pay less than the minimum the ticket showed. Nothing was signed. Refresh the quote and try again.`,
        );
      }

      const holds =
        input.tokenIn.address === null ? balances.native : (await readTokenBalance(input.tokenIn.address)).raw;
      if (holds < input.amountInRaw) {
        throw new Error(`The Dolphin Wallet doesn't hold enough ${input.tokenIn.symbol} for this trade. Add some on the Wallet page.`);
      }
      const bnbNeeded = reserveWei + (input.tokenIn.address === null ? input.amountInRaw : BigInt(0));
      if (balances.native < bnbNeeded) {
        throw new Error(
          `This trade needs a little BNB in the Dolphin Wallet for network gas: about ${formatTokenAmount(reserveWei, 18)} BNB` +
            `${input.tokenIn.address === null ? " on top of the BNB you are spending" : ""}. Add a little BNB and try again.`,
        );
      }

      const calls = buildTradeCalls({
        route,
        tokenIn: input.tokenIn,
        tokenOut: input.tokenOut,
        recipient: wallet.address as Address,
      });
      assertTradeCallsAllowed(calls, input.tokenIn);

      setIsBusy(true);
      setError(null);
      try {
        const result = await altanaClient().execute({
          wallet: { address: wallet.address },
          signer: adminSigner(),
          calls,
          chainId: ALTANA_NETWORK.chainId,
        });
        if (result.status === "FAILED") {
          throw new Error("The chain did not accept that trade. Nothing was swapped. Try again.");
        }
        recordAction({ wallet: wallet.address, transactionHash: result.transactionHash, kind: "trade", purpose: "chat" });
        refreshBalance();
        refreshRecoverability();
        return { transactionHash: result.transactionHash ?? null, route };
      } catch (cause) {
        setError(toUserMessage(cause, "That trade could not be sent. Try again."));
        throw cause;
      } finally {
        setIsBusy(false);
      }
    },
    [adminSigner, readTokenBalance, readWithdrawReserveWei, recordAction, refreshBalance, refreshRecoverability],
  );

  const value = useMemo<AltanaWalletValue>(() => {
    const status: AltanaWalletStatus = !isClient
      ? "loading"
      : !supported
        ? "unsupported"
        : stored
          ? "connected"
          : "no-wallet";

    // The backend already derives "expired" from the clock on read; `now` here
    // just makes the view re-render as an expiry passes rather than sitting on
    // a stale answer until something else re-renders the tree.
    void now;

    return {
      status,
      unsupportedReason: status === "unsupported" ? UNSUPPORTED_REASON : null,
      address: stored?.address ?? null,
      chainId: ALTANA_NETWORK.chainId,
      networkLabel: ALTANA_NETWORK.chain.name,
      // Three states, and "we could not read it" is its own. A failed read
      // must never render as either a reassurance or a warning.
      recoverability:
        recoverabilityQuery.data === undefined
          ? "unknown"
          : recoverabilityQuery.data
            ? "registered"
            : "unregistered",
      recoverabilityError:
        recoverabilityQuery.error instanceof Error
          ? recoverabilityQuery.error.message
          : recoverabilityQuery.error
            ? String(recoverabilityQuery.error)
            : null,
      isCheckingRecoverability: recoverabilityQuery.isFetching,
      refreshRecoverability,
      registrationFeeWei: registrationFeeQuery.data ?? null,
      registerWallet,
      claimEscrowRefund,
      executeAgentPlan,
      balanceWei: balanceQuery.data ?? null,
      balanceError:
        balanceQuery.error instanceof Error
          ? balanceQuery.error.message
          : balanceQuery.error
            ? String(balanceQuery.error)
            : null,
      isReadingBalance: balanceQuery.isFetching,
      refreshBalance,
      sessions: sessionsUnavailable ? [] : sessions,
      liveSessionKeys: Object.keys(liveSessions),
      sessionsUnavailable,
      isBusy,
      error,
      createWallet,
      recoverWallet,
      forgetWallet,
      grantSession,
      revokeSession,
      grantAgentTradeKey,
      revokeAgentTradeKey,
      readTokenBalance,
      quoteBnbPayment,
      payForAgent,
      payForAgentWithBnb,
      readWithdrawReserveWei,
      withdraw,
      payTraderBuilder,
      trade,
    };
  }, [
    balanceQuery.data,
    balanceQuery.error,
    balanceQuery.isFetching,
    createWallet,
    error,
    forgetWallet,
    grantSession,
    grantAgentTradeKey,
    revokeAgentTradeKey,
    isBusy,
    isClient,
    liveSessions,
    now,
    payForAgent,
    payForAgentWithBnb,
    quoteBnbPayment,
    readTokenBalance,
    readWithdrawReserveWei,
    recoverWallet,
    recoverabilityQuery.data,
    recoverabilityQuery.error,
    recoverabilityQuery.isFetching,
    refreshBalance,
    refreshRecoverability,
    registerWallet,
    claimEscrowRefund,
    executeAgentPlan,
    registrationFeeQuery.data,
    revokeSession,
    sessions,
    sessionsUnavailable,
    stored,
    supported,
    withdraw,
    payTraderBuilder,
    trade,
  ]);

  return <AltanaContext.Provider value={value}>{children}</AltanaContext.Provider>;
}

export function useAltanaWallet(): AltanaWalletValue {
  const value = useContext(AltanaContext);
  if (!value) {
    throw new Error("useAltanaWallet must be used inside AltanaWalletProvider.");
  }
  return value;
}
