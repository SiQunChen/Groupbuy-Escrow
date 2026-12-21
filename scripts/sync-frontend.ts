import * as fs from "fs";
import * as path from "path";

function main() {
  const root = path.join(__dirname, "..");
  const outDir = path.join(root, "frontend", "src", "contracts");
  fs.mkdirSync(outDir, { recursive: true });

  const escrowArt = JSON.parse(
    fs.readFileSync(
      path.join(root, "artifacts", "contracts", "GroupBuyEscrow.sol", "GroupBuyEscrow.json"),
      "utf8"
    )
  );
  const usdcArt = JSON.parse(
    fs.readFileSync(
      path.join(root, "artifacts", "contracts", "MockUSDC.sol", "MockUSDC.json"),
      "utf8"
    )
  );

  fs.writeFileSync(
    path.join(outDir, "GroupBuyEscrow.abi.json"),
    JSON.stringify(escrowArt.abi, null, 2),
    "utf8"
  );
  fs.writeFileSync(
    path.join(outDir, "MockUSDC.abi.json"),
    JSON.stringify(usdcArt.abi, null, 2),
    "utf8"
  );

  // Sync any available deployment manifests
  const deployments: Record<string, any> = {};
  const depDir = path.join(root, "deployments");
  if (fs.existsSync(depDir)) {
    for (const file of fs.readdirSync(depDir)) {
      if (file.endsWith(".json")) {
        const key = file.replace(".json", "");
        deployments[key] = JSON.parse(fs.readFileSync(path.join(depDir, file), "utf8"));
      }
    }
  }
  fs.writeFileSync(
    path.join(outDir, "deployments.json"),
    JSON.stringify(deployments, null, 2),
    "utf8"
  );

  // Sync latest fee analysis summary if present
  const feeJson = path.join(root, "reports", "l2_fee_analysis.json");
  if (fs.existsSync(feeJson)) {
    fs.copyFileSync(feeJson, path.join(outDir, "l2_fee_summary.json"));
  }

  console.log(`Synced ABIs & deployments to ${outDir}`);
}

main();
