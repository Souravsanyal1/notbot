import { PrismaClient } from "@prisma/client";
import { parseEnvProviders } from "../src/config.js";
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

/**
 * Explicit opt-in real provider integration test.
 * Never places a real order unless `--confirm-real-order` is explicitly passed.
 */
async function main(): Promise<void> {
  const encKey = process.env.PROVIDER_ENCRYPTION_KEY;
  if (!encKey || !/^[0-9a-fA-F]{64}$/.test(encKey)) {
    console.error("Set PROVIDER_ENCRYPTION_KEY (64 hex chars) before running this script.");
    process.exit(1);
  }

  const args = parseArgs(process.argv.slice(2));
  const providerCode = args.get("provider")?.trim();
  const confirmRealOrder = args.has("confirm-real-order");
  const externalServiceId = args.get("service")?.trim();
  const link = args.get("link")?.trim();
  const quantity = Number(args.get("quantity") ?? "0");

  if (!providerCode) {
    console.error(
      "Usage (read-only check):\n" +
        "  PROVIDER_ENCRYPTION_KEY=... tsx scripts/test-real-provider.ts --provider <code>\n" +
        "Usage (real low-cost order test):\n" +
        "  PROVIDER_ENCRYPTION_KEY=... tsx scripts/test-real-provider.ts --provider <code> --service <extId> --link <url> --quantity <n> --confirm-real-order",
    );
    process.exit(1);
  }

  const prisma = new PrismaClient();
  try {
    const provider = await prisma.provider.findUnique({ where: { code: providerCode } });
    if (!provider) {
      console.error(`Provider not found: ${providerCode}`);
      process.exit(1);
    }

    const registry = createProviderRegistry({
      encryptionKey: encKey,
      defaultTimeoutMs: provider.timeoutMs,
      envProviders: parseEnvProviders(process.env.PROVIDERS_JSON),
    });

    const adapter = registry.getAdapterForProvider(provider);
    if (!adapter) {
      console.error(`Provider ${providerCode} has no usable credentials configured.`);
      process.exit(1);
    }

    // 1. Read-only connection & balance check
    const balance = await adapter.getBalance();
    // 2. Read-only services fetch
    const services = await adapter.getServices();

    const report: Record<string, unknown> = {
      provider: provider.code,
      adapter: provider.adapter,
      connected: true,
      balance,
      servicesCount: services.length,
      realOrderPlaced: false,
    };

    if (!confirmRealOrder) {
      console.log(JSON.stringify(report, null, 2));
      console.log(
        "Read-only check passed. Pass --service, --link, --quantity, and --confirm-real-order to run a real low-cost order test.",
      );
      return;
    }

    if (!externalServiceId || !link || !Number.isInteger(quantity) || quantity <= 0) {
      console.error("For --confirm-real-order, --service, --link, and a positive integer --quantity are required.");
      process.exit(1);
    }

    const added = await adapter.addOrder({
      externalServiceId,
      link,
      quantity,
      requestId: `real-test-${Date.now()}`,
    });

    const status = await adapter.getStatus(added.providerOrderId);

    report.realOrderPlaced = true;
    report.providerOrderId = added.providerOrderId;
    report.charge = added.charge ?? null;
    report.initialStatus = status;

    console.log(JSON.stringify(report, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
