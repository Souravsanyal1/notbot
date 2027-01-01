import { PrismaClient } from "@prisma/client";
import { parseEnvProviders } from "../src/config.js";
import { parseUsdToMicro } from "../src/lib/money.js";
import { createProviderRegistry } from "../src/providers/index.js";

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
  const prisma = new PrismaClient();

  try {
    if (args.has("list")) {
      const providers = await prisma.provider.findMany({
        select: {
          id: true,
          code: true,
          name: true,
          adapter: true,
          apiUrl: true,
          timeoutMs: true,
          isActive: true,
          apiKeyEncrypted: true,
          lastBalanceMicro: true,
          lastBalanceAt: true,
          _count: { select: { mappings: true, orders: true } },
        },
        orderBy: { createdAt: "asc" },
      });

      console.log(
        JSON.stringify(
          providers.map(({ apiKeyEncrypted, lastBalanceMicro, ...p }) => ({
            ...p,
            hasStoredKey: Boolean(apiKeyEncrypted),
            lastBalanceMicro: lastBalanceMicro?.toString() ?? null,
          })),
          null,
          2,
        ),
      );
      return;
    }

    const code = args.get("code")?.trim();
    if (!code) {
      console.error(
        "Usage:\n" +
          "  tsx scripts/manage-provider.ts --list\n" +
          "  tsx scripts/manage-provider.ts --code <code> --enable\n" +
          "  tsx scripts/manage-provider.ts --code <code> --disable\n" +
          "  PROVIDER_ENCRYPTION_KEY=... tsx scripts/manage-provider.ts --code <code> --check-balance",
      );
      process.exit(1);
    }

    if (args.has("enable") || args.has("disable")) {
      const isActive = args.has("enable");
      const updated = await prisma.provider.update({
        where: { code },
        data: { isActive },
        select: { id: true, code: true, name: true, isActive: true },
      });
      console.log(JSON.stringify(updated, null, 2));
      return;
    }

    if (args.has("check-balance") || args.has("check")) {
      const encKey = process.env.PROVIDER_ENCRYPTION_KEY;
      if (!encKey || !/^[0-9a-fA-F]{64}$/.test(encKey)) {
        console.error("Set PROVIDER_ENCRYPTION_KEY (64 hex chars) to check provider connection and balance.");
        process.exit(1);
      }

      const provider = await prisma.provider.findUnique({ where: { code } });
      if (!provider) {
        console.error(`Provider not found: ${code}`);
        process.exit(1);
      }

      const registry = createProviderRegistry({
        encryptionKey: encKey,
        defaultTimeoutMs: provider.timeoutMs,
        envProviders: parseEnvProviders(process.env.PROVIDERS_JSON),
      });

      const adapter = registry.getAdapterForProvider(provider);
      if (!adapter) {
        console.error(`Provider ${code} has no usable credentials configured.`);
        process.exit(1);
      }

      const balance = await adapter.getBalance();
      const micro = parseUsdToMicro(balance.balance);
      if (micro !== null) {
        await prisma.provider.update({
          where: { id: provider.id },
          data: { lastBalanceMicro: micro, lastBalanceAt: new Date() },
        });
      }

      console.log(
        JSON.stringify(
          {
            code: provider.code,
            adapter: provider.adapter,
            connected: true,
            balance: balance.balance,
            currency: balance.currency,
          },
          null,
          2,
        ),
      );
      return;
    }

    console.error("Specify one of: --list, --enable, --disable, --check-balance");
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
