import path from "path";
import baseConfig from "../../hardhat.config";

// Verify-only config for Ink via the Blockscout PRO API (Etherscan-compatible).
// Usage: npx hardhat --config scripts/deploy/hardhat.verify-ink.config.ts verify --network ink ...
const config = {
  ...baseConfig,
  // Hardhat roots the project at the config file's folder; point it back at the repo root.
  paths: { ...baseConfig.paths, root: path.resolve(__dirname, "../..") },
  blockscout: { enabled: false },
  etherscan: {
    apiKey: { ink: process.env.BLOCKSCOUT_API_KEY || "" },
    customChains: [
      {
        network: "ink",
        chainId: 57073,
        urls: {
          apiURL: "https://api.blockscout.com/57073/api",
          browserURL: "https://explorer.inkonchain.com",
        },
      },
    ],
  },
};

export default config;
