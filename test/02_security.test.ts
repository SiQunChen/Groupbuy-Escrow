import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import {
  ONE_DAY,
  SAMPLE_EVIDENCE_HASH,
  SAMPLE_SHIPMENT_HASH,
  ZERO_ADDRESS,
  assertBalanceConservation,
  buildCampaignParams,
  deployFixture,
} from "./helpers";

describe("GroupBuyEscrow - Security, Access Control, Reentrancy & Invariants", function () {
  it("Enforces parameter validation at campaign creation (deposit cap <= 50%, arbitrator != organizer, strict timestamps)", async function () {
    const { escrow, usdc, organizer, arbitrator } = await deployFixture();
    const token = await usdc.getAddress();
    const now = await time.latest();

    // depositBps > 5000
    await expect(
      escrow.connect(organizer).createCampaign(
        await buildCampaignParams({ paymentToken: token, arbitrator: arbitrator.address, depositBps: 5001 })
      )
    ).to.be.revertedWithCustomError(escrow, "InvalidParams");

    // arbitrator == organizer
    await expect(
      escrow.connect(organizer).createCampaign(
        await buildCampaignParams({ paymentToken: token, arbitrator: organizer.address })
      )
    ).to.be.revertedWithCustomError(escrow, "InvalidParams");

    // arbitrator == zero address
    await expect(
      escrow.connect(organizer).createCampaign(
        await buildCampaignParams({ paymentToken: token, arbitrator: ZERO_ADDRESS })
      )
    ).to.be.revertedWithCustomError(escrow, "InvalidParams");

    // fallbackBuyerBps > 10000
    await expect(
      escrow.connect(organizer).createCampaign(
        await buildCampaignParams({ paymentToken: token, arbitrator: arbitrator.address, fallbackBuyerBps: 10001 })
      )
    ).to.be.revertedWithCustomError(escrow, "InvalidParams");

    // confirmDeadline <= fundingDeadline
    await expect(
      escrow.connect(organizer).createCampaign(
        await buildCampaignParams({
          paymentToken: token,
          arbitrator: arbitrator.address,
          fundingDeadline: BigInt(now + 10 * ONE_DAY),
          confirmDeadline: BigInt(now + 10 * ONE_DAY),
        })
      )
    ).to.be.revertedWithCustomError(escrow, "InvalidParams");

    // Non-contract EOA passed as paymentToken rejected
    await expect(
      escrow.connect(organizer).createCampaign(
        await buildCampaignParams({
          paymentToken: organizer.address,
          arbitrator: arbitrator.address,
        })
      )
    ).to.be.revertedWithCustomError(escrow, "InvalidParams");

    // uint48 wrap-around exploit via extreme arbitrationPeriod / inspectionPeriod rejected
    const maxUint48 = (1n << 48n) - 1n;
    await expect(
      escrow.connect(organizer).createCampaign(
        await buildCampaignParams({
          paymentToken: token,
          arbitrator: arbitrator.address,
          arbitrationPeriod: maxUint48,
        })
      )
    ).to.be.revertedWithCustomError(escrow, "InvalidParams");

    await expect(
      escrow.connect(organizer).createCampaign(
        await buildCampaignParams({
          paymentToken: token,
          arbitrator: arbitrator.address,
          inspectionPeriod: BigInt(366 * ONE_DAY),
        })
      )
    ).to.be.revertedWithCustomError(escrow, "InvalidParams");
  });

  it("Prevents uint64 totalQuantity silent truncation when maxQuantity == 0 and supports 0% deposit mode", async function () {
    const { escrow, organizer, arbitrator, buyer1, buyer2 } = await deployFixture();
    const maxUint64 = (1n << 64n) - 1n;

    // 1. uint64 overflow check on unlimited campaign (unitPrice = 1 wei)
    const pUnlimited = await buildCampaignParams({
      paymentToken: ZERO_ADDRESS,
      arbitrator: arbitrator.address,
      unitPrice: 1n,
      minQuantity: 1n,
      maxQuantity: 0n,
      depositBps: 0, // 0% deposit: 100% locked as tail
    });
    await escrow.connect(organizer).createCampaign(pUnlimited);
    await escrow.connect(buyer1).joinCampaign(1n, maxUint64, { value: maxUint64 });
    await expect(
      escrow.connect(buyer2).joinCampaign(1n, 1n, { value: 1n })
    ).to.be.reverted; // Arithmetic panic 0x11 instead of silent truncation!

    // 2. 0% deposit mode works cleanly to completion
    await time.increaseTo(BigInt(pUnlimited.fundingDeadline) + 1n);
    await escrow.connect(organizer).confirmCampaign(1n);
    await expect(
      escrow.connect(organizer).withdrawDeposit(1n)
    ).to.be.revertedWithCustomError(escrow, "NothingToWithdraw");
    await escrow.connect(buyer1).confirmReceipt(1n);
    expect(await escrow.claimableBalances(ZERO_ADDRESS, organizer.address)).to.equal(maxUint64);
    await escrow.connect(organizer).withdraw(ZERO_ADDRESS);
    expect(await ethers.provider.getBalance(await escrow.getAddress())).to.equal(0n);
  });

  it("Blocks unauthorized role actions across the entire lifecycle", async function () {
    const { escrow, usdc, organizer, arbitrator, buyer1, buyer2, outsider } = await deployFixture();
    const token = await usdc.getAddress();
    const unitPrice = ethers.parseUnits("50", 6);

    const params = await buildCampaignParams({
      paymentToken: token,
      arbitrator: arbitrator.address,
      unitPrice,
      minQuantity: 1n,
      maxQuantity: 5n,
    });
    await escrow.connect(organizer).createCampaign(params);
    const id = 1n;

    // Organizer and arbitrator cannot join as buyers
    await usdc.faucet(organizer.address, unitPrice);
    await usdc.connect(organizer).approve(await escrow.getAddress(), unitPrice);
    await expect(escrow.connect(organizer).joinCampaign(id, 1n)).to.be.revertedWithCustomError(
      escrow,
      "Unauthorized"
    );

    await usdc.faucet(arbitrator.address, unitPrice);
    await usdc.connect(arbitrator).approve(await escrow.getAddress(), unitPrice);
    await expect(escrow.connect(arbitrator).joinCampaign(id, 1n)).to.be.revertedWithCustomError(
      escrow,
      "Unauthorized"
    );

    // Valid buyer joins
    await usdc.faucet(buyer1.address, unitPrice);
    await usdc.connect(buyer1).approve(await escrow.getAddress(), unitPrice);
    await escrow.connect(buyer1).joinCampaign(id, 1n);

    // Duplicate join rejected
    await expect(escrow.connect(buyer1).joinCampaign(id, 1n)).to.be.revertedWithCustomError(
      escrow,
      "AlreadyJoined"
    );

    await time.increaseTo(BigInt(params.fundingDeadline) + 1n);

    // Non-organizer cannot confirm
    await expect(escrow.connect(buyer1).confirmCampaign(id)).to.be.revertedWithCustomError(
      escrow,
      "Unauthorized"
    );
    await escrow.connect(organizer).confirmCampaign(id);

    // Non-organizer cannot withdrawDeposit or markOrderShipped
    await expect(escrow.connect(outsider).withdrawDeposit(id)).to.be.revertedWithCustomError(
      escrow,
      "Unauthorized"
    );
    await expect(
      escrow.connect(buyer1).markOrderShipped(id, buyer1.address, SAMPLE_SHIPMENT_HASH)
    ).to.be.revertedWithCustomError(escrow, "Unauthorized");

    // Another buyer cannot confirmReceipt on buyer1's order (buyer2 has NONE order)
    await expect(escrow.connect(buyer2).confirmReceipt(id)).to.be.revertedWithCustomError(
      escrow,
      "OrderNotLocked"
    );

    // Delivery expires -> dispute
    await time.increaseTo(BigInt(params.deliveryDeadline) + 1n);
    await escrow.connect(buyer1).openDispute(id, SAMPLE_EVIDENCE_HASH);

    // Non-arbitrator cannot resolveDispute
    await expect(
      escrow.connect(organizer).resolveDispute(id, buyer1.address, 0)
    ).to.be.revertedWithCustomError(escrow, "Unauthorized");
    await expect(
      escrow.connect(buyer1).resolveDispute(id, buyer1.address, 10000)
    ).to.be.revertedWithCustomError(escrow, "Unauthorized");
  });

  it("Prevents illegal state transitions and double withdrawals / refunds", async function () {
    const { escrow, usdc, organizer, arbitrator, buyer1 } = await deployFixture();
    const token = await usdc.getAddress();
    const unitPrice = ethers.parseUnits("100", 6);
    const params = await buildCampaignParams({
      paymentToken: token,
      arbitrator: arbitrator.address,
      unitPrice,
      minQuantity: 1n,
      maxQuantity: 1n,
    });
    await escrow.connect(organizer).createCampaign(params);
    const id = 1n;

    // Cannot withdraw deposit or confirm receipt while FUNDING
    await expect(escrow.connect(organizer).withdrawDeposit(id)).to.be.revertedWithCustomError(
      escrow,
      "InvalidStatus"
    );
    await expect(escrow.connect(buyer1).confirmReceipt(id)).to.be.revertedWithCustomError(
      escrow,
      "InvalidStatus"
    );
    await expect(escrow.connect(buyer1).claimRefund(id)).to.be.revertedWithCustomError(
      escrow,
      "CampaignNotFailed"
    );

    // Join (hits maxQuantity = 1 so early confirm is allowed!)
    await usdc.faucet(buyer1.address, unitPrice);
    await usdc.connect(buyer1).approve(await escrow.getAddress(), unitPrice);
    await escrow.connect(buyer1).joinCampaign(id, 1n);
    await escrow.connect(organizer).confirmCampaign(id);

    // Cannot join after ACTIVE
    await expect(escrow.connect(buyer1).joinCampaign(id, 1n)).to.be.revertedWithCustomError(
      escrow,
      "InvalidStatus"
    );

    // Double withdrawDeposit rejected
    await escrow.connect(organizer).withdrawDeposit(id);
    await expect(escrow.connect(organizer).withdrawDeposit(id)).to.be.revertedWithCustomError(
      escrow,
      "DepositAlreadyWithdrawn"
    );

    // Cannot open dispute before shipment AND before deliveryDeadline
    await expect(
      escrow.connect(buyer1).openDispute(id, SAMPLE_EVIDENCE_HASH)
    ).to.be.revertedWithCustomError(escrow, "DisputeNotAvailable");

    // Confirm receipt twice rejected
    await escrow.connect(buyer1).confirmReceipt(id);
    await expect(escrow.connect(buyer1).confirmReceipt(id)).to.be.revertedWithCustomError(
      escrow,
      "OrderNotLocked"
    );

    // Double withdraw rejected
    await escrow.connect(organizer).withdraw(token);
    await expect(escrow.connect(organizer).withdraw(token)).to.be.revertedWithCustomError(
      escrow,
      "NothingToWithdraw"
    );
  });

  it("Defends against reentrancy attacks on native ETH claimRefund, withdrawDeposit, and withdraw", async function () {
    const { escrow, organizer, arbitrator, buyer1 } = await deployFixture();
    const AttackerFactory = await ethers.getContractFactory("ReentrantAttacker");
    const attacker = await AttackerFactory.deploy(await escrow.getAddress());
    await attacker.waitForDeployment();
    const unitPrice = ethers.parseEther("0.1");

    // 1. Reentrancy attempt on claimRefund
    const p1 = await buildCampaignParams({
      paymentToken: ZERO_ADDRESS,
      arbitrator: arbitrator.address,
      unitPrice,
      minQuantity: 2n,
    });
    await escrow.connect(organizer).createCampaign(p1);
    await attacker.joinETH(1n, 1n, { value: unitPrice });
    await time.increaseTo(BigInt(p1.fundingDeadline) + 1n);

    await attacker.attackRefund(1n);
    expect(await attacker.reenterAttempts()).to.equal(1n);
    expect(await attacker.reenterSucceeded()).to.equal(false);
    expect(await ethers.provider.getBalance(await attacker.getAddress())).to.equal(unitPrice);

    // 2. Reentrancy attempt on withdrawDeposit and withdraw (attacker is organizer)
    const p2 = await buildCampaignParams({
      paymentToken: ZERO_ADDRESS,
      arbitrator: arbitrator.address,
      unitPrice,
      minQuantity: 1n,
      maxQuantity: 1n,
    });
    await attacker.createAndLaunchCampaign(p2);
    await escrow.connect(buyer1).joinCampaign(2n, 1n, { value: unitPrice });
    await attacker.confirmCampaign(2n);

    await attacker.attackDeposit(2n);
    expect(await attacker.reenterAttempts()).to.equal(1n);
    expect(await attacker.reenterSucceeded()).to.equal(false);

    await escrow.connect(buyer1).confirmReceipt(2n);
    await attacker.attackWithdraw();
    expect(await attacker.reenterAttempts()).to.equal(1n);
    expect(await attacker.reenterSucceeded()).to.equal(false);

    // Final escrow balance must be exactly 0
    expect(await ethers.provider.getBalance(await escrow.getAddress())).to.equal(0n);
  });

  it("Pull-payment resists malicious reverting receiver DoS", async function () {
    const { escrow, arbitrator, buyer1 } = await deployFixture();
    const RevFactory = await ethers.getContractFactory("RevertingReceiver");
    const badOrganizer = await RevFactory.deploy(await escrow.getAddress());
    const badBuyer = await RevFactory.deploy(await escrow.getAddress());
    const unitPrice = ethers.parseEther("0.05");

    const params = await buildCampaignParams({
      paymentToken: ZERO_ADDRESS,
      arbitrator: arbitrator.address,
      unitPrice,
      minQuantity: 2n,
      maxQuantity: 2n,
    });
    await badOrganizer.createCampaign(params);
    await escrow.connect(buyer1).joinCampaign(1n, 1n, { value: unitPrice });
    await badBuyer.joinETH(1n, 1n, { value: unitPrice });
    await badOrganizer.confirmCampaign(1n);

    // Buyer1 confirms receipt -> succeeds even though badOrganizer rejects direct ETH!
    await escrow.connect(buyer1).confirmReceipt(1n);
    const expectedTail = (unitPrice * 7000n) / 10000n;
    expect(await escrow.claimableBalances(ZERO_ADDRESS, await badOrganizer.getAddress())).to.equal(
      expectedTail
    );

    // badBuyer opens dispute and arbitrator splits 50/50 -> succeeds despite BOTH parties reverting on ETH!
    await time.increaseTo(BigInt(params.deliveryDeadline) + 1n);
    await badBuyer.openDispute(1n, SAMPLE_EVIDENCE_HASH);
    await escrow.connect(arbitrator).resolveDispute(1n, await badBuyer.getAddress(), 5000);
    const halfTail = expectedTail / 2n;
    expect(await escrow.claimableBalances(ZERO_ADDRESS, await badBuyer.getAddress())).to.equal(halfTail);
    expect(await escrow.claimableBalances(ZERO_ADDRESS, await badOrganizer.getAddress())).to.equal(
      expectedTail + (expectedTail - halfTail)
    );

    // Neither reverting contract can corrupt accounting by failing withdraw
    await expect(badOrganizer.withdrawETH()).to.be.revertedWithCustomError(
      escrow,
      "NativeTransferFailed"
    );
    await expect(badBuyer.withdrawETH()).to.be.revertedWithCustomError(
      escrow,
      "NativeTransferFailed"
    );
    expect(await escrow.claimableBalances(ZERO_ADDRESS, await badBuyer.getAddress())).to.equal(halfTail);
  });

  it("Maintains exact zero-dust balance conservation across odd unit prices and interleaved multi-campaign operations", async function () {
    const { escrow, usdc, organizer, arbitrator, buyer1, buyer2, buyer3, outsider } =
      await deployFixture();
    const token = await usdc.getAddress();
    const accounts = [
      organizer.address,
      arbitrator.address,
      buyer1.address,
      buyer2.address,
      buyer3.address,
      outsider.address,
    ];

    // Intentionally odd prime-like prices and bps to stress integer division rounding
    const priceA = 33_333_333n; // $33.333333
    const priceB = 77_777_777n; // $77.777777

    const pA = await buildCampaignParams({
      paymentToken: token,
      arbitrator: arbitrator.address,
      unitPrice: priceA,
      minQuantity: 2n,
      depositBps: 3333,
      fallbackBuyerBps: 3333,
    });
    const pB = await buildCampaignParams({
      paymentToken: token,
      arbitrator: arbitrator.address,
      unitPrice: priceB,
      minQuantity: 5n, // Will fail
      depositBps: 4999,
      fallbackBuyerBps: 7777,
    });

    await escrow.connect(organizer).createCampaign(pA); // id 1
    await escrow.connect(organizer).createCampaign(pB); // id 2
    const ids = [1n, 2n];

    const escrowAddr = await escrow.getAddress();
    for (const [b, id, price, qty] of [
      [buyer1, 1n, priceA, 1n],
      [buyer2, 1n, priceA, 2n],
      [buyer3, 1n, priceA, 3n],
      [buyer1, 2n, priceB, 1n],
      [buyer2, 2n, priceB, 1n],
    ] as const) {
      await usdc.faucet(b.address, price * qty);
      await usdc.connect(b).approve(escrowAddr, price * qty);
      await escrow.connect(b).joinCampaign(id, qty);
      await assertBalanceConservation(escrow, usdc, token, ids, accounts);
    }

    await time.increaseTo(BigInt(pA.fundingDeadline) + 1n);

    // Campaign 1 succeeds, Campaign 2 fails
    await escrow.connect(organizer).confirmCampaign(1n);
    await assertBalanceConservation(escrow, usdc, token, ids, accounts);

    await escrow.connect(organizer).withdrawDeposit(1n);
    await assertBalanceConservation(escrow, usdc, token, ids, accounts);

    await escrow.connect(buyer1).claimRefund(2n);
    await assertBalanceConservation(escrow, usdc, token, ids, accounts);

    await escrow.connect(buyer1).confirmReceipt(1n);
    await assertBalanceConservation(escrow, usdc, token, ids, accounts);

    await time.increaseTo(BigInt(pA.deliveryDeadline) + 1n);
    await escrow.connect(buyer2).openDispute(1n, SAMPLE_EVIDENCE_HASH);
    await escrow.connect(buyer3).openDispute(1n, SAMPLE_EVIDENCE_HASH);
    await escrow.connect(arbitrator).resolveDispute(1n, buyer2.address, 6667);
    await assertBalanceConservation(escrow, usdc, token, ids, accounts);

    const o3 = await escrow.getOrder(1n, buyer3.address);
    await time.increaseTo(BigInt(o3.disputeDeadline) + 1n);
    await escrow.connect(outsider).executeArbitrationFallback(1n, buyer3.address);
    await assertBalanceConservation(escrow, usdc, token, ids, accounts);

    await escrow.connect(buyer2).claimRefund(2n);
    await escrow.connect(buyer2).withdraw(token);
    await escrow.connect(buyer3).withdraw(token);
    await escrow.connect(organizer).withdraw(token);

    await assertBalanceConservation(escrow, usdc, token, ids, accounts);
    expect(await usdc.balanceOf(escrowAddr)).to.equal(0n);
  });
});
