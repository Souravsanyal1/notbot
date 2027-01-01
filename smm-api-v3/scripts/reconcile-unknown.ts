import { OrderStatus, PrismaClient } from "@prisma/client";
import { refundOrderTx } from "../src/services/ledger.js";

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
 * Safe manual reconciliation tool for SUBMISSION_UNKNOWN orders.
 * NEVER blindly resubmits orders to upstream providers.
 */
async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const prisma = new PrismaClient();

  try {
    if (args.has("list")) {
      const list = await prisma.order.findMany({
        where: { status: OrderStatus.SUBMISSION_UNKNOWN },
        select: {
          id: true,
          accountId: true,
          serviceId: true,
          providerId: true,
          requestId: true,
          chargeMicro: true,
          lastError: true,
          createdAt: true,
        },
        orderBy: { createdAt: "asc" },
      });
      console.log(
        JSON.stringify(
          list.map((o) => ({ ...o, chargeMicro: o.chargeMicro.toString() })),
          null,
          2,
        ),
      );
      return;
    }

    const orderId = Number(args.get("order"));
    const attachProviderOrderId = args.get("attach")?.trim();
    const shouldRefund = args.has("refund");
    const reason = args.get("reason")?.trim() ?? "Manual reconciliation after confirming provider did not receive order";

    if (!Number.isInteger(orderId) || orderId <= 0 || (!attachProviderOrderId && !shouldRefund)) {
      console.error(
        "Usage:\n  tsx scripts/reconcile-unknown.ts --list\n  tsx scripts/reconcile-unknown.ts --order <id> --attach <providerOrderId>\n  tsx scripts/reconcile-unknown.ts --order <id> --refund [--reason \"...\"]",
      );
      process.exit(1);
    }

    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { account: { select: { currency: true } } },
    });

    if (!order || order.status !== OrderStatus.SUBMISSION_UNKNOWN) {
      console.error(`Order ${orderId} is not in SUBMISSION_UNKNOWN state.`);
      process.exit(1);
    }

    if (attachProviderOrderId) {
      const updated = await prisma.order.update({
        where: { id: order.id },
        data: {
          providerOrderId: attachProviderOrderId,
          status: OrderStatus.PENDING,
          lastError: null,
        },
      });
      console.log(JSON.stringify({ order: updated.id, status: updated.status, providerOrderId: attachProviderOrderId }, null, 2));
      return;
    }

    await prisma.$transaction(async (tx) => {
      await refundOrderTx(tx, {
        orderId: order.id,
        accountId: order.accountId,
        refundAmountMicro: order.chargeMicro - order.refundedMicro,
        currency: order.account.currency,
        type: "REFUND",
        idempotencyKey: `order:${order.id}:refund:manual-reconcile`,
        description: reason,
        newStatus: OrderStatus.FAILED,
        lastError: reason,
      });
    });

    console.log(JSON.stringify({ order: order.id, status: "FAILED", refunded: true }, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
