import { useCallback, useEffect, useMemo, useState } from "react";
import { ethers } from "ethers";
import escrowAbi from "./contracts/GroupBuyEscrow.abi.json";
import usdcAbi from "./contracts/MockUSDC.abi.json";
import deploymentsRaw from "./contracts/deployments.json";
import feeSummaryRaw from "./contracts/l2_fee_summary.json";

const ZERO_ADDR = ethers.ZeroAddress;
const ONE_DAY = 86400;

const LOCAL_ROLES = [
  { key: "organizer", label: "主揪", full: "主揪 Organizer", index: 0 },
  { key: "buyer1", label: "團員 A", full: "團員 A (Buyer 1)", index: 2 },
  { key: "buyer2", label: "團員 B", full: "團員 B (Buyer 2)", index: 3 },
  { key: "buyer3", label: "團員 C", full: "團員 C (Buyer 3)", index: 4 },
  { key: "arbitrator", label: "仲裁者", full: "仲裁者 Arbitrator", index: 1 },
] as const;

const ORDER_STATUS = [
  { label: "未參與", badge: "badge-neutral" },
  { label: "尾款鎖定", badge: "badge-blue" },
  { label: "已退本金", badge: "badge-rose" },
  { label: "已結清尾款", badge: "badge-green" },
  { label: "爭議凍結", badge: "badge-rose" },
  { label: "仲裁已結", badge: "badge-green" },
] as const;

const TESTNET_CONFIGS: Record<
  string,
  {
    chainId: number;
    name: string;
    explorer: string;
    rpc: string;
    nativeCurrency: { name: string; symbol: string; decimals: number };
  }
> = {
  baseSepolia: {
    chainId: 84532,
    name: "Base Sepolia",
    explorer: "https://sepolia.basescan.org",
    rpc: "https://sepolia.base.org",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  },
  arbitrumSepolia: {
    chainId: 421614,
    name: "Arbitrum Sepolia",
    explorer: "https://sepolia.arbiscan.io",
    rpc: "https://sepolia-rollup.arbitrum.io/rpc",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  },
};

type Mode = "local" | "testnet";
type DrawerTab = "none" | "txs" | "fees";

interface TxLogItem {
  time: string;
  label: string;
  hash: string;
  gasUsed: string;
  explorer?: string;
}

interface CampaignView {
  id: number;
  organizer: string;
  arbitrator: string;
  paymentToken: string;
  unitPrice: bigint;
  minQuantity: bigint;
  maxQuantity: bigint;
  totalQuantity: bigint;
  depositBps: number;
  fallbackBuyerBps: number;
  status: number;
  effectiveStatus: number;
  depositWithdrawn: boolean;
  fundingDeadline: bigint;
  confirmDeadline: bigint;
  deliveryDeadline: bigint;
  inspectionPeriod: bigint;
  arbitrationPeriod: bigint;
  totalDepositPool: bigint;
  totalTailPool: bigint;
  escrowBalance: bigint;
}

interface OrderView {
  buyer: string;
  paidAmount: bigint;
  tailAmount: bigint;
  quantity: bigint;
  shippedAt: bigint;
  disputeDeadline: bigint;
  status: number;
}

const deployments = deploymentsRaw as Record<string, any>;
const feeSummary = feeSummaryRaw as any;

function shortAddr(addr: string) {
  return addr ? `${addr.slice(0, 6)}…${addr.slice(-4)}` : "-";
}

function fmtAmount(val: bigint, isEth: boolean) {
  if (isEth) return `${Number(ethers.formatEther(val)).toFixed(4)} ETH`;
  const n = Number(ethers.formatUnits(val, 6));
  return `${Number.isInteger(n) ? n.toLocaleString() : n.toFixed(2)} mUSDC`;
}

function fmtDate(ts: bigint | number) {
  const n = Number(ts);
  if (!n) return "-";
  return new Date(n * 1000).toLocaleDateString("zh-TW", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
}

export default function App() {
  const [mode, setMode] = useState<Mode>("local");
  const [selectedTestnet, setSelectedTestnet] = useState<"baseSepolia" | "arbitrumSepolia">("baseSepolia");
  const [roleIdx, setRoleIdx] = useState<number>(2); // Start as Buyer A for immediate intuitive demo
  const [localProvider, setLocalProvider] = useState<ethers.JsonRpcProvider | null>(null);
  const [mmAccount, setMmAccount] = useState<string>("");

  const [campaignIds, setCampaignIds] = useState<number[]>([1]);
  const [campaignId, setCampaignId] = useState<number>(1);
  const [campaign, setCampaign] = useState<CampaignView | null>(null);
  const [orders, setOrders] = useState<OrderView[]>([]);
  const [chainNow, setChainNow] = useState<number>(0);
  const [activeAddr, setActiveAddr] = useState<string>("");
  const [myTokenBal, setMyTokenBal] = useState<bigint>(0n);
  const [myClaimable, setMyClaimable] = useState<bigint>(0n);
  const [contractActualBal, setContractActualBal] = useState<bigint>(0n);
  const [totalAccountedBal, setTotalAccountedBal] = useState<bigint>(0n);

  const [arbBuyerBps, setArbBuyerBps] = useState<number>(10000);
  const [testnetArbInput, setTestnetArbInput] = useState<string>("");
  const [showNewModal, setShowNewModal] = useState<boolean>(false);
  const [showExtraWarp, setShowExtraWarp] = useState<boolean>(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>("none");

  const [busy, setBusy] = useState<boolean>(false);
  const [toast, setToast] = useState<{ kind: "ok" | "err" | "info"; text: string } | null>(null);
  const [txLogs, setTxLogs] = useState<TxLogItem[]>([]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), toast.kind === "err" ? 5000 : 3200);
    return () => clearTimeout(t);
  }, [toast]);

  const activeDeployment = useMemo(() => {
    if (mode === "local") return deployments.localhost ?? null;
    const d = deployments[selectedTestnet];
    if (!d) return null;
    return {
      mockUSDC: d.mockUSDC?.address ?? d.mockUSDC,
      groupBuyEscrow: d.groupBuyEscrow?.address ?? d.groupBuyEscrow,
      demoAccounts: d.roles ?? {},
      roles: d.roles ?? {},
    };
  }, [mode, selectedTestnet]);

  const escrowAddress: string = activeDeployment?.groupBuyEscrow ?? "";
  const usdcAddress: string = activeDeployment?.mockUSDC ?? "";

  useEffect(() => {
    if (mode === "testnet" && activeDeployment?.roles?.arbitrator && !testnetArbInput) {
      setTestnetArbInput(activeDeployment.roles.arbitrator);
    }
  }, [mode, activeDeployment, testnetArbInput]);

  useEffect(() => {
    if (mode === "local") {
      setLocalProvider(new ethers.JsonRpcProvider("http://127.0.0.1:8545"));
    }
  }, [mode]);

  const getReadProvider = useCallback(async () => {
    if (mode === "local") {
      return localProvider ?? new ethers.JsonRpcProvider("http://127.0.0.1:8545");
    }
    return new ethers.JsonRpcProvider(TESTNET_CONFIGS[selectedTestnet].rpc);
  }, [mode, localProvider, selectedTestnet]);

  const getSigner = useCallback(async () => {
    if (mode === "local") {
      const p = localProvider ?? new ethers.JsonRpcProvider("http://127.0.0.1:8545");
      return p.getSigner(roleIdx);
    }
    if (!window.ethereum) throw new Error("找不到 MetaMask 錢包擴充功能");
    const bp = new ethers.BrowserProvider(window.ethereum);
    await bp.send("eth_requestAccounts", []);
    const net = await bp.getNetwork();
    const target = TESTNET_CONFIGS[selectedTestnet];
    if (Number(net.chainId) !== target.chainId) {
      throw new Error(`請先切換 MetaMask 至 ${target.name}`);
    }
    return bp.getSigner();
  }, [mode, localProvider, roleIdx, selectedTestnet]);

  const connectWallet = async () => {
    try {
      if (!window.ethereum) throw new Error("請先安裝 MetaMask 錢包");
      const bp = new ethers.BrowserProvider(window.ethereum);
      const accounts: string[] = await bp.send("eth_requestAccounts", []);
      const net = await bp.getNetwork();
      setMmAccount(accounts[0] ?? "");
      const target = TESTNET_CONFIGS[selectedTestnet];
      if (Number(net.chainId) !== target.chainId) {
        const chainHex = "0x" + target.chainId.toString(16);
        try {
          await window.ethereum.request({
            method: "wallet_switchEthereumChain",
            params: [{ chainId: chainHex }],
          });
        } catch (switchErr: any) {
          if (switchErr?.code === 4902) {
            await window.ethereum.request({
              method: "wallet_addEthereumChain",
              params: [
                {
                  chainId: chainHex,
                  chainName: target.name,
                  rpcUrls: [target.rpc],
                  blockExplorerUrls: [target.explorer],
                  nativeCurrency: target.nativeCurrency,
                },
              ],
            });
          }
        }
      }
      setToast({ kind: "ok", text: `已連接錢包 ${shortAddr(accounts[0] ?? "")}` });
    } catch (err) {
      setToast({ kind: "err", text: (err as Error).message });
    }
  };

  const refresh = useCallback(async () => {
    if (!escrowAddress) {
      setCampaign(null);
      return;
    }
    try {
      const provider = await getReadProvider();
      const blk = await provider.getBlock("latest");
      if (blk) setChainNow(blk.timestamp);

      const escrow = new ethers.Contract(escrowAddress, escrowAbi, provider);
      const nextId = Number(await escrow.nextCampaignId());
      const ids: number[] = [];
      for (let i = 1; i < nextId; i++) ids.push(i);
      setCampaignIds(ids.length > 0 ? ids : [1]);

      if (nextId <= 1) {
        setCampaign(null);
        return;
      }
      const currentId = ids.includes(campaignId) ? campaignId : ids[ids.length - 1];
      const raw = await escrow.getCampaign(currentId);
      const eff = Number(await escrow.getEffectiveStatus(currentId));
      const c: CampaignView = {
        id: currentId,
        organizer: raw.organizer,
        arbitrator: raw.arbitrator,
        paymentToken: raw.paymentToken,
        unitPrice: raw.unitPrice,
        minQuantity: raw.minQuantity,
        maxQuantity: raw.maxQuantity,
        totalQuantity: raw.totalQuantity,
        depositBps: Number(raw.depositBps),
        fallbackBuyerBps: Number(raw.fallbackBuyerBps),
        status: Number(raw.status),
        effectiveStatus: eff,
        depositWithdrawn: raw.depositWithdrawn,
        fundingDeadline: raw.fundingDeadline,
        confirmDeadline: raw.confirmDeadline,
        deliveryDeadline: raw.deliveryDeadline,
        inspectionPeriod: raw.inspectionPeriod,
        arbitrationPeriod: raw.arbitrationPeriod,
        totalDepositPool: raw.totalDepositPool,
        totalTailPool: raw.totalTailPool,
        escrowBalance: raw.escrowBalance,
      };
      setCampaign(c);

      const isEth = c.paymentToken === ZERO_ADDR;
      let addr = mmAccount;
      if (mode === "local") {
        const s = await (provider as ethers.JsonRpcProvider).getSigner(roleIdx);
        addr = await s.getAddress();
      }
      setActiveAddr(addr);

      const usdc = new ethers.Contract(usdcAddress, usdcAbi, provider);
      if (addr) {
        setMyClaimable(await escrow.claimableBalances(c.paymentToken, addr));
        setMyTokenBal(isEth ? await provider.getBalance(addr) : await usdc.balanceOf(addr));
      }

      const fromBlock = mode === "local" ? 0 : Math.max(0, (blk?.number ?? 0) - 50000);
      const buyerSet = new Set<string>();
      const allAccountSet = new Set<string>([c.organizer, c.arbitrator]);
      if (mode === "local" && activeDeployment?.demoAccounts) {
        for (const k of ["buyer1", "buyer2", "buyer3", "organizer", "arbitrator"]) {
          if (activeDeployment.demoAccounts[k]) {
            allAccountSet.add(activeDeployment.demoAccounts[k]);
            if (k.startsWith("buyer")) buyerSet.add(activeDeployment.demoAccounts[k]);
          }
        }
      }
      if (addr) allAccountSet.add(addr);

      try {
        const joinEvents = await escrow.queryFilter(escrow.filters.OrderJoined(currentId), fromBlock, "latest");
        for (const ev of joinEvents) {
          const b = (ev as ethers.EventLog).args?.buyer as string | undefined;
          if (b) {
            buyerSet.add(b);
            allAccountSet.add(b);
          }
        }
        const allJoinEvents = await escrow.queryFilter(escrow.filters.OrderJoined(), fromBlock, "latest");
        for (const ev of allJoinEvents) {
          const b = (ev as ethers.EventLog).args?.buyer as string | undefined;
          if (b) allAccountSet.add(b);
        }
      } catch {
        if (addr) buyerSet.add(addr);
      }

      const oList: OrderView[] = [];
      for (const b of buyerSet) {
        const o = await escrow.getOrder(currentId, b);
        if (Number(o.status) !== 0) {
          oList.push({
            buyer: b,
            paidAmount: o.paidAmount,
            tailAmount: o.tailAmount,
            quantity: o.quantity,
            shippedAt: o.shippedAt,
            disputeDeadline: o.disputeDeadline,
            status: Number(o.status),
          });
        }
      }
      // Keep stable order (Buyer A, B, C)
      const orderRank = (addrStr: string) => {
        const lower = addrStr.toLowerCase();
        if (lower === activeDeployment?.demoAccounts?.buyer1?.toLowerCase()) return 0;
        if (lower === activeDeployment?.demoAccounts?.buyer2?.toLowerCase()) return 1;
        if (lower === activeDeployment?.demoAccounts?.buyer3?.toLowerCase()) return 2;
        return 9;
      };
      oList.sort((a, b) => orderRank(a.buyer) - orderRank(b.buyer));
      setOrders(oList);

      let escSum = 0n;
      for (const id of ids) {
        const ci = await escrow.getCampaign(id);
        if (ci.paymentToken.toLowerCase() === c.paymentToken.toLowerCase()) {
          escSum += BigInt(ci.escrowBalance);
          allAccountSet.add(ci.organizer);
        }
      }
      let claimSum = 0n;
      for (const a of allAccountSet) {
        claimSum += BigInt(await escrow.claimableBalances(c.paymentToken, a));
      }
      setTotalAccountedBal(escSum + claimSum);
      setContractActualBal(
        isEth ? await provider.getBalance(escrowAddress) : await usdc.balanceOf(escrowAddress)
      );
    } catch (err) {
      setToast({ kind: "err", text: `讀取失敗：${(err as Error).message}` });
    }
  }, [escrowAddress, usdcAddress, getReadProvider, campaignId, mode, roleIdx, mmAccount, activeDeployment]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const runTx = async (
    label: string,
    fn: (signer: ethers.Signer) => Promise<any>,
    onReceipt?: (rcpt: ethers.TransactionReceipt) => void
  ) => {
    setBusy(true);
    setToast({ kind: "info", text: `執行中：${label}…` });
    try {
      const signer = await getSigner();
      const tx = await fn(signer);
      const rcpt = await tx.wait();
      if (onReceipt && rcpt) onReceipt(rcpt);
      const explorer =
        mode === "testnet"
          ? `${TESTNET_CONFIGS[selectedTestnet].explorer}/tx/${tx.hash}`
          : undefined;
      setTxLogs((prev) => [
        {
          time: new Date().toLocaleTimeString("zh-TW", { hour12: false }),
          label,
          hash: tx.hash,
          gasUsed: rcpt.gasUsed.toString(),
          explorer,
        },
        ...prev.slice(0, 19),
      ]);
      setToast({ kind: "ok", text: `完成：${label}（${Number(rcpt.gasUsed).toLocaleString()} gas）` });
      await refresh();
    } catch (err: any) {
      const msg = err?.shortMessage || err?.reason || err?.message || String(err);
      setToast({ kind: "err", text: `已攔截：${msg}` });
    } finally {
      setBusy(false);
    }
  };

  const warpDays = async (days: number, label: string) => {
    if (mode !== "local") return;
    setBusy(true);
    try {
      const p = localProvider ?? new ethers.JsonRpcProvider("http://127.0.0.1:8545");
      await p.send("evm_increaseTime", [days * ONE_DAY]);
      await p.send("evm_mine", []);
      setToast({ kind: "info", text: `時間已快轉 +${days} 天（${label}）` });
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const createPresetCampaign = async (preset: "happy" | "fail" | "eth") => {
    const p = await getReadProvider();
    const blk = await p.getBlock("latest");
    const now = blk!.timestamp;
    const arbAddr =
      mode === "local" ? activeDeployment?.demoAccounts?.arbitrator : testnetArbInput.trim();
    if (!arbAddr || !ethers.isAddress(arbAddr)) {
      setToast({ kind: "err", text: "請輸入有效的仲裁者地址" });
      return;
    }
    const iface = new ethers.Interface(escrowAbi);
    setShowNewModal(false);
    await runTx(
      preset === "happy" ? "建立正常履約團 (mUSDC)" : preset === "fail" ? "建立流團退款團 (mUSDC)" : "建立原生 ETH 團",
      async (signer) => {
        const signerAddr = await signer.getAddress();
        if (arbAddr.toLowerCase() === signerAddr.toLowerCase()) {
          throw new Error("仲裁者不可與主揪相同");
        }
        const escrow = new ethers.Contract(escrowAddress, escrowAbi, signer);
        const isEth = preset === "eth";
        return escrow.createCampaign({
          paymentToken: isEth ? ZERO_ADDR : usdcAddress,
          arbitrator: arbAddr,
          contentHash: ethers.keccak256(ethers.toUtf8Bytes(`DEMO-${preset}-${now}`)),
          unitPrice: isEth ? ethers.parseEther("0.04") : ethers.parseUnits("100", 6),
          minQuantity: preset === "fail" ? 5n : 2n,
          maxQuantity: 10n,
          depositBps: 3000,
          fallbackBuyerBps: 10000,
          fundingDeadline: BigInt(now + 14 * ONE_DAY),
          confirmDeadline: BigInt(now + 21 * ONE_DAY),
          deliveryDeadline: BigInt(now + 120 * ONE_DAY),
          inspectionPeriod: BigInt(14 * ONE_DAY),
          arbitrationPeriod: BigInt(14 * ONE_DAY),
        });
      },
      (rcpt) => {
        for (const log of rcpt.logs) {
          try {
            const parsed = iface.parseLog(log);
            if (parsed?.name === "CampaignCreated") {
              setCampaignId(Number(parsed.args.campaignId));
              break;
            }
          } catch {}
        }
      }
    );
  };

  // Derived semantics for smart UI
  const isEth = campaign?.paymentToken === ZERO_ADDR;
  const invariantOk = contractActualBal === totalAccountedBal;
  const moqMet = campaign ? campaign.totalQuantity >= campaign.minQuantity : false;
  const soldOut = campaign ? campaign.maxQuantity > 0n && campaign.totalQuantity === campaign.maxQuantity : false;
  const pct =
    campaign && campaign.minQuantity > 0n
      ? Math.min(100, Math.round((Number(campaign.totalQuantity) / Number(campaign.minQuantity)) * 100))
      : 0;

  const isOrganizer = Boolean(campaign && activeAddr && activeAddr.toLowerCase() === campaign.organizer.toLowerCase());
  const isArbitrator = Boolean(campaign && activeAddr && activeAddr.toLowerCase() === campaign.arbitrator.toLowerCase());
  const myOrder = orders.find((o) => o.buyer.toLowerCase() === activeAddr.toLowerCase());

  const pastFunding = Boolean(campaign && chainNow > Number(campaign.fundingDeadline));
  const pastDelivery = Boolean(campaign && chainNow > Number(campaign.deliveryDeadline));
  const hasDisputed = orders.some((o) => o.status === 4);
  const allOrdersSettled =
    campaign && campaign.effectiveStatus === 1 && campaign.depositWithdrawn && orders.length > 0 && orders.every((o) => o.status === 3 || o.status === 5);

  const buyerLabel = (addr: string) => {
    const l = addr.toLowerCase();
    if (l === activeDeployment?.demoAccounts?.buyer1?.toLowerCase()) return { name: "團員 A", tag: "A", cls: "a" };
    if (l === activeDeployment?.demoAccounts?.buyer2?.toLowerCase()) return { name: "團員 B", tag: "B", cls: "b" };
    if (l === activeDeployment?.demoAccounts?.buyer3?.toLowerCase()) return { name: "團員 C", tag: "C", cls: "c" };
    return { name: "團員", tag: addr.slice(2, 3).toUpperCase(), cls: "" };
  };

  // Determine active stepper stage (0..3)
  const stageStates = useMemo(() => {
    if (!campaign) return ["", "", "", ""];
    if (campaign.effectiveStatus === 2) return ["done", "danger", "", ""];
    if (campaign.effectiveStatus === 0) return ["active", "", "", ""];
    if (campaign.effectiveStatus === 1 && !campaign.depositWithdrawn && campaign.totalDepositPool > 0n) {
      return ["done", "active", "", ""];
    }
    if (allOrdersSettled && contractActualBal === 0n) return ["done", "done", "done", "done"];
    if (allOrdersSettled) return ["done", "done", "done", "active"];
    return ["done", "done", "active", ""];
  }, [campaign, allOrdersSettled, contractActualBal]);

  // Contextual single time-warp button recommendation
  const nextWarp = useMemo(() => {
    if (!campaign || mode !== "local") return null;
    const anyExpiredDispute = orders.some((o) => o.status === 4 && chainNow > Number(o.disputeDeadline));
    const anyActiveDispute = orders.some((o) => o.status === 4 && chainNow <= Number(o.disputeDeadline));
    if (campaign.effectiveStatus === 0 && !pastFunding) {
      return { days: 15, label: "過募集截止", btn: "快轉 +15 天" };
    }
    if (campaign.effectiveStatus === 1 && anyActiveDispute && !anyExpiredDispute) {
      return { days: 15, label: "模擬仲裁者逾時", btn: "快轉 +15 天（仲裁逾時）" };
    }
    if (campaign.effectiveStatus === 1 && campaign.depositWithdrawn && !pastDelivery) {
      return { days: 105, label: "過交付期限", btn: "快轉 +105 天（過交付期）" };
    }
    return null;
  }, [campaign, mode, orders, chainNow, pastFunding, pastDelivery]);

  const baseRow = (k: string) => feeSummary?.rows?.find((r: any) => r.key === k);

  return (
    <div className="app-shell">
      {/* Compact Header */}
      <header className="header">
        <div className="brand">
          <div className="brand-mark">GB</div>
          <div>
            <h1 className="brand-title">GroupBuyEscrow 條件式託管</h1>
            <p className="brand-sub">嚴格 O(1) · 雙資產 ERC-20 / ETH · 防死鎖逾時備援</p>
          </div>
        </div>

        <div className="header-controls">
          <div className="segmented">
            <button
              className={`seg-btn ${mode === "local" ? "active" : ""}`}
              onClick={() => setMode("local")}
            >
              本機演示
            </button>
            <button
              className={`seg-btn ${mode === "testnet" ? "active" : ""}`}
              onClick={() => setMode("testnet")}
            >
              L2 測試網
            </button>
          </div>

          {mode === "testnet" && (
            <>
              <select
                className="select"
                value={selectedTestnet}
                onChange={(e) => setSelectedTestnet(e.target.value as any)}
              >
                <option value="baseSepolia">Base Sepolia</option>
                <option value="arbitrumSepolia">Arbitrum Sepolia</option>
              </select>
              <button className="btn btn-primary btn-sm" onClick={connectWallet}>
                {mmAccount ? shortAddr(mmAccount) : "連接 MetaMask"}
              </button>
            </>
          )}

          {escrowAddress && (
            <>
              <select
                className="select"
                value={campaignId}
                onChange={(e) => setCampaignId(Number(e.target.value))}
              >
                {campaignIds.map((id) => (
                  <option key={id} value={id}>
                    團購 #{id}
                  </option>
                ))}
              </select>
              <button className="btn btn-sm" onClick={() => setShowNewModal(true)} disabled={busy}>
                + 新團購
              </button>
            </>
          )}
        </div>
      </header>

      {!escrowAddress && (
        <div className="card">
          <div className="empty-state">
            尚未偵測到此網路的合約部署紀錄，請先執行部署並同步 ABI (`npm run sync:frontend`)。
          </div>
        </div>
      )}

      {campaign && (
        <>
          {/* Campaign Summary Card: Stepper + 3 Clean KPIs */}
          <section className="card">
            <div className="card-title-row">
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <h2 className="card-title">團購 #{campaign.id}</h2>
                <span className="badge badge-neutral">
                  {isEth ? "原生 ETH" : "MockUSDC"}
                </span>
                <span className={`badge ${campaign.effectiveStatus === 0 ? "badge-blue" : campaign.effectiveStatus === 1 ? "badge-green" : "badge-rose"}`}>
                  {campaign.effectiveStatus === 0 ? "募集入金中" : campaign.effectiveStatus === 1 ? "採購與交付中" : "已流團可退款"}
                </span>
              </div>
              <span className={`badge ${invariantOk ? "badge-green" : "badge-rose"} mono`}>
                {invariantOk
                  ? `✓ 總帳守恆 ${fmtAmount(contractActualBal, isEth)}`
                  : `⚠ 帳差 ${fmtAmount(totalAccountedBal, isEth)} / ${fmtAmount(contractActualBal, isEth)}`}
              </span>
            </div>

            <div className="stepper">
              <div className={`step-item ${stageStates[0]}`}>
                <div className="step-num">{stageStates[0] === "done" ? "✓" : "1"}</div>
                <div className="step-text">
                  <strong>募集入金</strong>
                  <span>達標才成團</span>
                </div>
              </div>
              <div className={`step-item ${stageStates[1]}`}>
                <div className="step-num">
                  {stageStates[1] === "done" ? "✓" : stageStates[1] === "danger" ? "!" : "2"}
                </div>
                <div className="step-text">
                  <strong>{campaign.effectiveStatus === 2 ? "流團全額退" : "接單領訂金"}</strong>
                  <span>{campaign.effectiveStatus === 2 ? "自力領回 100%" : `釋放 ${campaign.depositBps / 100}% 訂金`}</span>
                </div>
              </div>
              <div className={`step-item ${stageStates[2]}`}>
                <div className="step-num">{stageStates[2] === "done" ? "✓" : "3"}</div>
                <div className="step-text">
                  <strong>逐筆交付／爭議</strong>
                  <span>鎖住 {100 - campaign.depositBps / 100}% 尾款</span>
                </div>
              </div>
              <div className={`step-item ${stageStates[3]}`}>
                <div className="step-num">{stageStates[3] === "done" ? "✓" : "4"}</div>
                <div className="step-text">
                  <strong>結清歸零</strong>
                  <span>零死鎖終局</span>
                </div>
              </div>
            </div>

            <div className="kpi-grid">
              <div className="kpi-box">
                <div className="kpi-label">
                  <span>成團進度 (MOQ)</span>
                  <span className="mono">{fmtAmount(campaign.unitPrice, isEth)} / 件</span>
                </div>
                <div className="kpi-value num">
                  {campaign.totalQuantity.toString()} / {campaign.minQuantity.toString()} 件
                </div>
                <div className="progress-track">
                  <div className={`progress-fill ${moqMet ? "full" : ""}`} style={{ width: `${pct}%` }} />
                </div>
              </div>

              <div className="kpi-box">
                <div className="kpi-label">
                  <span>合約鎖倉餘額</span>
                  <span>訂金 {campaign.depositBps / 100}% · 備援退買方 {campaign.fallbackBuyerBps / 100}%</span>
                </div>
                <div className="kpi-value mono">{fmtAmount(campaign.escrowBalance, isEth)}</div>
                <div className="kpi-sub">
                  {campaign.depositWithdrawn
                    ? "已釋放採購訂金，其餘尾款按單獨立鎖定"
                    : campaign.effectiveStatus === 2
                    ? "主揪未成團或逾期未接單，開放全額退回"
                    : "資金全數由智慧合約託管保管"}
                </div>
              </div>

              <div className="kpi-box">
                <div className="kpi-label">
                  <span>{mode === "local" ? "鏈上模擬時間" : "關鍵截止日期"}</span>
                  {mode === "local" && (
                    <button
                      className="btn-ghost"
                      style={{ padding: "1px 6px", fontSize: "0.72rem" }}
                      onClick={() => setShowExtraWarp((v) => !v)}
                    >
                      {showExtraWarp ? "收起" : "更多快轉"}
                    </button>
                  )}
                </div>
                <div className="kpi-value mono" style={{ fontSize: "1.18rem" }}>
                  {fmtDate(chainNow || campaign.fundingDeadline)}
                </div>
                <div style={{ marginTop: 8, display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                  {nextWarp && (
                    <button
                      className="btn btn-amber-soft btn-sm"
                      disabled={busy}
                      onClick={() => warpDays(nextWarp.days, nextWarp.label)}
                    >
                      {nextWarp.btn}
                    </button>
                  )}
                  {mode === "local" && showExtraWarp && (
                    <>
                      <button className="btn btn-sm" disabled={busy} onClick={() => warpDays(15, "+15 天")}>
                        +15 天
                      </button>
                      <button className="btn btn-sm" disabled={busy} onClick={() => warpDays(10, "+10 天")}>
                        +10 天
                      </button>
                      <button className="btn btn-sm" disabled={busy} onClick={() => warpDays(105, "+105 天")}>
                        +105 天
                      </button>
                    </>
                  )}
                  {!nextWarp && !showExtraWarp && (
                    <span className="kpi-sub" style={{ margin: 0 }}>
                      交付期限：{fmtDate(campaign.deliveryDeadline)}
                    </span>
                  )}
                </div>
              </div>
            </div>
          </section>

          {/* Role-Smart Workspace Card */}
          <section className="card">
            <div className="workspace-bar">
              {mode === "local" ? (
                <div className="segmented">
                  {LOCAL_ROLES.map((r) => (
                    <button
                      key={r.key}
                      className={`seg-btn ${roleIdx === r.index ? "active" : ""}`}
                      onClick={() => setRoleIdx(r.index)}
                      disabled={busy}
                    >
                      {r.label}
                    </button>
                  ))}
                </div>
              ) : (
                <div style={{ fontSize: "0.84rem", fontWeight: 600 }}>
                  目前身份：{isOrganizer ? "主揪" : isArbitrator ? "仲裁者" : "團員"}{" "}
                  <span className="mono" style={{ color: "var(--muted)", fontWeight: 400 }}>
                    {shortAddr(activeAddr)}
                  </span>
                </div>
              )}

              <div className="wallet-meta">
                <span>
                  錢包 <strong className="mono" style={{ color: "var(--text)" }}>{fmtAmount(myTokenBal, isEth)}</strong>
                </span>
                {myClaimable > 0n && (
                  <button
                    className="btn btn-success btn-sm"
                    disabled={busy}
                    onClick={() =>
                      runTx(`提領待領款項 ${fmtAmount(myClaimable, isEth)}`, async (s) => {
                        const escrow = new ethers.Contract(escrowAddress, escrowAbi, s);
                        return escrow.withdraw(campaign.paymentToken);
                      })
                    }
                  >
                    提領 {fmtAmount(myClaimable, isEth)}
                  </button>
                )}
              </div>
            </div>

            <div className="workspace-grid">
              {/* Left: Context-smart Action Panel */}
              <div className="action-panel">
                {(() => {
                  // 1. Failed campaign refund flow
                  if (campaign.effectiveStatus === 2) {
                    if (myOrder && myOrder.status === 1) {
                      return (
                        <>
                          <h3 className="action-heading">團購未成團，可自力全額退款</h3>
                          <p className="action-desc">
                            不需主揪核准，直接呼叫合約 Pull 退款領回 100% 本金（{fmtAmount(myOrder.paidAmount, isEth)}）。
                          </p>
                          <button
                            className="btn btn-primary btn-lg"
                            disabled={busy}
                            onClick={() =>
                              runTx("流團自力退款", async (s) => {
                                const escrow = new ethers.Contract(escrowAddress, escrowAbi, s);
                                return escrow.claimRefund(campaign.id);
                              })
                            }
                          >
                            領回 100% 本金（{fmtAmount(myOrder.paidAmount, isEth)}）
                          </button>
                        </>
                      );
                    }
                    return (
                      <>
                        <h3 className="action-heading">本團已流團結案</h3>
                        <p className="action-desc">
                          {myOrder?.status === 2
                            ? "您的訂單已完成 100% 全額退款。"
                            : "請切換至尚有鎖倉訂單的團員，即可自力觸發退款。"}
                        </p>
                      </>
                    );
                  }

                  // 2. Organizer view
                  if (isOrganizer) {
                    if (campaign.effectiveStatus === 0) {
                      const canConfirm = moqMet && (pastFunding || soldOut);
                      return (
                        <>
                          <h3 className="action-heading">主揪操作：募集監控</h3>
                          <p className="action-desc">
                            {canConfirm
                              ? `已達標（${campaign.totalQuantity}/${campaign.minQuantity} 件）且募集已結束，可確認成團。`
                              : moqMet
                              ? "已達最低成團門檻，快轉過募集截止日後即可確認成團。"
                              : `等待團員入金達標（目前 ${campaign.totalQuantity}/${campaign.minQuantity} 件）。`}
                          </p>
                          {canConfirm && (
                            <button
                              className="btn btn-primary btn-lg"
                              disabled={busy}
                              onClick={() =>
                                runTx("確認成團", async (s) => {
                                  const escrow = new ethers.Contract(escrowAddress, escrowAbi, s);
                                  return escrow.confirmCampaign(campaign.id);
                                })
                              }
                            >
                              主揪確認成團
                            </button>
                          )}
                        </>
                      );
                    }

                    if (!campaign.depositWithdrawn && campaign.totalDepositPool > 0n) {
                      return (
                        <>
                          <h3 className="action-heading">成團已確認，可提領採購訂金</h3>
                          <p className="action-desc">
                            釋放約定 {campaign.depositBps / 100}% 訂金用於向海外供應商採購；剩餘{" "}
                            {fmtAmount(campaign.totalTailPool, isEth)} 尾款仍強制鎖倉。
                          </p>
                          <button
                            className="btn btn-primary btn-lg"
                            disabled={busy}
                            onClick={() =>
                              runTx(`提領 ${campaign.depositBps / 100}% 採購訂金`, async (s) => {
                                const escrow = new ethers.Contract(escrowAddress, escrowAbi, s);
                                return escrow.withdrawDeposit(campaign.id);
                              })
                            }
                          >
                            提領採購訂金（{fmtAmount(campaign.totalDepositPool, isEth)}）
                          </button>
                        </>
                      );
                    }

                    return (
                      <>
                        <h3 className="action-heading">採購進行中 · 等待個別訂單結算</h3>
                        <p className="action-desc">
                          {myClaimable > 0n
                            ? `您有 ${fmtAmount(myClaimable, isEth)} 已釋放尾款待提領（一次 O(1) 領清全部尾款）。`
                            : "可在右側對個別鎖倉訂單標記出貨，或待買家確認收貨後自動累計至待領餘額。"}
                        </p>
                        {myClaimable > 0n && (
                          <button
                            className="btn btn-success btn-lg"
                            disabled={busy}
                            onClick={() =>
                              runTx("提領累積尾款", async (s) => {
                                const escrow = new ethers.Contract(escrowAddress, escrowAbi, s);
                                return escrow.withdraw(campaign.paymentToken);
                              })
                            }
                          >
                            一次提領全部尾款（{fmtAmount(myClaimable, isEth)}）
                          </button>
                        )}
                      </>
                    );
                  }

                  // 3. Arbitrator view
                  if (isArbitrator) {
                    return (
                      <>
                        <h3 className="action-heading">仲裁者操作</h3>
                        <p className="action-desc">
                          {hasDisputed
                            ? "請選擇尾款分配比例，並於右側爭議訂單點擊「仲裁裁決」。若逾時未裁決，任一方皆可觸發備援規則防死鎖。"
                            : "目前沒有爭議中的訂單，仲裁者平時無權動用任何託管資金。"}
                        </p>
                        {hasDisputed && (
                          <div className="segmented">
                            {[
                              { bps: 10000, label: "全退買方 (100%)" },
                              { bps: 5000, label: "對分 (50 / 50)" },
                              { bps: 0, label: "全付主揪 (0%)" },
                            ].map((opt) => (
                              <button
                                key={opt.bps}
                                className={`seg-btn ${arbBuyerBps === opt.bps ? "active" : ""}`}
                                onClick={() => setArbBuyerBps(opt.bps)}
                              >
                                {opt.label}
                              </button>
                            ))}
                          </div>
                        )}
                      </>
                    );
                  }

                  // 4. Buyer view
                  if (campaign.effectiveStatus === 0) {
                    if (myOrder && myOrder.status === 1) {
                      return (
                        <>
                          <h3 className="action-heading">已完成入金，等待成團</h3>
                          <p className="action-desc">
                            您已存入 {fmtAmount(myOrder.paidAmount, isEth)}（鎖倉尾款 {fmtAmount(myOrder.tailAmount, isEth)}）。若未達標或主揪逾期未接單，可隨時自力全額退回。
                          </p>
                        </>
                      );
                    }
                    const needsFaucet = !isEth && myTokenBal < campaign.unitPrice;
                    return (
                      <>
                        <h3 className="action-heading">參與此團購</h3>
                        <p className="action-desc">
                          單價 {fmtAmount(campaign.unitPrice, isEth)}，達標前 100% 鎖倉於合約。成團僅釋放 {campaign.depositBps / 100}% 訂金，其餘 {100 - campaign.depositBps / 100}% 尾款由您收貨後獨立放行。
                        </p>
                        <div className="action-row">
                          <button
                            className="btn btn-primary btn-lg"
                            disabled={busy || pastFunding}
                            onClick={() =>
                              runTx(isEth ? "團員入金 (ETH)" : "授權並入金 (mUSDC)", async (s) => {
                                const escrow = new ethers.Contract(escrowAddress, escrowAbi, s);
                                if (isEth) {
                                  return escrow.joinCampaign(campaign.id, 1n, { value: campaign.unitPrice });
                                }
                                const usdc = new ethers.Contract(usdcAddress, usdcAbi, s);
                                const appTx = await usdc.approve(escrowAddress, campaign.unitPrice);
                                await appTx.wait();
                                return escrow.joinCampaign(campaign.id, 1n);
                              })
                            }
                          >
                            入金參團（{fmtAmount(campaign.unitPrice, isEth)}）
                          </button>
                          {needsFaucet && (
                            <button
                              className="btn btn-sm"
                              disabled={busy}
                              onClick={() =>
                                runTx("領取測試 mUSDC (+500)", async (s) => {
                                  const usdc = new ethers.Contract(usdcAddress, usdcAbi, s);
                                  return usdc.faucet(await s.getAddress(), ethers.parseUnits("500", 6));
                                })
                              }
                            >
                              領取 500 mUSDC
                            </button>
                          )}
                        </div>
                      </>
                    );
                  }

                  if (myOrder && myOrder.status === 1) {
                    const canDispute = myOrder.shippedAt > 0n || pastDelivery;
                    return (
                      <>
                        <h3 className="action-heading">您的訂單尾款鎖定中</h3>
                        <p className="action-desc">
                          尚有 {fmtAmount(myOrder.tailAmount, isEth)} 鎖在合約中。收貨無誤請放行尾款；若逾交付期未到貨或有瑕疵，可立即凍結本筆尾款進入爭議。
                        </p>
                        <div className="action-row">
                          <button
                            className="btn btn-success btn-lg"
                            disabled={busy}
                            onClick={() =>
                              runTx("確認收貨・釋放尾款", async (s) => {
                                const escrow = new ethers.Contract(escrowAddress, escrowAbi, s);
                                return escrow.confirmReceipt(campaign.id);
                              })
                            }
                          >
                            確認收貨 · 釋放尾款
                          </button>
                          <button
                            className={`btn btn-lg ${canDispute ? "btn-rose-soft" : ""}`}
                            disabled={busy || !canDispute}
                            title={canDispute ? "凍結本筆尾款並進入仲裁" : "需標記出貨或超過交付期限後才可發起爭議"}
                            onClick={() =>
                              runTx("發起爭議・凍結尾款", async (s) => {
                                const escrow = new ethers.Contract(escrowAddress, escrowAbi, s);
                                return escrow.openDispute(
                                  campaign.id,
                                  ethers.keccak256(ethers.toUtf8Bytes("demo-evidence"))
                                );
                              })
                            }
                          >
                            發起爭議凍結
                          </button>
                        </div>
                      </>
                    );
                  }

                  if (myOrder && myOrder.status === 4) {
                    const expired = chainNow > Number(myOrder.disputeDeadline);
                    return (
                      <>
                        <h3 className="action-heading">
                          {expired ? "仲裁者已逾時，可觸發防死鎖備援" : "訂單爭議凍結中"}
                        </h3>
                        <p className="action-desc">
                          {expired
                            ? `超過仲裁期限仍未裁決，任一方皆可觸發建團預設規則，退回 ${campaign.fallbackBuyerBps / 100}% 尾款至您的待領帳戶。`
                            : `仲裁期限：${fmtDate(myOrder.disputeDeadline)}。尾款已安全凍結，等待仲裁者裁決（其他團員不受影響）。`}
                        </p>
                        {expired && (
                          <button
                            className="btn btn-rose-soft btn-lg"
                            disabled={busy}
                            onClick={() =>
                              runTx("觸發逾時備援結算", async (s) => {
                                const escrow = new ethers.Contract(escrowAddress, escrowAbi, s);
                                return escrow.executeArbitrationFallback(campaign.id, myOrder.buyer);
                              })
                            }
                          >
                            觸發逾時備援結算
                          </button>
                        )}
                      </>
                    );
                  }

                  return (
                    <>
                      <h3 className="action-heading">
                        {myOrder ? `訂單狀態：${ORDER_STATUS[myOrder.status].label}` : "未參與本團"}
                      </h3>
                      <p className="action-desc">
                        {myClaimable > 0n
                          ? `您有 ${fmtAmount(myClaimable, isEth)} 可提領，請點右上角「提領」領回錢包。`
                          : "此團購已完成您的所有訂單操作。"}
                      </p>
                    </>
                  );
                })()}
              </div>

              {/* Right: Clean Order List (max 1 contextual button per row!) */}
              <div>
                <div className="card-title-row" style={{ marginBottom: 10 }}>
                  <span className="card-kicker">個別訂單（獨立隔離 · 互不綁架）</span>
                  <span className="card-kicker">{orders.length} 筆</span>
                </div>

                {orders.length === 0 ? (
                  <div className="empty-state">尚無團員入金，點擊左側「入金參團」開始募集。</div>
                ) : (
                  <div className="order-list">
                    {orders.map((o) => {
                      const info = buyerLabel(o.buyer);
                      const st = ORDER_STATUS[o.status];
                      const isMine = o.buyer.toLowerCase() === activeAddr.toLowerCase();
                      const disputeExpired = o.status === 4 && chainNow > Number(o.disputeDeadline);
                      const showShip = isOrganizer && campaign.effectiveStatus === 1 && campaign.depositWithdrawn && o.status === 1 && o.shippedAt === 0n && !pastDelivery;
                      const showResolve = isArbitrator && o.status === 4 && !disputeExpired;
                      const showFallback = disputeExpired;
                      const showTimeoutSettle =
                        isOrganizer &&
                        campaign.effectiveStatus === 1 &&
                        o.status === 1 &&
                        o.shippedAt > 0n &&
                        chainNow > Math.max(Number(campaign.deliveryDeadline), Number(o.shippedAt) + Number(campaign.inspectionPeriod));

                      return (
                        <div
                          key={o.buyer}
                          className={`order-row ${o.status === 4 ? "disputed" : isMine ? "highlight" : ""}`}
                        >
                          <div className="order-left">
                            <div className={`avatar ${info.cls}`}>{info.tag}</div>
                            <div className="order-info">
                              <strong>
                                {info.name}{" "}
                                <span className="mono" style={{ fontWeight: 400, color: "var(--muted)", fontSize: "0.75rem" }}>
                                  {shortAddr(o.buyer)}
                                </span>
                              </strong>
                              <span className="mono">
                                尾款 {fmtAmount(o.tailAmount, isEth)}
                                {o.shippedAt > 0n && o.status === 1 ? " · 已出貨" : ""}
                              </span>
                            </div>
                          </div>

                          <div className="order-right">
                            <span className={`badge ${st.badge}`}>{st.label}</span>
                            {showShip && (
                              <button
                                className="btn btn-sm"
                                disabled={busy}
                                onClick={() =>
                                  runTx(`標記 ${info.name} 已出貨`, async (s) => {
                                    const escrow = new ethers.Contract(escrowAddress, escrowAbi, s);
                                    return escrow.markOrderShipped(
                                      campaign.id,
                                      o.buyer,
                                      ethers.keccak256(ethers.toUtf8Bytes("DHL-DEMO"))
                                    );
                                  })
                                }
                              >
                                標記出貨
                              </button>
                            )}
                            {showTimeoutSettle && (
                              <button
                                className="btn btn-amber-soft btn-sm"
                                disabled={busy}
                                onClick={() =>
                                  runTx(`逾時結算 ${info.name}`, async (s) => {
                                    const escrow = new ethers.Contract(escrowAddress, escrowAbi, s);
                                    return escrow.claimTimeoutSettlement(campaign.id, o.buyer);
                                  })
                                }
                              >
                                逾時結算
                              </button>
                            )}
                            {showResolve && (
                              <button
                                className="btn btn-amber-soft btn-sm"
                                disabled={busy}
                                onClick={() =>
                                  runTx(`裁決 ${info.name} (${arbBuyerBps / 100}%)`, async (s) => {
                                    const escrow = new ethers.Contract(escrowAddress, escrowAbi, s);
                                    return escrow.resolveDispute(campaign.id, o.buyer, arbBuyerBps);
                                  })
                                }
                              >
                                執行裁決
                              </button>
                            )}
                            {showFallback && (
                              <button
                                className="btn btn-rose-soft btn-sm"
                                disabled={busy}
                                onClick={() =>
                                  runTx(`逾時備援結算 ${info.name}`, async (s) => {
                                    const escrow = new ethers.Contract(escrowAddress, escrowAbi, s);
                                    return escrow.executeArbitrationFallback(campaign.id, o.buyer);
                                  })
                                }
                              >
                                逾時備援
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </section>

          {/* Compact Collapsible Bottom Drawer */}
          <section className="card" style={{ padding: "10px 20px" }}>
            <div className="drawer-tabs">
              <div style={{ display: "flex", gap: 6 }}>
                <button
                  className={`tab-btn ${drawerTab === "txs" ? "active" : ""}`}
                  onClick={() => setDrawerTab(drawerTab === "txs" ? "none" : "txs")}
                >
                  交易紀錄 ({txLogs.length})
                </button>
                <button
                  className={`tab-btn ${drawerTab === "fees" ? "active" : ""}`}
                  onClick={() => setDrawerTab(drawerTab === "fees" ? "none" : "fees")}
                >
                  EIP-4844 費率實證摘要
                </button>
              </div>
              <span style={{ fontSize: "0.74rem", color: "var(--muted)" }} className="mono">
                合約：{shortAddr(escrowAddress)}
                {mode === "testnet" && (
                  <>
                    {" · "}
                    <a
                      href={`${TESTNET_CONFIGS[selectedTestnet].explorer}/address/${escrowAddress}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Basescan ↗
                    </a>
                  </>
                )}
              </span>
            </div>

            {drawerTab === "txs" && (
              <div style={{ paddingTop: 12 }}>
                {txLogs.length === 0 ? (
                  <p style={{ color: "var(--muted)", fontSize: "0.82rem", margin: "4px 0 8px" }}>
                    尚無交易紀錄。
                  </p>
                ) : (
                  <table>
                    <thead>
                      <tr>
                        <th>時間</th>
                        <th>操作</th>
                        <th>gasUsed</th>
                        <th>Tx Hash</th>
                      </tr>
                    </thead>
                    <tbody>
                      {txLogs.map((l, i) => (
                        <tr key={l.hash + i}>
                          <td className="mono">{l.time}</td>
                          <td>{l.label}</td>
                          <td className="mono">{Number(l.gasUsed).toLocaleString()}</td>
                          <td className="mono">
                            {l.explorer ? (
                              <a href={l.explorer} target="_blank" rel="noreferrer">
                                {l.hash.slice(0, 12)}…
                              </a>
                            ) : (
                              `${l.hash.slice(0, 12)}…`
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            )}

            {drawerTab === "fees" && feeSummary?.ethPriceUsd && (
              <div style={{ paddingTop: 12 }}>
                <div style={{ fontSize: "0.76rem", color: "var(--muted)", marginBottom: 8 }}>
                  ETH = ${Number(feeSummary.ethPriceUsd).toFixed(2)} USD ｜ Base Block #{feeSummary.base?.block} ｜ Arbitrum Block #{feeSummary.arbitrum?.block}
                </div>
                <table>
                  <thead>
                    <tr>
                      <th>核心函式</th>
                      <th>gasUsed</th>
                      <th>Base (USD)</th>
                      <th>Arbitrum (USD)</th>
                      <th>ETH L1 @20 gwei</th>
                    </tr>
                  </thead>
                  <tbody>
                    {["usdc_create", "usdc_approve", "usdc_join_steady", "usdc_confirm_receipt_steady", "usdc_refund_steady"].map((k) => {
                      const r = baseRow(k);
                      if (!r) return null;
                      return (
                        <tr key={k}>
                          <td>{r.label}</td>
                          <td className="mono">{Number(r.gasUsed).toLocaleString()}</td>
                          <td className="mono" style={{ color: "var(--green)", fontWeight: 600 }}>
                            ${Number(r.baseUsd).toFixed(5)}
                          </td>
                          <td className="mono" style={{ color: "var(--blue)" }}>
                            ${Number(r.arbUsd).toFixed(5)}
                          </td>
                          <td className="mono" style={{ color: "var(--rose)" }}>
                            ${Number(r.l1Mod20Usd).toFixed(2)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}

      {/* New Campaign Modal */}
      {showNewModal && (
        <div className="modal-backdrop" onClick={() => setShowNewModal(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="card-title-row">
              <h3 className="card-title">建立示範團購</h3>
              <button className="btn-ghost" onClick={() => setShowNewModal(false)}>
                ✕
              </button>
            </div>
            {mode === "testnet" && (
              <div style={{ marginBottom: 14 }}>
                <label style={{ fontSize: "0.78rem", color: "var(--muted)", display: "block", marginBottom: 6 }}>
                  指定仲裁者地址（不可與主揪相同）
                </label>
                <input
                  className="input mono"
                  style={{ width: "100%" }}
                  value={testnetArbInput}
                  onChange={(e) => setTestnetArbInput(e.target.value)}
                  placeholder="0x..."
                />
              </div>
            )}
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <button className="btn btn-primary" disabled={busy} onClick={() => createPresetCampaign("happy")}>
                正常履約範本（MockUSDC · 100 mUSDC · MOQ 2）
              </button>
              <button className="btn" disabled={busy} onClick={() => createPresetCampaign("fail")}>
                流團退款範本（MockUSDC · 100 mUSDC · MOQ 5）
              </button>
              <button className="btn" disabled={busy} onClick={() => createPresetCampaign("eth")}>
                原生 ETH 範本（0.04 ETH · MOQ 2）
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Floating Toast */}
      {toast && <div className={`toast-float toast-${toast.kind}`}>{toast.text}</div>}
    </div>
  );
}
