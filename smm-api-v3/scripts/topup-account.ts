import { PrismaClient } from "@prisma/client";
import { formatMicroUsd, parseUsdToMicro } from "../src/lib/money.js";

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
  const accountId = args.get("account-id")?.trim();
  const amountRaw = args.get("amount")?.trim();
  const reference = args.get("reference")?.trim();
  const description = args.get("description")?.trim() ?? "Manual balance top-up";

  if (!accountId || !amountRaw || !reference) {
    console.error("Usage: tsx scripts/topup-account.ts --account-id <id> --amount 50.00 --reference <unique-ref> [--description \"...\"]");
    process.exit(1);
  }

  const amountMicro = parseUsdToMicro(amountRaw);
  if (amountMicro === null || amountMicro <= 0n) {
    console.error("Invalid --amount (must be a positive USD decimal).");
    process.exit(1);
  }

  const idempotencyKey = `topup:${accountId}:${reference}`;
  const prisma = new PrismaClient();
  try {
    const result = await prisma.$transaction(async (tx) => {
      const existing = await tx.ledgerEntry.findUnique({ where: { idempotencyKey } });
      if (existing) {
        return { replayed: true, balanceMicro: existing.balanceAfterMicro, entryId: existing.id };
      }

      const account = await tx.account.update({
        where: { id: accountId },
        data: { balanceMicro: { increment: amountMicro } },
        select: { balanceMicro: true, currency: true },
      });

      const entry = await tx.ledgerEntry.create({
        data: {
          accountId,
          type: "TOPUP",
          amountMicro,
          balanceAfterMicro: account.balanceMicro,
          currency: account.currency,
          idempotencyKey,
          description,
        },
      });

      return { replayed: false, balanceMicro: account.balanceMicro, entryId: entry.id };
    });

    console.log(
      JSON.stringify(
        {
          accountId,
          entryId: result.entryId,
          replayed: result.replayed,
          balance: formatMicroUsd(result.balanceMicro, 2),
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
