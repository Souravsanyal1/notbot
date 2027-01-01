import { generateApiKey, hashApiKey } from "../src/lib/crypto.js";

const pepper = process.env.API_KEY_PEPPER;
if (!pepper || pepper.length < 16) {
  console.error("Set API_KEY_PEPPER (>= 16 chars) before running this script.");
  process.exit(1);
}

const { rawKey, keyPrefix } = generateApiKey();
const keyHash = hashApiKey(rawKey, pepper);

console.log(JSON.stringify({ rawKey, keyPrefix, keyHash }, null, 2));
