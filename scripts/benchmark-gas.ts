import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import * as fs from "fs";
import * as path from "path";
import {
  ONE_DAY,
  SAMPLE_CONTENT_HASH,
  SAMPLE_EVIDENCE_HASH,
  SAMPLE_SHIPMENT_HASH,
  ZERO_ADDRESS,
  buildCampaignParams,
  deployFixture,
  signPermitForJoin,
} from "../test/helpers";

export interface TxMetric {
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

export interface ScalabilityRow {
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

/**
 * Builds a realistic RLP-encoded EIP-1559 signed transaction payload
 * with high-entropy 65-byte ECDSA signature bytes so L1 calldata / Blob fee
 * estimators do not under-count signature compression cost.
 */
function buildRealisticSignedTxHex(
  chainId: bigint,
  to: string | null,
  data: string,
  value: bigint,
  gasLimit: bigint
): { hex: string; byteLen: number } {
  const tx = ethers.Transaction.from({
    type: 2,
    chainId,
    nonce: 12,
    maxPriorityFeePerGas: 1_000_000n, // 0.001 gwei realistic L2 tip
    maxFeePerGas: 50_000_000n, // 0.05 gwei realistic L2 max fee
    gasLimit,
    to: to ?? undefined,
    value,
    data,
    // Deterministic pseudo-random r, s (high entropy, matching real secp256k1 signatures)
    signature: {
      r: "0x7c5b2f8d91a4e36c0b8f42d5a7e19c3f6b2d8e4a1f5c9b3d7e2a6f8c4b1d9e53",
      s: "0x3a9f1c7e4b2d8f6a5c1e9b3d7f2a4c6e8b1d5f9a3c7e2b6d4f8a1c5e9b3d7f21",
      yParity: 1,
    },
  });
  const hex = tx.serialized;
  return { hex, byteLen: (hex.length - 2) / 2 };
}

function countBytes(dataHex: string): { total: number; zero: number; nonZero: number } {
  const clean = dataHex.startsWith("0x") ? dataHex.slice(2) : dataHex;
  const total = clean.length / 2;
  let zero = 0;
  for (let i = 0; i < clean.length; i += 2) {
    if (clean[i] === "0" && clean[i + 1] === "0") zero++;
  }
  return { total, zero, nonZero: total - zero };
}

async function capture(
  metrics: TxMetric[],
  info: { key: string; label: string; asset: "USDC" | "ETH" | "SHARED"; category: TxMetric["category"]; note?: string },
  txPromise: Promise<any>,
  chainId: bigint
) {
  const tx = await txPromise;
  const rcpt = await tx.wait();
  const dataHex: string = tx.data || "0x";
  const counts = countBytes(dataHex);
  const { hex, byteLen } = buildRealisticSignedTxHex(
    chainId,
    tx.to ?? null,
    dataHex,
    tx.value ?? 0n,
    rcpt.gasUsed
  );
  metrics.push({
    ...info,
    gasUsed: rcpt.gasUsed.toString(),
    calldataBytes: counts.total,
    calldataZeroBytes: counts.zero,
    calldataNonZeroBytes: counts.nonZero,
    serializedTxHex: hex,
    serializedTxBytes: byteLen,
  });
  return rcpt;
}

async function runScalability(n: number): Promise<ScalabilityRow> {
  // Happy path
  const ctx = await deployFixture();
  const token = await ctx.usdc.getAddress();
  const escrowAddr = await ctx.escrow.getAddress();
  const unitPrice = ethers.parseUnits("100", 6);
  const buyers = ctx.signers.slice(2, 2 + n);

  const pHappy = await buildCampaignParams({
    paymentToken: token,
    arbitrator: ctx.arbitrator.address,
    unitPrice,
    minQuantity: BigInt(n),
    maxQuantity: BigInt(n),
    depositBps: 3000,
  });
  const createRcpt = await (await ctx.escrow.connect(ctx.organizer).createCampaign(pHappy)).wait();
  let firstJoin = 0n;
  let lastJoin = 0n;
  for (let i = 0; i < n; i++) {
    await ctx.usdc.faucet(buyers[i].address, unitPrice);
    await ctx.usdc.connect(buyers[i]).approve(escrowAddr, unitPrice);
    const rcpt = await (await ctx.escrow.connect(buyers[i]).joinCampaign(1n, 1n)).wait();
    if (i === 0) firstJoin = rcpt!.gasUsed;
    if (i === n - 1) lastJoin = rcpt!.gasUsed;
  }
  const confirmRcpt = await (await ctx.escrow.connect(ctx.organizer).confirmCampaign(1n)).wait();
  const depositRcpt = await (await ctx.escrow.connect(ctx.organizer).withdrawDeposit(1n)).wait();

  let firstConfirmReceipt = 0n;
  let lastConfirmReceipt = 0n;
  for (let i = 0; i < n; i++) {
    const rcpt = await (await ctx.escrow.connect(buyers[i]).confirmReceipt(1n)).wait();
    if (i === 0) firstConfirmReceipt = rcpt!.gasUsed;
    if (i === n - 1) lastConfirmReceipt = rcpt!.gasUsed;
  }
  const withdrawRcpt = await (await ctx.escrow.connect(ctx.organizer).withdraw(token)).wait();

  // Failed refund + naive push comparison
  const ctx2 = await deployFixture();
  const token2 = await ctx2.usdc.getAddress();
  const escrowAddr2 = await ctx2.escrow.getAddress();
  const buyers2 = ctx2.signers.slice(2, 2 + n);
  const pFail = await buildCampaignParams({
    paymentToken: token2,
    arbitrator: ctx2.arbitrator.address,
    unitPrice,
    minQuantity: BigInt(n + 5),
    maxQuantity: 0n,
  });
  await ctx2.escrow.connect(ctx2.organizer).createCampaign(pFail);

  const PushFactory = await ethers.getContractFactory("NaivePushRefundBaseline");
  const naive = await PushFactory.deploy(token2);
  await naive.waitForDeployment();
  const pushAddr = await naive.getAddress();

  for (let i = 0; i < n; i++) {
    await ctx2.usdc.faucet(buyers2[i].address, unitPrice * 2n);
    await ctx2.usdc.connect(buyers2[i]).approve(escrowAddr2, unitPrice);
    await ctx2.escrow.connect(buyers2[i]).joinCampaign(1n, 1n);

    await ctx2.usdc.connect(buyers2[i]).approve(pushAddr, unitPrice);
    await naive.connect(buyers2[i]).join(unitPrice);
  }

  await time.increaseTo(BigInt(pFail.fundingDeadline) + 1n);
  const rFirst = await (await ctx2.escrow.connect(buyers2[0]).claimRefund(1n)).wait();
  const rLast = await (await ctx2.escrow.connect(buyers2[n - 1]).claimRefund(1n)).wait();
  const pushRcpt = await (await naive.refundAllPush()).wait();

  return {
    n,
    createCampaign: createRcpt!.gasUsed.toString(),
    firstJoin: firstJoin.toString(),
    lastJoin: lastJoin.toString(),
    confirmCampaign: confirmRcpt!.gasUsed.toString(),
    withdrawDeposit: depositRcpt!.gasUsed.toString(),
    firstConfirmReceipt: firstConfirmReceipt.toString(),
    lastConfirmReceipt: lastConfirmReceipt.toString(),
    organizerWithdrawAllTails: withdrawRcpt!.gasUsed.toString(),
    pullFirstRefund: rFirst!.gasUsed.toString(),
    pullLastRefund: rLast!.gasUsed.toString(),
    naivePushAllTxGas: pushRcpt!.gasUsed.toString(),
  };
}

async function main() {
  const metrics: TxMetric[] = [];
  const baseChainId = 8453n; // Used solely for realistic EIP-1559 envelope sizing

  // 1. Deployments
  const signers = await ethers.getSigners();
  const [organizer, arbitrator, buyer1, buyer2, buyer3, buyer4, buyer5, outsider] = signers;

  const MockUSDCFactory = await ethers.getContractFactory("MockUSDC");
  const usdc = await MockUSDCFactory.deploy();
  const usdcDeployTx = usdc.deploymentTransaction()!;
  await capture(
    metrics,
    { key: "deploy_usdc", label: "Deploy MockUSDC (one-time)", asset: "USDC", category: "deploy" },
    Promise.resolve(usdcDeployTx),
    baseChainId
  );

  const EscrowFactory = await ethers.getContractFactory("GroupBuyEscrow");
  const escrow = await EscrowFactory.deploy();
  const escrowDeployTx = escrow.deploymentTransaction()!;
  await capture(
    metrics,
    { key: "deploy_escrow", label: "Deploy GroupBuyEscrow (one-time)", asset: "SHARED", category: "deploy" },
    Promise.resolve(escrowDeployTx),
    baseChainId
  );

  const usdcAddr = await usdc.getAddress();
  const escrowAddr = await escrow.getAddress();
  const unitPriceUsdc = ethers.parseUnits("100", 6);
  const unitPriceEth = ethers.parseEther("0.04");

  // 2. USDC Campaign #1: Normal (cold + steady) + Shipped Timeout + Dispute + Resolve + Fallback
  const pUsdc = await buildCampaignParams({
    paymentToken: usdcAddr,
    arbitrator: arbitrator.address,
    contentHash: SAMPLE_CONTENT_HASH,
    unitPrice: unitPriceUsdc,
    minQuantity: 5n,
    maxQuantity: 10n,
    depositBps: 3000,
    fallbackBuyerBps: 10000,
  });

  await capture(
    metrics,
    { key: "usdc_create", label: "createCampaign (USDC)", asset: "USDC", category: "organizer" },
    escrow.connect(organizer).createCampaign(pUsdc),
    baseChainId
  );

  for (const b of [buyer1, buyer2, buyer3, buyer4, buyer5]) {
    await usdc.faucet(b.address, unitPriceUsdc);
  }

  // Buyer 1: approve + join (cold first write)
  await capture(
    metrics,
    { key: "usdc_approve", label: "MockUSDC.approve", asset: "USDC", category: "buyer" },
    usdc.connect(buyer1).approve(escrowAddr, unitPriceUsdc),
    baseChainId
  );
  await capture(
    metrics,
    { key: "usdc_join_first", label: "joinCampaign (USDC, 1st/cold)", asset: "USDC", category: "buyer", note: "Initializes campaign pool slots (0->non-zero)" },
    escrow.connect(buyer1).joinCampaign(1n, 1n),
    baseChainId
  );

  // Buyer 2: approve + join (steady-state warm)
  await usdc.connect(buyer2).approve(escrowAddr, unitPriceUsdc);
  await capture(
    metrics,
    { key: "usdc_join_steady", label: "joinCampaign (USDC, steady)", asset: "USDC", category: "buyer", note: "Typical participant cost" },
    escrow.connect(buyer2).joinCampaign(1n, 1n),
    baseChainId
  );

  // Buyer 3: EIP-2612 single-tx joinCampaignWithPermit
  const permitDeadline = BigInt((await time.latest()) + ONE_DAY);
  const sig = await signPermitForJoin(usdc, buyer3, escrowAddr, unitPriceUsdc, permitDeadline);
  await capture(
    metrics,
    { key: "usdc_join_permit", label: "joinCampaignWithPermit (USDC, 1-tx)", asset: "USDC", category: "buyer", note: "Replaces approve + join with 1 tx" },
    escrow.connect(buyer3).joinCampaignWithPermit(1n, 1n, permitDeadline, sig.v, sig.r, sig.s),
    baseChainId
  );

  // Buyers 4 & 5 join for dispute & fallback tests
  for (const b of [buyer4, buyer5]) {
    await usdc.connect(b).approve(escrowAddr, unitPriceUsdc);
    await (await escrow.connect(b).joinCampaign(1n, 1n)).wait();
  }

  await time.increaseTo(BigInt(pUsdc.fundingDeadline) + 1n);

  await capture(
    metrics,
    { key: "usdc_confirm", label: "confirmCampaign (USDC)", asset: "USDC", category: "organizer" },
    escrow.connect(organizer).confirmCampaign(1n),
    baseChainId
  );
  await capture(
    metrics,
    { key: "usdc_withdraw_deposit", label: "withdrawDeposit (USDC)", asset: "USDC", category: "organizer" },
    escrow.connect(organizer).withdrawDeposit(1n),
    baseChainId
  );

  // Buyer 1 confirms receipt (cold organizer claimable slot)
  await capture(
    metrics,
    { key: "usdc_confirm_receipt_first", label: "confirmReceipt (USDC, 1st/cold)", asset: "USDC", category: "buyer", note: "Initializes organizer claimable slot" },
    escrow.connect(buyer1).confirmReceipt(1n),
    baseChainId
  );

  // Buyer 2 confirms receipt (steady-state warm slot — typical participant)
  await capture(
    metrics,
    { key: "usdc_confirm_receipt_steady", label: "confirmReceipt (USDC, steady)", asset: "USDC", category: "buyer", note: "Typical participant cost" },
    escrow.connect(buyer2).confirmReceipt(1n),
    baseChainId
  );

  // Mark buyer 3 shipped for timeout settlement
  const shipTime = BigInt(pUsdc.deliveryDeadline) - BigInt(2 * ONE_DAY);
  await time.increaseTo(shipTime);
  await capture(
    metrics,
    { key: "usdc_mark_shipped", label: "markOrderShipped (USDC)", asset: "USDC", category: "organizer" },
    escrow.connect(organizer).markOrderShipped(1n, buyer3.address, SAMPLE_SHIPMENT_HASH),
    baseChainId
  );

  const unlockAt = await escrow.getTimeoutUnlockAt(1n, buyer3.address);
  await time.increaseTo(unlockAt + 1n);
  await capture(
    metrics,
    { key: "usdc_timeout_settle", label: "claimTimeoutSettlement (USDC)", asset: "USDC", category: "organizer", note: "Warm organizer claimable slot" },
    escrow.connect(organizer).claimTimeoutSettlement(1n, buyer3.address),
    baseChainId
  );

  // Dispute & Resolve (buyer 4)
  await capture(
    metrics,
    { key: "usdc_open_dispute", label: "openDispute (USDC)", asset: "USDC", category: "buyer" },
    escrow.connect(buyer4).openDispute(1n, SAMPLE_EVIDENCE_HASH),
    baseChainId
  );
  await capture(
    metrics,
    { key: "usdc_resolve_dispute", label: "resolveDispute (USDC)", asset: "USDC", category: "arbitrator" },
    escrow.connect(arbitrator).resolveDispute(1n, buyer4.address, 5000),
    baseChainId
  );

  // Dispute & Fallback (buyer 5)
  await (await escrow.connect(buyer5).openDispute(1n, SAMPLE_EVIDENCE_HASH)).wait();
  const o5 = await escrow.getOrder(1n, buyer5.address);
  await time.increaseTo(BigInt(o5.disputeDeadline) + 1n);
  await capture(
    metrics,
    { key: "usdc_fallback", label: "executeArbitrationFallback (USDC)", asset: "USDC", category: "any" },
    escrow.connect(outsider).executeArbitrationFallback(1n, buyer5.address),
    baseChainId
  );

  // Pull withdrawals
  await capture(
    metrics,
    { key: "usdc_withdraw_org", label: "withdraw (USDC, organizer)", asset: "USDC", category: "organizer", note: "Pulls all accumulated tails in 1 O(1) tx" },
    escrow.connect(organizer).withdraw(usdcAddr),
    baseChainId
  );
  await capture(
    metrics,
    { key: "usdc_withdraw_buyer", label: "withdraw (USDC, buyer dispute)", asset: "USDC", category: "buyer" },
    escrow.connect(buyer5).withdraw(usdcAddr),
    baseChainId
  );

  // 3. USDC Campaign #2: Failed Refund (first triggers FAILED flag, second is steady-state)
  const pUsdcFail = await buildCampaignParams({
    paymentToken: usdcAddr,
    arbitrator: arbitrator.address,
    unitPrice: unitPriceUsdc,
    minQuantity: 5n,
  });
  await (await escrow.connect(organizer).createCampaign(pUsdcFail)).wait();
  for (const b of [buyer1, buyer2]) {
    await usdc.faucet(b.address, unitPriceUsdc);
    await usdc.connect(b).approve(escrowAddr, unitPriceUsdc);
    await (await escrow.connect(b).joinCampaign(2n, 1n)).wait();
  }
  await time.increaseTo(BigInt(pUsdcFail.fundingDeadline) + 1n);
  await capture(
    metrics,
    { key: "usdc_refund_first", label: "claimRefund (USDC, 1st)", asset: "USDC", category: "buyer", note: "Also latches status = FAILED" },
    escrow.connect(buyer1).claimRefund(2n),
    baseChainId
  );
  await capture(
    metrics,
    { key: "usdc_refund_steady", label: "claimRefund (USDC, steady)", asset: "USDC", category: "buyer" },
    escrow.connect(buyer2).claimRefund(2n),
    baseChainId
  );

  // 4. Native ETH Campaign #3: Happy + Dispute + Fallback
  const pEth = await buildCampaignParams({
    paymentToken: ZERO_ADDRESS,
    arbitrator: arbitrator.address,
    unitPrice: unitPriceEth,
    minQuantity: 2n,
    maxQuantity: 10n,
  });
  await capture(
    metrics,
    { key: "eth_create", label: "createCampaign (ETH)", asset: "ETH", category: "organizer" },
    escrow.connect(organizer).createCampaign(pEth),
    baseChainId
  );
  await capture(
    metrics,
    { key: "eth_join_first", label: "joinCampaign (ETH, 1st/cold)", asset: "ETH", category: "buyer" },
    escrow.connect(buyer1).joinCampaign(3n, 1n, { value: unitPriceEth }),
    baseChainId
  );
  await capture(
    metrics,
    { key: "eth_join_steady", label: "joinCampaign (ETH, steady)", asset: "ETH", category: "buyer" },
    escrow.connect(buyer2).joinCampaign(3n, 1n, { value: unitPriceEth }),
    baseChainId
  );
  await time.increaseTo(BigInt(pEth.fundingDeadline) + 1n);
  await capture(
    metrics,
    { key: "eth_confirm", label: "confirmCampaign (ETH)", asset: "ETH", category: "organizer" },
    escrow.connect(organizer).confirmCampaign(3n),
    baseChainId
  );
  await capture(
    metrics,
    { key: "eth_withdraw_deposit", label: "withdrawDeposit (ETH)", asset: "ETH", category: "organizer" },
    escrow.connect(organizer).withdrawDeposit(3n),
    baseChainId
  );
  await capture(
    metrics,
    { key: "eth_confirm_receipt_first", label: "confirmReceipt (ETH, 1st)", asset: "ETH", category: "buyer" },
    escrow.connect(buyer1).confirmReceipt(3n),
    baseChainId
  );
  await capture(
    metrics,
    { key: "eth_withdraw_org", label: "withdraw (ETH, organizer)", asset: "ETH", category: "organizer" },
    escrow.connect(organizer).withdraw(ZERO_ADDRESS),
    baseChainId
  );
  await time.increaseTo(BigInt(pEth.deliveryDeadline) + 1n);
  await capture(
    metrics,
    { key: "eth_open_dispute", label: "openDispute (ETH)", asset: "ETH", category: "buyer" },
    escrow.connect(buyer2).openDispute(3n, SAMPLE_EVIDENCE_HASH),
    baseChainId
  );
  await capture(
    metrics,
    { key: "eth_resolve_dispute", label: "resolveDispute (ETH)", asset: "ETH", category: "arbitrator" },
    escrow.connect(arbitrator).resolveDispute(3n, buyer2.address, 10000),
    baseChainId
  );
  await capture(
    metrics,
    { key: "eth_withdraw_buyer", label: "withdraw (ETH, buyer dispute)", asset: "ETH", category: "buyer" },
    escrow.connect(buyer2).withdraw(ZERO_ADDRESS),
    baseChainId
  );

  // ETH Failed Campaign #4
  const pEthFail = await buildCampaignParams({
    paymentToken: ZERO_ADDRESS,
    arbitrator: arbitrator.address,
    unitPrice: unitPriceEth,
    minQuantity: 5n,
  });
  await (await escrow.connect(organizer).createCampaign(pEthFail)).wait();
  await (await escrow.connect(buyer1).joinCampaign(4n, 1n, { value: unitPriceEth })).wait();
  await (await escrow.connect(buyer2).joinCampaign(4n, 1n, { value: unitPriceEth })).wait();
  await time.increaseTo(BigInt(pEthFail.fundingDeadline) + 1n);
  await capture(
    metrics,
    { key: "eth_refund_first", label: "claimRefund (ETH, 1st)", asset: "ETH", category: "buyer", note: "Also latches status = FAILED" },
    escrow.connect(buyer1).claimRefund(4n),
    baseChainId
  );
  await capture(
    metrics,
    { key: "eth_refund_steady", label: "claimRefund (ETH, steady)", asset: "ETH", category: "buyer" },
    escrow.connect(buyer2).claimRefund(4n),
    baseChainId
  );

  // 5. Scalability proof (10, 50, 100 participants)
  const scalability: ScalabilityRow[] = [];
  for (const n of [10, 50, 100]) {
    scalability.push(await runScalability(n));
  }

  const outDir = path.join(__dirname, "..", "reports");
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, "gas_benchmark.json");
  const payload = {
    generatedAt: new Date().toISOString(),
    solidityVersion: "0.8.24",
    optimizerRuns: 200,
    viaIR: true,
    evmVersion: "cancun",
    metrics,
    scalability,
  };
  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), "utf8");

  console.log(`Saved gas benchmark to ${outPath}`);
  console.table(
    metrics.map((m) => ({
      Key: m.key,
      Asset: m.asset,
      GasUsed: m.gasUsed,
      CalldataB: m.calldataBytes,
      TxBytes: m.serializedTxBytes,
    }))
  );
  console.log("\nScalability (O(1) vs O(N) Push Loop):");
  console.table(scalability);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
