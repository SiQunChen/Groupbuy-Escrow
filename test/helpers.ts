import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { expect } from "chai";
import type { GroupBuyEscrow, MockUSDC } from "../typechain-types";

export const ONE_DAY = 24 * 60 * 60;
export const ZERO_ADDRESS = ethers.ZeroAddress;
export const SAMPLE_CONTENT_HASH = ethers.keccak256(
  ethers.toUtf8Bytes("Custom Keyboard GB v2 - Specs & Terms IPFS CID placeholder")
);
export const SAMPLE_SHIPMENT_HASH = ethers.keccak256(
  ethers.toUtf8Bytes("DHL Tracking #1234567890")
);
export const SAMPLE_EVIDENCE_HASH = ethers.keccak256(
  ethers.toUtf8Bytes("Unboxing video & dispute evidence SHA256")
);

export type AssetMode = "USDC" | "ETH";

export async function deployFixture() {
  const signers = await ethers.getSigners();
  const [organizer, arbitrator, buyer1, buyer2, buyer3, outsider] = signers;

  const MockUSDCFactory = await ethers.getContractFactory("MockUSDC");
  const usdc = await MockUSDCFactory.deploy();
  await usdc.waitForDeployment();

  const EscrowFactory = await ethers.getContractFactory("GroupBuyEscrow");
  const escrow = await EscrowFactory.deploy();
  await escrow.waitForDeployment();

  return { escrow, usdc, organizer, arbitrator, buyer1, buyer2, buyer3, outsider, signers };
}

export async function buildCampaignParams(
  overrides: Partial<GroupBuyEscrow.CampaignParamsStruct> & { paymentToken: string; arbitrator: string }
): Promise<GroupBuyEscrow.CampaignParamsStruct> {
  const now = await time.latest();
  return {
    paymentToken: overrides.paymentToken,
    arbitrator: overrides.arbitrator,
    contentHash: overrides.contentHash ?? SAMPLE_CONTENT_HASH,
    unitPrice: overrides.unitPrice ?? ethers.parseUnits("100", 6),
    minQuantity: overrides.minQuantity ?? 3n,
    maxQuantity: overrides.maxQuantity ?? 10n,
    depositBps: overrides.depositBps ?? 3000, // 30%
    fallbackBuyerBps: overrides.fallbackBuyerBps ?? 10000, // 100% of remaining tail refunded to buyer
    fundingDeadline: overrides.fundingDeadline ?? BigInt(now + 14 * ONE_DAY),
    confirmDeadline: overrides.confirmDeadline ?? BigInt(now + 21 * ONE_DAY),
    deliveryDeadline: overrides.deliveryDeadline ?? BigInt(now + 120 * ONE_DAY),
    inspectionPeriod: overrides.inspectionPeriod ?? BigInt(14 * ONE_DAY),
    arbitrationPeriod: overrides.arbitrationPeriod ?? BigInt(14 * ONE_DAY),
  };
}

export async function assertBalanceConservation(
  escrow: GroupBuyEscrow,
  usdc: MockUSDC,
  token: string,
  campaignIds: bigint[],
  accounts: string[]
) {
  let accountedEscrow = 0n;
  for (const id of campaignIds) {
    const c = await escrow.getCampaign(id);
    if (c.paymentToken.toLowerCase() === token.toLowerCase()) {
      accountedEscrow += c.escrowBalance;
    }
  }

  let accountedClaimable = 0n;
  for (const acc of accounts) {
    accountedClaimable += await escrow.claimableBalances(token, acc);
  }

  const actualBalance =
    token === ZERO_ADDRESS
      ? await ethers.provider.getBalance(await escrow.getAddress())
      : await usdc.balanceOf(await escrow.getAddress());

  expect(accountedEscrow + accountedClaimable).to.equal(
    actualBalance,
    `Balance conservation invariant broken for token ${token}`
  );
}

export async function signPermitForJoin(
  usdc: MockUSDC,
  buyer: Awaited<ReturnType<typeof ethers.getSigners>>[number],
  spender: string,
  value: bigint,
  deadline: bigint
) {
  const nonce = await usdc.nonces(buyer.address);
  const network = await ethers.provider.getNetwork();
  const domain = {
    name: await usdc.name(),
    version: "1",
    chainId: network.chainId,
    verifyingContract: await usdc.getAddress(),
  };
  const types = {
    Permit: [
      { name: "owner", type: "address" },
      { name: "spender", type: "address" },
      { name: "value", type: "uint256" },
      { name: "nonce", type: "uint256" },
      { name: "deadline", type: "uint256" },
    ],
  };
  const message = {
    owner: buyer.address,
    spender,
    value,
    nonce,
    deadline,
  };
  const signature = await buyer.signTypedData(domain, types, message);
  return ethers.Signature.from(signature);
}
