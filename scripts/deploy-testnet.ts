import { ethers, network, run } from "hardhat";
import * as fs from "fs";
import * as path from "path";

async function main() {
  if (!process.env.DEPLOYER_PRIVATE_KEY?.trim()) {
    throw new Error(
      `No DEPLOYER_PRIVATE_KEY configured for network '${network.name}'. Please copy .env.example to .env and set DEPLOYER_PRIVATE_KEY (dedicated testnet wallet only!).`
    );
  }
  const [deployer] = await ethers.getSigners();
  if (!deployer) {
    throw new Error(
      `No signer configured for network '${network.name}'. Please copy .env.example to .env and set DEPLOYER_PRIVATE_KEY (testnet wallet only!).`
    );
  }

  const balance = await ethers.provider.getBalance(deployer.address);
  console.log(`Deploying to ${network.name} (chainId=${network.config.chainId})`);
  console.log(`Deployer: ${deployer.address} | Balance: ${ethers.formatEther(balance)} ETH`);
  if (balance === 0n) {
    throw new Error(`Deployer ${deployer.address} has 0 ETH on ${network.name}. Fund it via a free faucet first.`);
  }

  const MockUSDCFactory = await ethers.getContractFactory("MockUSDC");
  const usdc = await MockUSDCFactory.deploy();
  const usdcDeployTx = usdc.deploymentTransaction()!;
  await usdc.waitForDeployment();
  const usdcAddr = await usdc.getAddress();
  const usdcRcpt = await usdcDeployTx.wait();
  const usdcRawRcpt = await ethers.provider.send("eth_getTransactionReceipt", [usdcDeployTx.hash]);
  console.log(`MockUSDC deployed at: ${usdcAddr} (tx: ${usdcDeployTx.hash})`);

  const EscrowFactory = await ethers.getContractFactory("GroupBuyEscrow");
  const escrow = await EscrowFactory.deploy();
  const escrowDeployTx = escrow.deploymentTransaction()!;
  await escrow.waitForDeployment();
  const escrowAddr = await escrow.getAddress();
  const escrowRcpt = await escrowDeployTx.wait();
  const escrowRawRcpt = await ethers.provider.send("eth_getTransactionReceipt", [escrowDeployTx.hash]);
  console.log(`GroupBuyEscrow deployed at: ${escrowAddr} (tx: ${escrowDeployTx.hash})`);

  const explorerBase =
    network.name === "baseSepolia"
      ? "https://sepolia.basescan.org"
      : network.name === "arbitrumSepolia"
      ? "https://sepolia.arbiscan.io"
      : network.name === "sepolia"
      ? "https://sepolia.etherscan.io"
      : "";

  const signers = await ethers.getSigners();
  const info = {
    network: network.name,
    chainId: network.config.chainId,
    deployedAt: new Date().toISOString(),
    deployer: deployer.address,
    roles: {
      organizer: deployer.address,
      buyer: signers[1]?.address ?? null,
      arbitrator: signers[2]?.address ?? null,
    },
    mockUSDC: {
      address: usdcAddr,
      txHash: usdcDeployTx.hash,
      gasUsed: usdcRcpt?.gasUsed.toString(),
      l1Fee: usdcRawRcpt?.l1Fee ? BigInt(usdcRawRcpt.l1Fee).toString() : null,
      l1GasUsed: usdcRawRcpt?.l1GasUsed ? BigInt(usdcRawRcpt.l1GasUsed).toString() : null,
      explorerUrl: explorerBase ? `${explorerBase}/address/${usdcAddr}` : null,
    },
    groupBuyEscrow: {
      address: escrowAddr,
      txHash: escrowDeployTx.hash,
      gasUsed: escrowRcpt?.gasUsed.toString(),
      l1Fee: escrowRawRcpt?.l1Fee ? BigInt(escrowRawRcpt.l1Fee).toString() : null,
      l1GasUsed: escrowRawRcpt?.l1GasUsed ? BigInt(escrowRawRcpt.l1GasUsed).toString() : null,
      explorerUrl: explorerBase ? `${explorerBase}/address/${escrowAddr}` : null,
    },
  };

  const outDir = path.join(__dirname, "..", "deployments");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, `${network.name}.json`), JSON.stringify(info, null, 2), "utf8");

  // Optional auto-verification if explorer API key is configured
  const hasApiKey = Boolean(
    process.env.BASESCAN_API_KEY || process.env.ARBISCAN_API_KEY || process.env.ETHERSCAN_API_KEY
  );
  if (hasApiKey && explorerBase) {
    console.log("Waiting 15s for explorer indexing before verification...");
    await new Promise((r) => setTimeout(r, 15000));
    for (const addr of [usdcAddr, escrowAddr]) {
      try {
        await run("verify:verify", { address: addr, constructorArguments: [] });
        console.log(`Verified ${addr}`);
      } catch (err) {
        console.warn(`Verify skipped/failed for ${addr}: ${(err as Error).message}`);
      }
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
