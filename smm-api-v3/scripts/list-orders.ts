import { OrderStatus, PrismaClient } from "@prisma/client";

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

const VALID_STATUSES = new Set<string>(Object.values(OrderStatus));

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const statusRaw = args.get("status")?.trim().toUpperCase();
  const providerCode = args.get("provider")?.trim();
  const limitRaw = Number(args.get("limit") ?? "50");
  const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 500) : 50;

  if (statusRaw && !VALID_STATUSES.has(statusRaw)) {
    console.error(`Invalid --status. Allowed: ${Array.from(VALID_STATUSES).join(", ")}`);
    process.exit(1);
  }

  const prisma = new PrismaClient();
  try {
    const orders = await prisma.order.findMany({
      where: {
        ...(statusRaw ? { status: statusRaw as OrderStatus } : {}),
        ...(providerCode ? { provider: { code: providerCode } } : {}),
      },
      select: {
        id: true,
        accountId: true,
        serviceId: true,
        externalServiceId: true,
        providerOrderId: true,
        status: true,
        quantity: true,
        startCount: true,
        remains: true,
        chargeMicro: true,
        refundedMicro: true,
        lastError: true,
        syncAttempts: true,
        lastSyncedAt: true,
        createdAt: true,
        provider: { select: { code: true } },
      },
      orderBy: { createdAt: "desc" },
      take: limit,
    });

    console.log(
      JSON.stringify(
        orders.map((o) => ({
          id: o.id,
          providerCode: o.provider?.code ?? null,
          serviceId: o.serviceId,
          externalServiceId: o.externalServiceId,
          providerOrderId: o.providerOrderId,
          status: o.status,
          quantity: o.quantity,
          startCount: o.startCount,
          remains: o.remains,
          chargeMicro: o.chargeMicro.toString(),
          refundedMicro: o.refundedMicro.toString(),
          lastError: o.lastError,
          syncAttempts: o.syncAttempts,
          lastSyncedAt: o.lastSyncedAt,
          createdAt: o.createdAt,
        })),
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
