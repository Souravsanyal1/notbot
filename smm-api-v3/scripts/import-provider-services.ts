import fs from "node:fs";
import { PrismaClient } from "@prisma/client";
import { parseEnvProviders } from "../src/config.js";
import { isSupportedCategory } from "../src/lib/categories.js";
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

/**
 * Fetches live services from a connected provider via `action=services`.
 * Strictly filters to the 6 supported canonical categories (unless mapped via --category-map).
 */
async function main(): Promise<void> {
  const encKey = process.env.PROVIDER_ENCRYPTION_KEY;
  if (!encKey || !/^[0-9a-fA-F]{64}$/.test(encKey)) {
    console.error("Set PROVIDER_ENCRYPTION_KEY (64 hex chars) before running this script.");
    process.exit(1);
  }

  const args = parseArgs(process.argv.slice(2));
  const providerCode = args.get("provider")?.trim();
  const markupPercent = Number(args.get("markup-percent") ?? "0");
  const dryRun = args.has("dry-run");
  const categoryMapPath = args.get("category-map")?.trim();
  const priority = Number(args.get("priority") ?? "1");

  if (!providerCode || !Number.isFinite(markupPercent) || markupPercent < 0) {
    console.error(
      "Usage: PROVIDER_ENCRYPTION_KEY=... tsx scripts/import-provider-services.ts --provider <code> [--markup-percent 20] [--category-map ./cat-map.json] [--priority 1] [--dry-run]",
    );
    process.exit(1);
  }

  const categoryMap: Record<string, string> = categoryMapPath
    ? (JSON.parse(fs.readFileSync(categoryMapPath, "utf8")) as Record<string, string>)
    : {};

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

    const remoteServices = await adapter.getServices();
    let imported = 0;
    let skipped = 0;
    const preview: Array<Record<string, unknown>> = [];

    for (const remote of remoteServices) {
      const targetCategory = categoryMap[remote.category] ?? remote.category;
      if (!isSupportedCategory(targetCategory)) {
        skipped += 1;
        continue;
      }

      const costMicro = parseUsdToMicro(remote.rate);
      if (costMicro === null || costMicro <= 0n) {
        skipped += 1;
        continue;
      }

      const sellRateMicro =
        markupPercent > 0
          ? costMicro + (costMicro * BigInt(Math.round(markupPercent * 100))) / 10_000n
          : costMicro;

      if (dryRun) {
        preview.push({
          externalServiceId: remote.externalServiceId,
          category: targetCategory,
          name: remote.name,
          providerRate: remote.rate,
          sellRateMicro: sellRateMicro.toString(),
          min: remote.min,
          max: remote.max,
          refill: remote.refill,
          cancel: remote.cancel,
        });
        imported += 1;
        continue;
      }

      const category = await prisma.serviceCategory.findUnique({ where: { name: targetCategory } });
      if (!category) {
        console.warn(`Category not seeded in DB: ${targetCategory}. Run prisma/seed-categories.ts first.`);
        skipped += 1;
        continue;
      }

      const existingMapping = await prisma.providerServiceMapping.findFirst({
        where: {
          providerId: provider.id,
          externalServiceId: remote.externalServiceId,
        },
        select: { serviceId: true },
      });

      if (existingMapping) {
        await prisma.service.update({
          where: { id: existingMapping.serviceId },
          data: {
            categoryId: category.id,
            name: remote.name,
            type: remote.type,
            ratePer1000Micro: sellRateMicro,
            minQuantity: remote.min,
            maxQuantity: remote.max,
            supportsRefill: remote.refill,
            supportsCancel: remote.cancel,
            supportsDripfeed: remote.dripfeed,
          },
        });
      } else {
        const created = await prisma.service.create({
          data: {
            categoryId: category.id,
            name: remote.name,
            type: remote.type,
            ratePer1000Micro: sellRateMicro,
            minQuantity: remote.min,
            maxQuantity: remote.max,
            supportsRefill: remote.refill,
            supportsCancel: remote.cancel,
            supportsDripfeed: remote.dripfeed,
            isActive: true,
          },
        });

        await prisma.providerServiceMapping.create({
          data: {
            serviceId: created.id,
            providerId: provider.id,
            externalServiceId: remote.externalServiceId,
            priority,
            isActive: true,
          },
        });
      }

      imported += 1;
    }

    console.log(
      JSON.stringify(
        {
          provider: providerCode,
          dryRun,
          fetchedTotal: remoteServices.length,
          imported,
          skipped,
          ...(dryRun ? { preview } : {}),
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
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
