import { PrismaClient } from "@prisma/client";
import { parseUsdToMicro } from "../src/lib/money.js";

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
      const services = await prisma.service.findMany({
        include: {
          category: { select: { name: true } },
          mappings: {
            include: { provider: { select: { code: true, isActive: true } } },
            orderBy: { priority: "asc" },
          },
        },
        orderBy: { id: "asc" },
      });

      console.log(
        JSON.stringify(
          services.map((s) => ({
            id: s.id,
            category: s.category.name,
            name: s.name,
            ratePer1000Micro: s.ratePer1000Micro.toString(),
            min: s.minQuantity,
            max: s.maxQuantity,
            isActive: s.isActive,
            mappings: s.mappings.map((m) => ({
              providerCode: m.provider.code,
              providerActive: m.provider.isActive,
              externalServiceId: m.externalServiceId,
              priority: m.priority,
              isActive: m.isActive,
            })),
          })),
          null,
          2,
        ),
      );
      return;
    }

    const id = Number(args.get("id"));
    if (!Number.isInteger(id) || id <= 0) {
      console.error(
        "Usage:\n" +
          "  tsx scripts/manage-service.ts --list\n" +
          "  tsx scripts/manage-service.ts --id <id> [--rate 2.50] [--min 100] [--max 10000] [--enable|--disable]",
      );
      process.exit(1);
    }

    const data: {
      ratePer1000Micro?: bigint;
      minQuantity?: number;
      maxQuantity?: number;
      isActive?: boolean;
    } = {};

    const rateArg = args.get("rate");
    if (rateArg !== undefined) {
      const micro = parseUsdToMicro(rateArg);
      if (micro === null || micro <= 0n) {
        console.error("Invalid --rate value. Provide a positive USD amount per 1,000 units.");
        process.exit(1);
      }
      data.ratePer1000Micro = micro;
    }

    const minArg = args.get("min");
    if (minArg !== undefined) {
      const min = Number(minArg);
      if (!Number.isInteger(min) || min <= 0) {
        console.error("Invalid --min value.");
        process.exit(1);
      }
      data.minQuantity = min;
    }

    const maxArg = args.get("max");
    if (maxArg !== undefined) {
      const max = Number(maxArg);
      if (!Number.isInteger(max) || max <= 0) {
        console.error("Invalid --max value.");
        process.exit(1);
      }
      data.maxQuantity = max;
    }

    if (args.has("enable")) data.isActive = true;
    if (args.has("disable")) data.isActive = false;

    if (Object.keys(data).length === 0) {
      console.error("No updates specified.");
      process.exit(1);
    }

    const updated = await prisma.service.update({
      where: { id },
      data,
      select: {
        id: true,
        name: true,
        ratePer1000Micro: true,
        minQuantity: true,
        maxQuantity: true,
        isActive: true,
      },
    });

    console.log(
      JSON.stringify(
        {
          ...updated,
          ratePer1000Micro: updated.ratePer1000Micro.toString(),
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
