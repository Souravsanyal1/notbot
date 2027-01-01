import { Prisma, type PrismaClient } from "@prisma/client";
import { ApiError } from "../errors.js";

export interface IdempotencyCheckResult {
  hit: boolean;
  responseJson?: unknown;
  statusCode?: number;
}

export async function checkIdempotency(
  prisma: PrismaClient,
  accountId: string,
  requestId: string,
  action: string,
  payloadHash: string,
): Promise<IdempotencyCheckResult> {
  const existing = await prisma.idempotencyRecord.findUnique({
    where: {
      accountId_requestId: { accountId, requestId },
    },
  });

  if (!existing) {
    return { hit: false };
  }

  if (existing.action !== action || existing.payloadHash !== payloadHash) {
    throw new ApiError(
      "request_id was already used with a different request payload",
      "IDEMPOTENCY_CONFLICT",
      409,
    );
  }

  return {
    hit: true,
    responseJson: existing.responseJson,
    statusCode: existing.statusCode,
  };
}

export async function saveIdempotency(
  prisma: PrismaClient,
  params: {
    accountId: string;
    requestId: string;
    action: string;
    payloadHash: string;
    responseJson: unknown;
    statusCode: number;
  },
): Promise<void> {
  try {
    await prisma.idempotencyRecord.create({
      data: {
        accountId: params.accountId,
        requestId: params.requestId,
        action: params.action,
        payloadHash: params.payloadHash,
        responseJson: params.responseJson as Prisma.InputJsonValue,
        statusCode: params.statusCode,
      },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      return;
    }
    throw err;
  }
}
