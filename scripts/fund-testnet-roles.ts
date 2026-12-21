import { ethers, network } from "hardhat";

/**
 * Splits a small amount of testnet ETH from organizer (DEPLOYER_PRIVATE_KEY)
 * to buyer and arbitrator wallets so the user only needs to claim from a faucet once.
 */
async function main() {
  if (
    !process.env.DEPLOYER_PRIVATE_KEY?.trim() ||
    !process.env.BUYER_PRIVATE_KEY?.trim() ||
    !process.env.ARBITRATOR_PRIVATE_KEY?.trim()
  ) {
    throw new Error("Missing testnet keys in .env");
  }

  const [organizer, buyer, arbitrator] = await ethers.getSigners();
  const orgBal = await ethers.provider.getBalance(organizer.address);
  console.log(`Network: ${network.name}`);
  console.log(`Organizer: ${organizer.address} | Balance: ${ethers.formatEther(orgBal)} ETH`);

  const targets = [
    { label: "Buyer", address: buyer.address, minEth: "0.002" },
    { label: "Arbitrator", address: arbitrator.address, minEth: "0.001" },
  ];

  for (const t of targets) {
    const curBal = await ethers.provider.getBalance(t.address);
    const targetWei = ethers.parseEther(t.minEth);
    if (curBal >= targetWei) {
      console.log(`${t.label} (${t.address}) already has ${ethers.formatEther(curBal)} ETH, skipping.`);
      continue;
    }
    const delta = targetWei - curBal;
    const tx = await organizer.sendTransaction({ to: t.address, value: delta });
    await tx.wait();
    console.log(`Funded ${t.label} (${t.address}) with +${ethers.formatEther(delta)} ETH | tx=${tx.hash}`);
  }

  for (const [label, addr] of [
    ["Organizer", organizer.address],
    ["Buyer", buyer.address],
    ["Arbitrator", arbitrator.address],
  ] as const) {
    const bal = await ethers.provider.getBalance(addr);
    console.log(`[READY] ${label}: ${addr} -> ${ethers.formatEther(bal)} ETH`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
