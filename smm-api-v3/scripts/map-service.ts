import { PrismaClient } from "@prisma/client";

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
  const serviceId = Number(args.get("service-id"));
  const providerCode = args.get("provider-code")?.trim();
  const externalServiceId = args.get("external-service-id")?.trim();
  const priority = Number(args.get("priority") ?? "1");

  if (!Number.isInteger(serviceId) || serviceId <= 0 || !providerCode || !externalServiceId) {
    console.error(
      "Usage: tsx scripts/map-service.ts --service-id <id> --provider-code <code> --external-service-id <extId> [--priority 1]",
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

    const mapping = await prisma.providerServiceMapping.upsert({
      where: { serviceId_providerId: { serviceId, providerId: provider.id } },
      update: { externalServiceId, priority, isActive: true },
      create: { serviceId, providerId: provider.id, externalServiceId, priority, isActive: true },
    });

    console.log(JSON.stringify(mapping, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
