import { OrderStatus, Prisma, RequestActionStatus, type PrismaClient } from "@prisma/client";
import type { Logger } from "pino";
import { ApiError } from "../errors.js";
import { SUPPORTED_CATEGORY_NAMES } from "../lib/categories.js";
import { buildOrderDedupKey, buildPayloadHash } from "../lib/crypto.js";
import { calculateOrderChargeMicro, formatMicroUsd } from "../lib/money.js";
import { ProviderError, type ProviderRegistry } from "../providers/index.js";
import { checkIdempotency, saveIdempotency } from "./idempotency.js";
import { refundOrderTx, reserveBalanceTx } from "./ledger.js";

const STATUS_LABELS: Record<OrderStatus, string> = {
  PENDING: "Pending",
  SUBMITTING: "Pending",
  IN_PROGRESS: "In progress",
  PROCESSING: "Processing",
  COMPLETED: "Completed",
  PARTIAL: "Partial",
  CANCELED: "Canceled",
  FAILED: "Failed",
  SUBMISSION_UNKNOWN: "Submission Unknown",
};

const STATUS_KEYS: Record<OrderStatus, string> = {
  PENDING: "pending",
  SUBMITTING: "pending",
  IN_PROGRESS: "in_progress",
  PROCESSING: "processing",
  COMPLETED: "completed",
  PARTIAL: "partial",
  CANCELED: "canceled",
  FAILED: "failed",
  SUBMISSION_UNKNOWN: "submission_unknown",
};

function platformFromCategorySlug(slug: string): { slug: string; name: string } {
  const first = slug.split("-")[0] || "other";
  const names: Record<string, string> = {
    instagram: "Instagram",
    youtube: "YouTube",
    tiktok: "TikTok",
    facebook: "Facebook",
    telegram: "Telegram",
    twitter: "X",
    x: "X",
  };
  return {
    slug: first,
    name: names[first] ?? (first.charAt(0).toUpperCase() + first.slice(1)),
  };
}

export interface ServiceListItem {
  service: number;
  name: string;
  type: string;
  category: string;
  rate: string;
  min: number;
  max: number;
  refill: boolean;
  cancel: boolean;
  dripfeed: boolean;
  type_key: string;
  platform: string;
  fields: unknown[];
  drip_feed: unknown;
  step: number;
  availability: string;
  average_time_minutes: number | null;
}

export interface CatalogItemResponse {
  service: string;
  name: string;
  name_language: string;
  description: string | null;
  type: string;
  rate: string;
  min: string;
  max: string;
  platform: { slug: string; name: string } | null;
  category: { slug: string; name: string } | null;
  refill: boolean;
  dripfeed: boolean;
  available: boolean;
  cancel: boolean;
  average_time_minutes: number | null;
  input_fields: unknown[];
}

export interface CatalogPageResponse {
  catalog_updated_at: string;
  total: number;
  page: number;
  total_pages: number;
  items: CatalogItemResponse[];
}

export interface OrderStatusResponse {
  order?: number;
  charge: string;
  start_count: string;
  status: string;
  status_key: string;
  remains: string;
  delivered?: string;
  currency: string;
  refund?: string;
  can_cancel?: boolean;
  cancel_available?: boolean;
  can_refill?: boolean;
}

export interface OrderServiceDeps {
  prisma: PrismaClient;
  providerRegistry: ProviderRegistry;
  logger: Logger;
  duplicateOrderWindowSeconds: number;
}

export class OrderService {
  constructor(private readonly deps: OrderServiceDeps) {}

  private hasConfiguredProvider(
    mappings: Array<{ isActive: boolean; provider: Parameters<ProviderRegistry["getAdapterForProvider"]>[0] }>,
  ): boolean {
    return mappings.some(
      (m) => m.isActive && m.provider.isActive && this.deps.providerRegistry.getAdapterForProvider(m.provider) !== null,
    );
  }

  async listServices(serviceIds?: number[]): Promise<ServiceListItem[]> {
    const services = await this.deps.prisma.service.findMany({
      where: {
        isActive: true,
        ...(serviceIds?.length ? { id: { in: serviceIds } } : {}),
        category: {
          isActive: true,
          name: { in: [...SUPPORTED_CATEGORY_NAMES] },
        },
        mappings: {
          some: {
            isActive: true,
            provider: { isActive: true },
          },
        },
      },
      include: {
        category: { select: { name: true, slug: true, sortOrder: true } },
        mappings: {
          where: {
            isActive: true,
            provider: { isActive: true },
          },
          include: { provider: true },
        },
      },
      orderBy: [{ category: { sortOrder: "asc" } }, { id: "asc" }],
    });

    const configuredServices = services.filter((s) =>
      !s.mappings || this.hasConfiguredProvider(s.mappings),
    );

    return configuredServices.map((s) => ({
      service: s.id,
      name: s.name,
      type: s.type,
      category: s.category.name,
      rate: formatMicroUsd(s.ratePer1000Micro, 2),
      min: s.minQuantity,
      max: s.maxQuantity,
      refill: s.supportsRefill,
      cancel: s.supportsCancel,
      dripfeed: s.supportsDripfeed,
      type_key: s.type.toLowerCase().replace(/[^a-z0-9]+/g, "_") || "default",
      platform: platformFromCategorySlug(s.category.slug).slug,
      fields: [],
      drip_feed: null,
      step: 1,
      availability: "available",
      average_time_minutes: null,
    }));
  }

  async getCatalog(
    params: {
      page?: number;
      limit?: number;
      serviceIds?: number[];
      platform?: string;
      category?: string;
      search?: string;
    } = {},
  ): Promise<CatalogPageResponse> {
    const page = Math.max(1, params.page ?? 1);
    const limit = Math.min(200, Math.max(1, params.limit ?? 100));
    const search = params.search?.trim();
    const searchId = search && /^\d+$/.test(search) ? Number(search) : null;
    const where: Prisma.ServiceWhereInput = {
      isActive: true,
      ...(params.serviceIds?.length ? { id: { in: params.serviceIds } } : {}),
      ...(search
        ? {
            OR: [
              ...(searchId && Number.isSafeInteger(searchId) ? [{ id: searchId }] : []),
              { name: { contains: search, mode: "insensitive" } },
            ],
          }
        : {}),
      category: {
        isActive: true,
        name: { in: [...SUPPORTED_CATEGORY_NAMES] },
        ...(params.category ? { slug: params.category } : {}),
        ...(params.platform ? { slug: { startsWith: `${params.platform}-` } } : {}),
      },
      mappings: {
        some: {
          isActive: true,
          provider: { isActive: true },
        },
      },
    };

    const [services, latest] = await Promise.all([
      this.deps.prisma.service.findMany({
        where,
        include: {
          category: { select: { name: true, slug: true, sortOrder: true } },
          mappings: {
            where: {
              isActive: true,
              provider: { isActive: true },
            },
            include: { provider: true },
          },
        },
        orderBy: [{ category: { sortOrder: "asc" } }, { id: "asc" }],
      }),
      this.deps.prisma.service.findFirst({
        where,
        orderBy: { updatedAt: "desc" },
        select: { updatedAt: true },
      }),
    ]);

    const configuredServices = services.filter((s) =>
      !s.mappings || this.hasConfiguredProvider(s.mappings),
    );
    const total = configuredServices.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const pageItems = configuredServices.slice((page - 1) * limit, page * limit);
    return {
      catalog_updated_at: (latest?.updatedAt ?? new Date(0)).toISOString(),
      total,
      page,
      total_pages: totalPages,
      items: pageItems.map((s) => ({
        service: String(s.id),
        name: s.name,
        name_language: "en",
        description: null,
        type: s.type,
        rate: formatMicroUsd(s.ratePer1000Micro, 2),
        min: String(s.minQuantity),
        max: String(s.maxQuantity),
        platform: platformFromCategorySlug(s.category.slug),
        category: { slug: s.category.slug, name: s.category.name },
        refill: s.supportsRefill,
        dripfeed: s.supportsDripfeed,
        available: true,
        cancel: s.supportsCancel,
        average_time_minutes: null,
        input_fields: [],
      })),
    };
  }

  async getBalance(accountId: string): Promise<{ balance: string; currency: string }> {
    const account = await this.deps.prisma.account.findUnique({
      where: { id: accountId },
      select: { balanceMicro: true, currency: true, isActive: true },
    });

    if (!account || !account.isActive) {
      throw new ApiError("Invalid API key", "INVALID_KEY", 401);
    }

    return {
      balance: formatMicroUsd(account.balanceMicro, 2),
      currency: account.currency,
    };
  }

  async addOrder(params: {
    accountId: string;
    currency: string;
    serviceId: number;
    link: string;
    quantity: number;
    comments?: string;
    runs?: number;
    intervalMinutes?: number;
    requestId?: string;
    rawPayload: Record<string, unknown>;
  }): Promise<{ order: number; status_key: string; charge: string; cancel_available?: boolean }> {
    const { prisma, providerRegistry, logger, duplicateOrderWindowSeconds } = this.deps;

    // 1. Idempotency check if client supplied request_id
    const payloadHash = buildPayloadHash(params.rawPayload);
    if (params.requestId) {
      const idem = await checkIdempotency(
        prisma,
        params.accountId,
        params.requestId,
        "add",
        payloadHash,
      );
      if (idem.hit) {
        return idem.responseJson as { order: number; status_key: string; charge: string; cancel_available?: boolean };
      }
    }

    // 2. Validate service and active provider mappings (strictly within the 6 supported categories)
    const service = await prisma.service.findFirst({
      where: {
        id: params.serviceId,
        isActive: true,
        category: {
          isActive: true,
          name: { in: [...SUPPORTED_CATEGORY_NAMES] },
        },
      },
      include: {
        category: { select: { name: true } },
        mappings: {
          where: {
            isActive: true,
            provider: { isActive: true },
          },
          include: { provider: true },
          orderBy: { priority: "asc" },
        },
      },
    });

    if (!service) {
      throw new ApiError("Service not found or inactive", "SERVICE_NOT_FOUND", 404);
    }

    if (params.quantity < service.minQuantity || params.quantity > service.maxQuantity) {
      throw new ApiError(
        `Quantity must be between ${service.minQuantity} and ${service.maxQuantity}`,
        "VALIDATION_ERROR",
        400,
        {
          details: {
            min: service.minQuantity,
            max: service.maxQuantity,
          },
        },
      );
    }

    if (params.runs !== undefined && !service.supportsDripfeed) {
      throw new ApiError("Drip-feed is not supported for this service", "VALIDATION_ERROR", 400);
    }

    if (service.mappings.length === 0) {
      throw new ApiError(
        "No active provider is mapped to this service",
        "PROVIDER_NOT_CONFIGURED",
        503,
      );
    }

    // Resolve usable provider adapters upfront before reserving funds
    const candidateMappings = service.mappings
      .map((m) => ({
        mapping: m,
        adapter: providerRegistry.getAdapterForProvider(m.provider),
      }))
      .filter((c): c is { mapping: (typeof service.mappings)[number]; adapter: NonNullable<typeof c.adapter> } => c.adapter !== null);

    if (candidateMappings.length === 0) {
      throw new ApiError(
        "Provider credentials are not configured for this service",
        "PROVIDER_NOT_CONFIGURED",
        503,
      );
    }

    // 3. Duplicate-order window guard (prevents accidental double submission without request_id)
    const dedupKey = buildOrderDedupKey(
      params.accountId,
      params.serviceId,
      params.link,
      params.quantity,
      {
        runs: params.runs,
        intervalMinutes: params.intervalMinutes,
        comments: params.comments,
      },
    );

    if (duplicateOrderWindowSeconds > 0) {
      const windowStart = new Date(Date.now() - duplicateOrderWindowSeconds * 1000);
      const duplicate = await prisma.order.findFirst({
        where: {
          accountId: params.accountId,
          dedupKey,
          createdAt: { gte: windowStart },
          status: { notIn: [OrderStatus.FAILED, OrderStatus.CANCELED] },
        },
        select: { id: true },
      });
      if (duplicate) {
        throw new ApiError(
          "Duplicate order detected. Wait before placing the same order again or provide a unique request_id.",
          "DUPLICATE_ORDER",
          409,
          { details: { existing_order: duplicate.id } },
        );
      }
    }

    // 4. Calculate total order cost in integer micro-USD
    const totalQuantity = params.runs ? params.quantity * params.runs : params.quantity;
    const chargeMicro = calculateOrderChargeMicro(service.ratePer1000Micro, totalQuantity);

    // 5. Atomically create order in SUBMITTING state and reserve balance in PostgreSQL
    let orderId: number;
    try {
      const created = await prisma.$transaction(async (tx) => {
        const order = await tx.order.create({
          data: {
            accountId: params.accountId,
            serviceId: service.id,
            requestId: params.requestId,
            dedupKey,
            link: params.link,
            quantity: totalQuantity,
            comments: params.comments,
            runs: params.runs,
            intervalMinutes: params.intervalMinutes,
            chargeMicro,
            status: OrderStatus.SUBMITTING,
            remains: totalQuantity,
          },
          select: { id: true },
        });

        await reserveBalanceTx(tx, {
          accountId: params.accountId,
          orderId: order.id,
          chargeMicro,
          currency: params.currency,
          description: `Order #${order.id} reserve (${service.name})`,
        });

        return order;
      });
      orderId = created.id;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002" && params.requestId) {
        const idem = await checkIdempotency(
          prisma,
          params.accountId,
          params.requestId,
          "add",
          payloadHash,
        );
        if (idem.hit) {
          return idem.responseJson as { order: number; status_key: string; charge: string; cancel_available?: boolean };
        }
        throw new ApiError("Order with this request_id is already being processed", "IDEMPOTENCY_CONFLICT", 409, {
          retryable: true,
        });
      }
      throw err;
    }

    // 6. Forward order to external provider(s) by priority
    let lastError: ProviderError | Error | null = null;
    let ambiguousFailure = false;

    for (const candidate of candidateMappings) {
      const { mapping, adapter } = candidate;
      try {
        const providerResult = await adapter.addOrder({
          externalServiceId: mapping.externalServiceId,
          link: params.link,
          quantity: params.quantity,
          comments: params.comments,
          runs: params.runs,
          intervalMinutes: params.intervalMinutes,
          requestId: params.requestId ? `${params.requestId}` : `order-${orderId}`,
        });

        await prisma.order.update({
          where: { id: orderId },
          data: {
            providerId: mapping.providerId,
            externalServiceId: mapping.externalServiceId,
            providerOrderId: providerResult.providerOrderId,
            status: OrderStatus.PENDING,
            lastError: null,
          },
        });

        const response = {
          order: orderId,
          status_key: "pending",
          charge: formatMicroUsd(chargeMicro, 2),
          cancel_available: service.supportsCancel,
        };
        if (params.requestId) {
          await saveIdempotency(prisma, {
            accountId: params.accountId,
            requestId: params.requestId,
            action: "add",
            payloadHash,
            responseJson: response,
            statusCode: 200,
          });
        }

        logger.info(
          {
            orderId,
            accountId: params.accountId,
            serviceId: service.id,
            providerCode: mapping.provider.code,
            providerOrderId: providerResult.providerOrderId,
            chargeMicro: chargeMicro.toString(),
          },
          "Order forwarded to provider",
        );

        return response;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        const isProviderErr = err instanceof ProviderError;

        logger.warn(
          {
            orderId,
            providerCode: mapping.provider.code,
            code: isProviderErr ? err.code : "UNKNOWN",
            retryable: isProviderErr ? err.retryable : false,
            definitiveFailure: isProviderErr ? err.definitiveFailure : false,
            error: lastError.message,
          },
          "Provider order forwarding failed",
        );

        // If the failure is ambiguous (e.g. network timeout after request may have been sent,
        // or an unexpected non-ProviderError), DO NOT forward to another provider and DO NOT auto-refund,
        // to prevent duplicate charges.
        if (!isProviderErr || !err.definitiveFailure) {
          ambiguousFailure = true;
          await prisma.order.update({
            where: { id: orderId },
            data: {
              providerId: mapping.providerId,
              externalServiceId: mapping.externalServiceId,
              status: OrderStatus.SUBMISSION_UNKNOWN,
              lastError: lastError.message,
            },
          });
          break;
        }
      }
    }

    if (ambiguousFailure) {
      const response = {
        order: orderId,
        status_key: "submission_unknown",
        charge: formatMicroUsd(chargeMicro, 2),
      };
      if (params.requestId) {
        await saveIdempotency(prisma, {
          accountId: params.accountId,
          requestId: params.requestId,
          action: "add",
          payloadHash,
          responseJson: response,
          statusCode: 200,
        });
      }
      return response;
    }

    // 7. All candidate providers definitively rejected the order -> automatic full refund!
    const reason = lastError?.message ?? "All providers rejected the order";
    await prisma.$transaction(async (tx) => {
      await refundOrderTx(tx, {
        orderId,
        accountId: params.accountId,
        refundAmountMicro: chargeMicro,
        currency: params.currency,
        type: "REFUND",
        idempotencyKey: `order:${orderId}:refund:failed`,
        description: `Automatic refund for failed order #${orderId}`,
        newStatus: OrderStatus.FAILED,
        lastError: reason,
      });
    });

    throw new ApiError(`Provider rejected order: ${reason}`, "PROVIDER_ERROR", 502, {
      retryable: false,
      details: { order: orderId },
    });
  }

  async getOrderStatus(accountId: string, orderId: number): Promise<OrderStatusResponse> {
    const order = await this.deps.prisma.order.findFirst({
      where: { id: orderId, accountId },
      include: {
        account: { select: { currency: true } },
        service: { select: { supportsCancel: true, supportsRefill: true } },
      },
    });

    if (!order) {
      throw new ApiError("Order not found", "ORDER_NOT_FOUND", 404);
    }

    return this.formatOrderStatus(order);
  }

  async getOrderDetails(
    accountId: string,
    params: { orderId?: number; requestId?: string },
  ): Promise<OrderStatusResponse & { order: number }> {
    if (params.orderId === undefined && !params.requestId) {
      throw new ApiError("Either order or request_id is required", "VALIDATION_ERROR", 400);
    }
    const order = await this.deps.prisma.order.findFirst({
      where: {
        accountId,
        ...(params.orderId !== undefined ? { id: params.orderId } : {}),
        ...(params.requestId ? { requestId: params.requestId } : {}),
      },
      include: {
        account: { select: { currency: true } },
        service: { select: { supportsCancel: true, supportsRefill: true } },
      },
    });

    if (!order) {
      throw new ApiError("Order not found", "ORDER_NOT_FOUND", 404);
    }

    return { ...this.formatOrderStatus(order), order: order.id };
  }

  async getRefillStatus(accountId: string, refillId: number): Promise<{ refill: number; status_key: string }> {
    const refill = await this.deps.prisma.refillRequest.findFirst({
      where: { id: refillId, accountId },
      select: { id: true, status: true },
    });
    if (!refill) {
      throw new ApiError("Refill request not found", "ORDER_NOT_FOUND", 404);
    }
    const statusKey =
      refill.status === RequestActionStatus.COMPLETED
        ? "completed"
        : refill.status === RequestActionStatus.REJECTED || refill.status === RequestActionStatus.FAILED
          ? "rejected"
          : "pending";
    return { refill: refill.id, status_key: statusKey };
  }

  async getMultipleOrderStatuses(
    accountId: string,
    orderIds: number[],
  ): Promise<Record<string, OrderStatusResponse | { error: string; error_code: string }>> {
    const orders = await this.deps.prisma.order.findMany({
      where: { accountId, id: { in: orderIds } },
      include: {
        account: { select: { currency: true } },
        service: { select: { supportsCancel: true, supportsRefill: true } },
      },
    });

    const byId = new Map(orders.map((o) => [o.id, o]));
    const result: Record<string, OrderStatusResponse | { error: string; error_code: string }> = {};

    for (const id of orderIds) {
      const order = byId.get(id);
      if (!order) {
        result[String(id)] = { error: "Order not found", error_code: "ORDER_NOT_FOUND" };
        continue;
      }
      result[String(id)] = this.formatOrderStatus(order);
    }

    return result;
  }

  private formatOrderStatus(order: {
    id: number;
    chargeMicro: bigint;
    refundedMicro: bigint;
    startCount: number | null;
    status: OrderStatus;
    remains: number | null;
    quantity: number;
    account: { currency: string };
    service?: { supportsCancel: boolean; supportsRefill: boolean };
  }): OrderStatusResponse {
    const canCancel =
      Boolean(order.service?.supportsCancel) &&
      (order.status === OrderStatus.PENDING ||
        order.status === OrderStatus.IN_PROGRESS ||
        order.status === OrderStatus.PROCESSING);
    const canRefill =
      Boolean(order.service?.supportsRefill) &&
      (order.status === OrderStatus.COMPLETED || order.status === OrderStatus.PARTIAL);

    const remains = order.remains ?? order.quantity;
    const delivered = Math.max(0, order.quantity - remains);

    return {
      order: order.id,
      charge: formatMicroUsd(order.chargeMicro, 2),
      start_count: String(order.startCount ?? 0),
      status: STATUS_LABELS[order.status] ?? "Pending",
      status_key: STATUS_KEYS[order.status] ?? "pending",
      remains: String(remains),
      delivered: String(delivered),
      currency: order.account.currency,
      refund: order.refundedMicro > 0n ? formatMicroUsd(order.refundedMicro, 2) : undefined,
      can_cancel: canCancel,
      cancel_available: canCancel,
      can_refill: canRefill,
    };
  }

  async requestRefill(
    accountId: string,
    orderId: number,
    requestId?: string,
    rawPayload?: Record<string, unknown>,
  ): Promise<{ refill: number }> {
    const { prisma, providerRegistry } = this.deps;
    const payloadHash = buildPayloadHash(
      rawPayload ?? { action: "refill", order: orderId },
    );

    if (requestId) {
      const idem = await checkIdempotency(prisma, accountId, requestId, "refill", payloadHash);
      if (idem.hit) {
        return idem.responseJson as { refill: number };
      }
    }

    const order = await prisma.order.findFirst({
      where: { id: orderId, accountId },
      include: { service: true, provider: true },
    });

    if (!order) {
      throw new ApiError("Order not found", "ORDER_NOT_FOUND", 404);
    }
    if (!order.service.supportsRefill) {
      throw new ApiError("Refill is not supported for this service", "REFILL_NOT_SUPPORTED", 400);
    }
    if (order.status !== OrderStatus.COMPLETED && order.status !== OrderStatus.PARTIAL) {
      throw new ApiError("Order is not eligible for refill", "ORDER_NOT_REFILLABLE", 400);
    }
    if (!order.provider || !order.providerOrderId) {
      throw new ApiError("Order is not linked to a provider", "PROVIDER_ERROR", 502);
    }

    const adapter = providerRegistry.getAdapterForProvider(order.provider);
    if (!adapter || !adapter.requestRefill) {
      throw new ApiError("Refill is not supported by the provider", "REFILL_NOT_SUPPORTED", 400);
    }

    const refillReq = await prisma.refillRequest.create({
      data: {
        accountId,
        orderId: order.id,
        status: RequestActionStatus.PENDING,
      },
      select: { id: true },
    });

    try {
      const res = await adapter.requestRefill(order.providerOrderId);
      await prisma.refillRequest.update({
        where: { id: refillReq.id },
        data: {
          providerRefillId: res.providerRefillId,
          status: RequestActionStatus.SUBMITTED,
        },
      });
      const response = { refill: refillReq.id };
      if (requestId) {
        await saveIdempotency(prisma, {
          accountId,
          requestId,
          action: "refill",
          payloadHash,
          responseJson: response,
          statusCode: 200,
        });
      }
      return response;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await prisma.refillRequest.update({
        where: { id: refillReq.id },
        data: {
          status: RequestActionStatus.FAILED,
          errorMessage: message,
        },
      });
      throw new ApiError(`Provider refill failed: ${message}`, "PROVIDER_ERROR", 502, {
        retryable: err instanceof ProviderError ? err.retryable : false,
      });
    }
  }

  async requestCancel(
    accountId: string,
    orderId: number,
    requestId?: string,
    rawPayload?: Record<string, unknown>,
  ): Promise<{ cancel: number; status: string }> {
    const { prisma, providerRegistry } = this.deps;
    const payloadHash = buildPayloadHash(
      rawPayload ?? { action: "cancel", order: orderId },
    );

    if (requestId) {
      const idem = await checkIdempotency(prisma, accountId, requestId, "cancel", payloadHash);
      if (idem.hit) {
        return idem.responseJson as { cancel: number; status: string };
      }
    }

    const order = await prisma.order.findFirst({
      where: { id: orderId, accountId },
      include: { service: true, provider: true },
    });

    if (!order) {
      throw new ApiError("Order not found", "ORDER_NOT_FOUND", 404);
    }
    if (!order.service.supportsCancel) {
      throw new ApiError("Cancel is not supported for this service", "CANCEL_NOT_SUPPORTED", 400);
    }
    if (
      order.status === OrderStatus.COMPLETED ||
      order.status === OrderStatus.CANCELED ||
      order.status === OrderStatus.FAILED ||
      order.status === OrderStatus.PARTIAL
    ) {
      throw new ApiError("Order cannot be canceled in its current status", "ORDER_NOT_CANCELABLE", 400);
    }
    if (!order.provider || !order.providerOrderId) {
      throw new ApiError("Order is not linked to a provider", "PROVIDER_ERROR", 502);
    }

    const adapter = providerRegistry.getAdapterForProvider(order.provider);
    if (!adapter || !adapter.requestCancel) {
      throw new ApiError("Cancel is not supported by the provider", "CANCEL_NOT_SUPPORTED", 400);
    }

    const cancelReq = await prisma.cancelRequest.create({
      data: {
        accountId,
        orderId: order.id,
        status: RequestActionStatus.PENDING,
      },
      select: { id: true },
    });

    try {
      const res = await adapter.requestCancel(order.providerOrderId);
      await prisma.cancelRequest.update({
        where: { id: cancelReq.id },
        data: {
          status: res.accepted ? RequestActionStatus.SUBMITTED : RequestActionStatus.REJECTED,
          errorMessage: res.message,
        },
      });
      if (!res.accepted) {
        throw new ApiError(res.message ?? "Provider rejected cancel request", "ORDER_NOT_CANCELABLE", 400);
      }
      const response = { cancel: cancelReq.id, status: "Submitted" };
      if (requestId) {
        await saveIdempotency(prisma, {
          accountId,
          requestId,
          action: "cancel",
          payloadHash,
          responseJson: response,
          statusCode: 200,
        });
      }
      return response;
    } catch (err) {
      if (err instanceof ApiError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      await prisma.cancelRequest.update({
        where: { id: cancelReq.id },
        data: {
          status: RequestActionStatus.FAILED,
          errorMessage: message,
        },
      });
      throw new ApiError(`Provider cancel failed: ${message}`, "PROVIDER_ERROR", 502, {
        retryable: err instanceof ProviderError ? err.retryable : false,
      });
    }
  }
}
