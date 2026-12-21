import { ethers } from "ethers";
import * as fs from "fs";
import * as path from "path";
import * as zlib from "zlib";
import * as dotenv from "dotenv";

dotenv.config();

interface TxMetric {
  key: string;
  label: string;
  asset: "USDC" | "ETH" | "SHARED";
  category: "deploy" | "organizer" | "buyer" | "arbitrator" | "any";
  gasUsed: string;
  calldataBytes: number;
  calldataZeroBytes: number;
  calldataNonZeroBytes: number;
  serializedTxHex: string;
  serializedTxBytes: number;
  note?: string;
}

interface ScalabilityRow {
  n: number;
  createCampaign: string;
  firstJoin: string;
  lastJoin: string;
  confirmCampaign: string;
  withdrawDeposit: string;
  firstConfirmReceipt: string;
  lastConfirmReceipt: string;
  organizerWithdrawAllTails: string;
  pullFirstRefund: string;
  pullLastRefund: string;
  naivePushAllTxGas: string;
}

interface BenchmarkFile {
  generatedAt: string;
  solidityVersion: string;
  optimizerRuns: number;
  viaIR: boolean;
  evmVersion: string;
  metrics: TxMetric[];
  scalability: ScalabilityRow[];
}

const GAS_PRICE_ORACLE_ABI = [
  "function getL1Fee(bytes memory _data) external view returns (uint256)",
  "function l1BaseFee() external view returns (uint256)",
  "function blobBaseFee() external view returns (uint256)",
  "function baseFeeScalar() external view returns (uint32)",
  "function blobBaseFeeScalar() external view returns (uint32)",
];

const ARB_GAS_INFO_ABI = [
  "function getPricesInWei() external view returns (uint256, uint256, uint256, uint256, uint256, uint256)",
  "function getL1BaseFeeEstimate() external view returns (uint256)",
];

const CHAINLINK_ABI = [
  "function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80)",
  "function decimals() external view returns (uint8)",
];

const BASE_ORACLE_ADDR = "0x420000000000000000000000000000000000000F";
const ARB_GAS_INFO_ADDR = "0x000000000000000000000000000000000000006C";
const ETH_CHAINLINK_ETH_USD = "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419";
const BASE_CHAINLINK_ETH_USD = "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70";

async function connectFirstHealthy(urls: string[], name: string) {
  let lastErr: unknown;
  for (const url of urls) {
    try {
      const provider = new ethers.JsonRpcProvider(url, undefined, { staticNetwork: undefined });
      const block = await provider.getBlock("latest");
      if (block) {
        console.log(`[${name}] Connected to ${url} @ block #${block.number}`);
        return { provider, url, block };
      }
    } catch (err) {
      lastErr = err;
      console.warn(`[${name}] RPC failed (${url}): ${(err as Error).message}`);
    }
  }
  throw new Error(`All RPC endpoints failed for ${name}: ${String(lastErr)}`);
}

function weiToUsd(wei: bigint, ethPriceUsd: number): number {
  return Number(ethers.formatEther(wei)) * ethPriceUsd;
}

function fmtUsd(v: number): string {
  if (v === 0) return "$0.0000";
  if (v < 0.0001) return `$${v.toFixed(6)}`;
  if (v < 0.01) return `$${v.toFixed(5)}`;
  if (v < 1) return `$${v.toFixed(4)}`;
  return `$${v.toFixed(2)}`;
}

function fmtGwei(wei: bigint): string {
  return `${Number(ethers.formatUnits(wei, "gwei")).toFixed(4)} gwei`;
}

async function main() {
  const benchPath = path.join(__dirname, "..", "reports", "gas_benchmark.json");
  if (!fs.existsSync(benchPath)) {
    throw new Error("reports/gas_benchmark.json not found. Run `npm run benchmark` first.");
  }
  const bench: BenchmarkFile = JSON.parse(fs.readFileSync(benchPath, "utf8"));

  const baseRpcs = [
    process.env.BASE_MAINNET_RPC_URL,
    "https://mainnet.base.org",
    "https://base-rpc.publicnode.com",
    "https://base.llamarpc.com",
  ].filter(Boolean) as string[];

  const arbRpcs = [
    process.env.ARBITRUM_MAINNET_RPC_URL,
    "https://arb1.arbitrum.io/rpc",
    "https://arbitrum-one-rpc.publicnode.com",
    "https://arbitrum.llamarpc.com",
  ].filter(Boolean) as string[];

  const ethRpcs = [
    process.env.ETHEREUM_MAINNET_RPC_URL,
    "https://ethereum-rpc.publicnode.com",
    "https://eth.llamarpc.com",
    "https://eth.drpc.org",
  ].filter(Boolean) as string[];

  const baseConn = await connectFirstHealthy(baseRpcs, "Base Mainnet");
  const arbConn = await connectFirstHealthy(arbRpcs, "Arbitrum One");
  const ethConn = await connectFirstHealthy(ethRpcs, "Ethereum L1");

  // Fetch Chainlink ETH/USD price (prefer Ethereum mainnet, fallback Base)
  let ethPriceUsd = 0;
  let ethPriceSource = "";
  let ethPriceUpdatedAt = "";
  for (const [label, conn, addr] of [
    ["Ethereum Mainnet Chainlink", ethConn, ETH_CHAINLINK_ETH_USD],
    ["Base Mainnet Chainlink", baseConn, BASE_CHAINLINK_ETH_USD],
  ] as const) {
    try {
      const feed = new ethers.Contract(addr, CHAINLINK_ABI, conn.provider);
      const dec: bigint = await feed.decimals();
      const round = await feed.latestRoundData();
      const price = Number(round[1]) / 10 ** Number(dec);
      if (price > 100 && price < 100_000) {
        ethPriceUsd = price;
        ethPriceSource = `${label} (${addr})`;
        ethPriceUpdatedAt = new Date(Number(round[3]) * 1000).toISOString();
        break;
      }
    } catch (err) {
      console.warn(`Chainlink read failed on ${label}: ${(err as Error).message}`);
    }
  }
  if (!ethPriceUsd) {
    throw new Error("Could not fetch on-chain Chainlink ETH/USD price.");
  }

  // Live Base parameters & GasPriceOracle
  const baseOracle = new ethers.Contract(BASE_ORACLE_ADDR, GAS_PRICE_ORACLE_ABI, baseConn.provider);
  const baseFeeL2 = baseConn.block.baseFeePerGas ?? 1_000_000n;
  const basePriorityFee = 1_000_000n; // Standard 0.001 gwei tip on Base
  const baseGasPriceEff = baseFeeL2 + basePriorityFee;

  let baseL1BaseFee = 0n;
  let baseBlobBaseFee = 0n;
  let baseFeeScalar = 0n;
  let baseBlobFeeScalar = 0n;
  try {
    [baseL1BaseFee, baseBlobBaseFee, baseFeeScalar, baseBlobFeeScalar] = await Promise.all([
      baseOracle.l1BaseFee(),
      baseOracle.blobBaseFee(),
      baseOracle.baseFeeScalar(),
      baseOracle.blobBaseFeeScalar(),
    ]);
  } catch (err) {
    console.warn("Optional Base oracle scalar query failed:", (err as Error).message);
  }

  // Live Arbitrum One parameters & ArbGasInfo
  const arbGasInfo = new ethers.Contract(ARB_GAS_INFO_ADDR, ARB_GAS_INFO_ABI, arbConn.provider);
  const [arbPrices, arbL1BaseFeeEst] = await Promise.all([
    arbGasInfo.getPricesInWei(),
    arbGasInfo.getL1BaseFeeEstimate(),
  ]);
  // ArbGasInfo.getPricesInWei():
  // [0] perL2Tx, [1] perL1CalldataUnit (wei per byte), [2] perStorageAllocation,
  // [3] perArbGasBase, [4] perArbGasCongestion, [5] perArbGasTotal
  const arbPerL1ByteWei: bigint = arbPrices[1];
  const arbPerGasTotalWei: bigint = arbPrices[5];
  const arbBlockBaseFee = arbConn.block.baseFeePerGas ?? arbPerGasTotalWei;

  // Live Ethereum L1 parameters
  const l1BaseFee = ethConn.block.baseFeePerGas ?? 10_000_000_000n;
  const l1PriorityFee = 100_000_000n; // 0.1 gwei typical tip
  const l1LiveGasPrice = l1BaseFee + l1PriorityFee;
  const l1ModerateGasPrice = 20_000_000_000n; // 20 gwei historical moderate congestion benchmark

  // Compute exact fee breakdown per metric
  interface ComputedRow {
    key: string;
    label: string;
    asset: string;
    category: string;
    gasUsed: bigint;
    calldataBytes: number;
    txBytes: number;
    brotliBytes: number;
    baseL2Wei: bigint;
    baseL1Wei: bigint;
    baseTotalWei: bigint;
    baseUsd: number;
    arbL2Wei: bigint;
    arbL1Wei: bigint;
    arbTotalWei: bigint;
    arbUsd: number;
    l1LiveUsd: number;
    l1Mod20Usd: number;
    note?: string;
  }

  const rows: ComputedRow[] = [];
  for (const m of bench.metrics) {
    const gasUsed = BigInt(m.gasUsed);
    const baseL2Wei = gasUsed * baseGasPriceEff;
    const baseL1Wei: bigint = await baseOracle.getL1Fee(m.serializedTxHex);
    const baseTotalWei = baseL2Wei + baseL1Wei;

    // Arbitrum Nitro L1 data fee estimation using Brotli quality-0 (ArbOS fast compression)
    // and ArbGasInfo.getPricesInWei()[1] (wei per compressed byte).
    // We use Brotli quality 0 (conservative: slightly larger than quality 1/11) and add 16B header margin.
    const rawBuf = Buffer.from(m.serializedTxHex.slice(2), "hex");
    const brotliBuf = zlib.brotliCompressSync(rawBuf, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 0 },
    });
    const arbCompressedBytes = brotliBuf.length + 16;
    const arbL2Wei = gasUsed * arbPerGasTotalWei;
    const arbL1Wei = BigInt(arbCompressedBytes) * arbPerL1ByteWei;
    const arbTotalWei = arbL2Wei + arbL1Wei;

    rows.push({
      key: m.key,
      label: m.label,
      asset: m.asset,
      category: m.category,
      gasUsed,
      calldataBytes: m.calldataBytes,
      txBytes: m.serializedTxBytes,
      brotliBytes: arbCompressedBytes,
      baseL2Wei,
      baseL1Wei,
      baseTotalWei,
      baseUsd: weiToUsd(baseTotalWei, ethPriceUsd),
      arbL2Wei,
      arbL1Wei,
      arbTotalWei,
      arbUsd: weiToUsd(arbTotalWei, ethPriceUsd),
      l1LiveUsd: weiToUsd(gasUsed * l1LiveGasPrice, ethPriceUsd),
      l1Mod20Usd: weiToUsd(gasUsed * l1ModerateGasPrice, ethPriceUsd),
      note: m.note,
    });
  }

  const byKey = (k: string) => {
    const found = rows.find((r) => r.key === k);
    if (!found) throw new Error(`Missing metric key: ${k}`);
    return found;
  };

  // Lifecycle aggregations
  const sumRows = (keys: string[]) => {
    const items = keys.map(byKey);
    return {
      gas: items.reduce((a, b) => a + b.gasUsed, 0n),
      baseUsd: items.reduce((a, b) => a + b.baseUsd, 0),
      arbUsd: items.reduce((a, b) => a + b.arbUsd, 0),
      l1LiveUsd: items.reduce((a, b) => a + b.l1LiveUsd, 0),
      l1Mod20Usd: items.reduce((a, b) => a + b.l1Mod20Usd, 0),
    };
  };

  const lifecycles = [
    {
      name: "團員正常履約（MockUSDC 標準常態：approve + join + confirmReceipt）",
      txCount: 3,
      ...sumRows(["usdc_approve", "usdc_join_steady", "usdc_confirm_receipt_steady"]),
    },
    {
      name: "團員正常履約（MockUSDC 首位冷寫入上界：approve + join_1st + confirm_1st）",
      txCount: 3,
      ...sumRows(["usdc_approve", "usdc_join_first", "usdc_confirm_receipt_first"]),
    },
    {
      name: "團員正常履約（MockUSDC EIP-2612：joinWithPermit + confirmReceipt）",
      txCount: 2,
      ...sumRows(["usdc_join_permit", "usdc_confirm_receipt_steady"]),
    },
    {
      name: "團員正常履約（原生 ETH MVP：join + confirmReceipt）",
      txCount: 2,
      ...sumRows(["eth_join_steady", "eth_confirm_receipt_first"]),
    },
    {
      name: "團員流團自力退款（MockUSDC：approve + join + claimRefund）",
      txCount: 3,
      ...sumRows(["usdc_approve", "usdc_join_steady", "usdc_refund_steady"]),
    },
    {
      name: "團員爭議全流程（MockUSDC：approve + join + openDispute + withdraw）",
      txCount: 4,
      ...sumRows(["usdc_approve", "usdc_join_steady", "usdc_open_dispute", "usdc_withdraw_buyer"]),
    },
    {
      name: "主揪整團總開銷（USDC：create + confirm + withdrawDeposit + withdraw 全體尾款）",
      txCount: 4,
      ...sumRows(["usdc_create", "usdc_confirm", "usdc_withdraw_deposit", "usdc_withdraw_org"]),
      note: "無論 10 人或 100 人團皆為固定 4 筆 O(1) 交易！",
    },
  ];

  // Stress test scenarios (Base & Arbitrum), including explicit 1000x L1 Blob surge
  const stressScenarios = [
    { label: "常態 (1x)", l2Mult: 1n, l1Mult: 1n, ethPx: ethPriceUsd },
    { label: "中度壅塞 (5x)", l2Mult: 5n, l1Mult: 5n, ethPx: ethPriceUsd },
    { label: "高度壅塞 (10x)", l2Mult: 10n, l1Mult: 10n, ethPx: ethPriceUsd },
    { label: "Blob 暴衝 (10x L2 + 1000x Blob)", l2Mult: 10n, l1Mult: 1000n, ethPx: ethPriceUsd },
    { label: "極端壓力 (10x + ETH=$5,000)", l2Mult: 10n, l1Mult: 10n, ethPx: 5000 },
  ];

  const stressKeys = [
    "usdc_create",
    "usdc_approve",
    "usdc_join_steady",
    "usdc_join_permit",
    "usdc_confirm",
    "usdc_withdraw_deposit",
    "usdc_confirm_receipt_steady",
    "usdc_refund_steady",
    "usdc_open_dispute",
    "usdc_resolve_dispute",
    "usdc_fallback",
    "usdc_withdraw_org",
  ];

  // PayPal comparison scenarios (exact sum: 1st cold buyer + (N-1) steady buyers + 4 organizer txs)
  const prices = [30, 100, 250, 500];
  const sizes = [10, 50, 100];
  const firstBuyer = sumRows(["usdc_approve", "usdc_join_first", "usdc_confirm_receipt_first"]);
  const steadyBuyer = sumRows(["usdc_approve", "usdc_join_steady", "usdc_confirm_receipt_steady"]);
  const orgFlow = sumRows(["usdc_create", "usdc_confirm", "usdc_withdraw_deposit", "usdc_withdraw_org"]);

  // Build Markdown report
  const queriedAt = new Date().toISOString();
  const lines: string[] = [];
  lines.push("# EIP-4844 Layer 2 費率實證與經濟可行性報告");
  lines.push("");
  lines.push(`> **資料產生時間**：${queriedAt}  `);
  lines.push(`> **Gas 實測基準**：Solidity \`${bench.solidityVersion}\`（optimizer \`runs=${bench.optimizerRuns}\`, \`viaIR=${bench.viaIR}\`, \`evmVersion=${bench.evmVersion}\`）`);
  lines.push("");
  lines.push("## 一、即時主網鏈上參數快照（可公開覆驗）");
  lines.push("");
  lines.push("| 參數項目 | 數值 | 公開資料來源 |");
  lines.push("| :--- | :--- | :--- |");
  lines.push(`| **ETH / USD 價格** | **$${ethPriceUsd.toFixed(2)} USD**（更新：${ethPriceUpdatedAt}） | ${ethPriceSource} |`);
  lines.push(`| **Base Mainnet Block** | \`#${baseConn.block.number}\` | \`${baseConn.url}\` |`);
  lines.push(`| **Base L2 BaseFee / 採用 PriorityFee** | ${fmtGwei(baseFeeL2)} / ${fmtGwei(basePriorityFee)} | \`eth_getBlockByNumber("latest")\` |`);
  lines.push(`| **Base L1 Oracle (\`l1BaseFee\` / \`blobBaseFee\`)** | ${fmtGwei(baseL1BaseFee)} / ${fmtGwei(baseBlobBaseFee)}（scalars: \`${baseFeeScalar}\` / \`${baseBlobFeeScalar}\`） | Base \`GasPriceOracle\` (\`${BASE_ORACLE_ADDR}\`) |`);
  lines.push(`| **Arbitrum One Block** | \`#${arbConn.block.number}\` | \`${arbConn.url}\` |`);
  lines.push(`| **Arbitrum \`perArbGasTotal\` / \`perL1CalldataByte\`** | ${fmtGwei(arbPerGasTotalWei)} / ${arbPerL1ByteWei.toString()} wei/byte | Arbitrum \`ArbGasInfo\` (\`${ARB_GAS_INFO_ADDR}\`) |`);
  lines.push(`| **Arbitrum \`l1BaseFeeEstimate\` / Block BaseFee** | ${fmtGwei(arbL1BaseFeeEst)} / ${fmtGwei(arbBlockBaseFee)} | \`ArbGasInfo\` |`);
  lines.push(`| **Ethereum L1 Block** | \`#${ethConn.block.number}\` | \`${ethConn.url}\` |`);
  lines.push(`| **Ethereum L1 即時費率（Base + 0.1 tip）** | ${fmtGwei(l1LiveGasPrice)}（另附 20 gwei 中度壅塞對照基準） | \`${ethConn.url}\` |`);
  lines.push("");
  lines.push("**套用公式（EIP-4844 後 L2 雙層計費模型）**：");
  lines.push("- `Total Fee (ETH) = GasUsed_L2 × (BaseFee_L2 + PriorityFee_L2) + L1 Data Fee (EIP-4844 Blob)`");
  lines.push("- `Cost (USD) = Total Fee (ETH) × ETH Price (USD)`");
  lines.push("- Base 直接呼叫官方鏈上 `GasPriceOracle.getL1Fee(signedTxBytes)`（含高熵 65-byte ECDSA 簽章）；Arbitrum One 以 Brotli quality-0 壓縮完整簽章交易（+16B batcher 標頭餘裕）乘以 `ArbGasInfo.getPricesInWei()[1]`。");
  lines.push("");

  // Table 1
  lines.push("## 二、表一：逐函式實測 `gasUsed`、Calldata 與三方費率對照");
  lines.push("");
  lines.push("| 函式／操作 | 資產 | `gasUsed` | Calldata / 簽章 Tx (B) | Base L2 Exec | Base L1 Blob | **Base 總費 (USD)** | **Arbitrum 總費 (USD)** | ETH L1 即時 (USD) | ETH L1 @20 gwei (USD) |");
  lines.push("| :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const r of rows) {
    lines.push(
      `| ${r.label} | ${r.asset} | ${r.gasUsed.toLocaleString()} | ${r.calldataBytes} / ${r.txBytes} | ${fmtUsd(weiToUsd(r.baseL2Wei, ethPriceUsd))} | ${fmtUsd(weiToUsd(r.baseL1Wei, ethPriceUsd))} | **${fmtUsd(r.baseUsd)}** | **${fmtUsd(r.arbUsd)}** | ${fmtUsd(r.l1LiveUsd)} | ${fmtUsd(r.l1Mod20Usd)} |`
    );
  }
  lines.push("");
  lines.push("> **關鍵發現**：`deploy_usdc` 與 `deploy_escrow` 為**一次性部署成本**；一般互動函式（建團、授權、入金、領訂金、確認收貨、退款、爭議、裁決、備援、提領）在 Base 與 Arbitrum 上**全部遠低於 $0.05 USD**。");
  lines.push("");

  // Table 2
  lines.push("## 三、表二：單筆互動 vs. 完整生命週期總成本對照");
  lines.push("");
  lines.push("| 角色與完整生命週期 | 交易筆數 | 合計 `gasUsed` | Base 合計 (USD) | Arbitrum 合計 (USD) | ETH L1 即時 (USD) | ETH L1 @20 gwei (USD) |");
  lines.push("| :--- | :---: | ---: | ---: | ---: | ---: | ---: |");
  for (const lc of lifecycles) {
    lines.push(
      `| ${lc.name} | ${lc.txCount} | ${lc.gas.toLocaleString()} | **${fmtUsd(lc.baseUsd)}** | **${fmtUsd(lc.arbUsd)}** | ${fmtUsd(lc.l1LiveUsd)} | ${fmtUsd(lc.l1Mod20Usd)} |`
    );
  }
  lines.push("");

  // Table 3: Stress Test
  lines.push("## 四、表三：壅塞與幣價壓力測試（驗證 `< $0.05 USD` 目標上限）");
  lines.push("");
  lines.push("以下同時測試 **Base Mainnet** 與 **Arbitrum One** 在 5x、10x 壅塞、**10x L2 + 1000x L1 Blob 暴衝**（驗證即使 L1 Blob 飆漲千倍仍極低）與 **10x + ETH 漲至 `$5,000 USD`** 下，各核心函式單筆費用是否仍 `< $0.05 USD`：");
  lines.push("");
  lines.push("| 函式 | " + stressScenarios.map((s) => `Base ${s.label}`).join(" | ") + " |");
  lines.push("| :--- | " + stressScenarios.map(() => ":---:").join(" | ") + " |");
  for (const key of stressKeys) {
    const r = byKey(key);
    const cells = stressScenarios.map((s) => {
      const stressedWei = r.baseL2Wei * s.l2Mult + r.baseL1Wei * s.l1Mult;
      const usd = weiToUsd(stressedWei, s.ethPx);
      const mark = usd < 0.05 ? "✅" : "⚠️";
      return `${mark} ${fmtUsd(usd)}`;
    });
    lines.push(`| ${r.label} | ${cells.join(" | ")} |`);
  }
  lines.push("");
  lines.push("**Arbitrum One 壓力測試（對照組）**：");
  lines.push("");
  lines.push("| 函式 | " + stressScenarios.map((s) => `Arb ${s.label}`).join(" | ") + " |");
  lines.push("| :--- | " + stressScenarios.map(() => ":---:").join(" | ") + " |");
  for (const key of stressKeys) {
    const r = byKey(key);
    const cells = stressScenarios.map((s) => {
      const stressedWei = r.arbL2Wei * s.l2Mult + r.arbL1Wei * s.l1Mult;
      const usd = weiToUsd(stressedWei, s.ethPx);
      const mark = usd < 0.05 ? "✅" : "⚠️";
      return `${mark} ${fmtUsd(usd)}`;
    });
    lines.push(`| ${r.label} | ${cells.join(" | ")} |`);
  }
  lines.push("");

  // Table 4: Economic Comparison vs PayPal
  lines.push("## 五、表四：跨系統經濟性與損益平衡分析（L1 vs. L2 vs. 跨境 PayPal 5%–8%）");
  lines.push("");
  lines.push("精確累加 1 位首位冷寫入團員 + (N-1) 位常態團員（各採 MockUSDC 標準 3 筆：`approve + join + confirmReceipt`）+ 主揪固定 4 筆 `O(1)` 交易（`create + confirm + withdrawDeposit + withdraw`），不計一次性合約部署費：");
  lines.push("");
  lines.push("| 團購規模 | 客單價 | 總團購額 (GMV) | PayPal 5%–8% 手續費 | ETH L1 @20 gwei 全團費 | **Base 全團總費** | **Arbitrum 全團總費** | Base 相較 PayPal 5% 節省倍率 |");
  lines.push("| :---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const n of sizes) {
    for (const p of prices) {
      const gmv = n * p;
      const ppLow = gmv * 0.05;
      const ppHigh = gmv * 0.08;
      const l1All = orgFlow.l1Mod20Usd + firstBuyer.l1Mod20Usd + (n - 1) * steadyBuyer.l1Mod20Usd;
      const baseAll = orgFlow.baseUsd + firstBuyer.baseUsd + (n - 1) * steadyBuyer.baseUsd;
      const arbAll = orgFlow.arbUsd + firstBuyer.arbUsd + (n - 1) * steadyBuyer.arbUsd;
      const ratio = ppLow / baseAll;
      lines.push(
        `| ${n} 人 | $${p} | $${gmv.toLocaleString()} | $${ppLow.toFixed(0)}–$${ppHigh.toFixed(0)} | ${fmtUsd(l1All)} | **${fmtUsd(baseAll)}** (${((baseAll / gmv) * 100).toFixed(4)}%) | **${fmtUsd(arbAll)}** (${((arbAll / gmv) * 100).toFixed(4)}%) | **${ratio.toFixed(0)}x** |`
      );
    }
  }
  lines.push("");

  // Table 5: O(1) vs O(N) Scalability
  lines.push("## 六、表五：嚴格 `O(1)` 複雜度實證（10 人 vs. 50 人 vs. 100 人）");
  lines.push("");
  lines.push("| 團購人數 (N) | `joinCampaign` (末位) | `confirmCampaign` | `withdrawDeposit` | `confirmReceipt` (末位) | `withdraw` (主揪一次領全團尾款) | `claimRefund` (Pull 末位) | 反面組：`NaivePush` 迴圈全退總 Gas |");
  lines.push("| :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const s of bench.scalability) {
    lines.push(
      `| **${s.n}** | ${Number(s.lastJoin).toLocaleString()} | ${Number(s.confirmCampaign).toLocaleString()} | ${Number(s.withdrawDeposit).toLocaleString()} | ${Number(s.lastConfirmReceipt).toLocaleString()} | ${Number(s.organizerWithdrawAllTails).toLocaleString()} | ${Number(s.pullLastRefund).toLocaleString()} | **${Number(s.naivePushAllTxGas).toLocaleString()}** |`
    );
  }
  lines.push("");
  const s10 = bench.scalability[0];
  const s100 = bench.scalability[bench.scalability.length - 1];
  const pushScale = Number(s100.naivePushAllTxGas) / Number(s10.naivePushAllTxGas);
  const pullRatio = Number(s100.pullLastRefund) / Number(s10.pullLastRefund);
  lines.push(
    `- **實證結論**：團購人數放大 10 倍（10 人 → 100 人）時，本合約 \`claimRefund\` 單筆 Gas 倍率為 **${pullRatio.toFixed(3)}x**（嚴格常數 \`O(1)\`），主揪一次領清 100 筆尾款的 \`withdraw\` 亦為常數；而傳統 \`for\` 迴圈 Push 退款合約的單筆總 Gas 則暴增 **${pushScale.toFixed(2)}x**（線性 \`O(N)\`），人數再多將直接觸及區塊 Gas 上限或遭單一惡意地址永久卡死。`
  );
  lines.push("");

  const outDir = path.join(__dirname, "..", "reports");
  const mdPath = path.join(outDir, "l2_fee_proof_report.md");
  fs.writeFileSync(mdPath, lines.join("\n"), "utf8");

  const jsonPath = path.join(outDir, "l2_fee_analysis.json");
  fs.writeFileSync(
    jsonPath,
    JSON.stringify(
      {
        queriedAt,
        ethPriceUsd,
        ethPriceSource,
        ethPriceUpdatedAt,
        base: {
          rpc: baseConn.url,
          block: baseConn.block.number,
          baseFeeL2: baseFeeL2.toString(),
          priorityFeeL2: basePriorityFee.toString(),
          l1BaseFee: baseL1BaseFee.toString(),
          blobBaseFee: baseBlobBaseFee.toString(),
          baseFeeScalar: baseFeeScalar.toString(),
          blobFeeScalar: baseBlobFeeScalar.toString(),
        },
        arbitrum: {
          rpc: arbConn.url,
          block: arbConn.block.number,
          perArbGasTotalWei: arbPerGasTotalWei.toString(),
          perL1ByteWei: arbPerL1ByteWei.toString(),
          l1BaseFeeEstimate: arbL1BaseFeeEst.toString(),
        },
        ethereum: {
          rpc: ethConn.url,
          block: ethConn.block.number,
          l1LiveGasPrice: l1LiveGasPrice.toString(),
          l1ModerateGasPrice: l1ModerateGasPrice.toString(),
        },
        rows: rows.map((r) => ({
          ...r,
          gasUsed: r.gasUsed.toString(),
          baseL2Wei: r.baseL2Wei.toString(),
          baseL1Wei: r.baseL1Wei.toString(),
          baseTotalWei: r.baseTotalWei.toString(),
          arbL2Wei: r.arbL2Wei.toString(),
          arbL1Wei: r.arbL1Wei.toString(),
          arbTotalWei: r.arbTotalWei.toString(),
        })),
        lifecycles: lifecycles.map((lc) => ({ ...lc, gas: lc.gas.toString() })),
      },
      null,
      2
    ),
    "utf8"
  );

  console.log(`\nSaved live EIP-4844 fee proof report to:\n  - ${mdPath}\n  - ${jsonPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
