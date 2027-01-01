import { PrismaClient } from "@prisma/client";
import { parseUsdToMicro, formatMicroUsd } from "../src/lib/money.js";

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
  const args = parseArgs(process.argv.slice(2));
  const email = args.get("email")?.trim().toLowerCase();
  const name = args.get("name")?.trim();
  const currency = (args.get("currency") ?? "USD").trim().toUpperCase();
  const initialBalanceRaw = args.get("initial-balance") ?? "0";

  if (!email || !name) {
    console.error("Usage: tsx scripts/create-account.ts --email user@example.com --name \"Reseller Name\" [--currency USD] [--initial-balance 0.00]");
    process.exit(1);
  }

  const initialMicro = parseUsdToMicro(initialBalanceRaw);
  if (initialMicro === null || initialMicro < 0n) {
    console.error("Invalid --initial-balance value.");
    process.exit(1);
  }

  const prisma = new PrismaClient();
  try {
    const account = await prisma.$transaction(async (tx) => {
      const created = await tx.account.create({
        data: { email, name, currency, balanceMicro: initialMicro, isActive: true },
      });
      if (initialMicro > 0n) {
        await tx.ledgerEntry.create({
          data: {
            accountId: created.id,
            type: "TOPUP",
            amountMicro: initialMicro,
            balanceAfterMicro: initialMicro,
            currency,
            idempotencyKey: `account:${created.id}:initial-topup`,
            description: "Initial account funding",
          },
        });
      }
      return created;
    });

    console.log(
      JSON.stringify(
        {
          id: account.id,
          email: account.email,
          name: account.name,
          currency: account.currency,
          balance: formatMicroUsd(account.balanceMicro, 2),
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
