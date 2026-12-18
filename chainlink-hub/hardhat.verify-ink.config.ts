import baseConfig from "./hardhat.config";

// Verify-only config for Ink via the Blockscout PRO API (Etherscan-compatible).
// The default config sends a single Etherscan key, which routes to the Etherscan V2 API and fails on Ink.
// Usage: npx hardhat --config hardhat.verify-ink.config.ts verify --network ink <ADDRESS>
const config = {
  ...baseConfig,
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
