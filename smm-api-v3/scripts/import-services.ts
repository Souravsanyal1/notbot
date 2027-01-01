import fs from "node:fs";
import { PrismaClient } from "@prisma/client";
import { isSupportedCategory } from "../src/lib/categories.js";
import { parseUsdToMicro } from "../src/lib/money.js";

interface ImportServiceItem {
  category: string;
  name: string;
  type?: string;
  rate: string | number;
  min: number;
  max: number;
  refill?: boolean;
  cancel?: boolean;
  dripfeed?: boolean;
  providerCode?: string;
  externalServiceId?: string;
  priority?: number;
}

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
  const filePath = args.get("file")?.trim();
  if (!filePath) {
    console.error("Usage: tsx scripts/import-services.ts --file ./services.json");
    process.exit(1);
  }

  const items = JSON.parse(fs.readFileSync(filePath, "utf8")) as ImportServiceItem[];
  if (!Array.isArray(items)) {
    console.error("Input JSON must be an array of service objects.");
    process.exit(1);
  }

  const prisma = new PrismaClient();
  let imported = 0;
  let skipped = 0;

  try {
    for (const item of items) {
      if (!isSupportedCategory(item.category)) {
        console.warn(`Skipping unsupported category: ${item.category} (${item.name})`);
        skipped += 1;
        continue;
      }

      const category = await prisma.serviceCategory.findUnique({ where: { name: item.category } });
      if (!category) {
        console.warn(`Category not seeded in DB: ${item.category}. Run prisma/seed-categories.ts first.`);
        skipped += 1;
        continue;
      }

      const rateMicro = parseUsdToMicro(item.rate);
      if (rateMicro === null || rateMicro <= 0n) {
        console.warn(`Skipping service with invalid rate: ${item.name}`);
        skipped += 1;
        continue;
      }

      const service = await prisma.service.create({
        data: {
          categoryId: category.id,
          name: item.name,
          type: item.type ?? "Default",
          ratePer1000Micro: rateMicro,
          minQuantity: Number(item.min),
          maxQuantity: Number(item.max),
          supportsRefill: Boolean(item.refill),
          supportsCancel: Boolean(item.cancel),
          supportsDripfeed: Boolean(item.dripfeed),
          isActive: true,
        },
      });

      if (item.providerCode && item.externalServiceId) {
        const provider = await prisma.provider.findUnique({ where: { code: item.providerCode } });
        if (provider) {
          await prisma.providerServiceMapping.upsert({
            where: { serviceId_providerId: { serviceId: service.id, providerId: provider.id } },
            update: {
              externalServiceId: String(item.externalServiceId),
              priority: item.priority ?? 1,
              isActive: true,
            },
            create: {
              serviceId: service.id,
              providerId: provider.id,
              externalServiceId: String(item.externalServiceId),
              priority: item.priority ?? 1,
              isActive: true,
            },
          });
        }
      }

      imported += 1;
    }

    console.log(JSON.stringify({ imported, skipped }, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
