import { PrismaClient } from "@prisma/client";
import { generateApiKey, hashApiKey } from "../src/lib/crypto.js";

function parseArgs(argv: string[]): Map<string, string> {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true";
      args.set(key, val);
    }
  }
  return args;
}

async function main(): Promise<void> {
  const pepper = process.env.API_KEY_PEPPER;
  if (!pepper || pepper.length < 16) {
    console.error("Set API_KEY_PEPPER (>= 16 chars) before running this script.");
    process.exit(1);
  }

  const args = parseArgs(process.argv.slice(2));
  const accountId = args.get("account-id")?.trim();
  const label = args.get("label")?.trim() ?? "default";
  const expiresDaysRaw = args.get("expires-days");

  if (!accountId) {
    console.error("Usage: tsx scripts/register-api-key.ts --account-id <id> [--label primary] [--expires-days 365]");
    process.exit(1);
  }

  const expiresAt = expiresDaysRaw
    ? new Date(Date.now() + Number(expiresDaysRaw) * 86_400_000)
    : null;

  const { rawKey, keyPrefix } = generateApiKey();
  const keyHash = hashApiKey(rawKey, pepper);

  const prisma = new PrismaClient();
  try {
    const record = await prisma.apiKey.create({
      data: { accountId, label, keyHash, keyPrefix, isActive: true, expiresAt },
    });

    console.log(
      JSON.stringify(
        {
          id: record.id,
          accountId: record.accountId,
          label: record.label,
          keyPrefix: record.keyPrefix,
          apiKey: rawKey,
          warning: "Store apiKey securely now; it is hashed in PostgreSQL and cannot be retrieved again.",
        },
        null,
        2,
      ),
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
