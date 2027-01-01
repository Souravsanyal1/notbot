import { LedgerEntryType, OrderStatus, type Prisma } from "@prisma/client";
import { ApiError } from "../errors.js";

/**
 * Atomically reserves `chargeMicro` from the account balance inside an existing transaction.
 * Uses a conditional UPDATE (`balanceMicro >= chargeMicro`) so concurrent requests can never overdraw.
 */
export async function reserveBalanceTx(
  tx: Prisma.TransactionClient,
  params: {
    accountId: string;
    orderId: number;
    chargeMicro: bigint;
    currency: string;
    description: string;
  },
): Promise<bigint> {
  const updated = await tx.account.updateMany({
    where: {
      id: params.accountId,
      isActive: true,
      balanceMicro: { gte: params.chargeMicro },
    },
    data: {
      balanceMicro: { decrement: params.chargeMicro },
    },
  });

  if (updated.count !== 1) {
    throw new ApiError("Insufficient balance", "INSUFFICIENT_BALANCE", 402);
  }

  const account = await tx.account.findUniqueOrThrow({
    where: { id: params.accountId },
    select: { balanceMicro: true },
  });

  await tx.ledgerEntry.create({
    data: {
      accountId: params.accountId,
      orderId: params.orderId,
      type: LedgerEntryType.RESERVE,
      amountMicro: -params.chargeMicro,
      balanceAfterMicro: account.balanceMicro,
      currency: params.currency,
      idempotencyKey: `order:${params.orderId}:reserve`,
      description: params.description,
    },
  });

  return account.balanceMicro;
}

/**
 * Atomically refunds an order (full or partial) inside an existing transaction.
 * Guarded by a unique ledger `idempotencyKey` and `refundedMicro` check so double-refunds are impossible.
 */
export async function refundOrderTx(
  tx: Prisma.TransactionClient,
  params: {
    orderId: number;
    accountId: string;
    refundAmountMicro: bigint;
    currency: string;
    type: "REFUND" | "PARTIAL_REFUND";
    idempotencyKey: string;
    description: string;
    newStatus?: OrderStatus;
    lastError?: string | null;
  },
): Promise<boolean> {
  if (params.refundAmountMicro <= 0n) {
    return false;
  }

  const existingEntry = await tx.ledgerEntry.findUnique({
    where: { idempotencyKey: params.idempotencyKey },
    select: { id: true },
  });
  if (existingEntry) {
    return false;
  }

  const order = await tx.order.findUniqueOrThrow({
    where: { id: params.orderId },
    select: { chargeMicro: true, refundedMicro: true },
  });

  const maxRefundable = order.chargeMicro - order.refundedMicro;
  if (maxRefundable <= 0n) {
    return false;
  }

  const actualRefund = params.refundAmountMicro > maxRefundable ? maxRefundable : params.refundAmountMicro;

  const updatedOrder = await tx.order.updateMany({
    where: {
      id: params.orderId,
      refundedMicro: order.refundedMicro,
    },
    data: {
      refundedMicro: { increment: actualRefund },
      ...(params.newStatus ? { status: params.newStatus } : {}),
      ...(params.lastError !== undefined ? { lastError: params.lastError } : {}),
    },
  });

  if (updatedOrder.count !== 1) {
    return false;
  }

  const account = await tx.account.update({
    where: { id: params.accountId },
    data: {
      balanceMicro: { increment: actualRefund },
    },
    select: { balanceMicro: true },
  });

  await tx.ledgerEntry.create({
    data: {
      accountId: params.accountId,
      orderId: params.orderId,
      type:
        params.type === "REFUND" ? LedgerEntryType.REFUND : LedgerEntryType.PARTIAL_REFUND,
      amountMicro: actualRefund,
      balanceAfterMicro: account.balanceMicro,
      currency: params.currency,
      idempotencyKey: params.idempotencyKey,
      description: params.description,
    },
  });

  return true;
}
