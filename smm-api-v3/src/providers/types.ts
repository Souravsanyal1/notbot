export type NormalizedOrderStatus =
  | "PENDING"
  | "IN_PROGRESS"
  | "PROCESSING"
  | "COMPLETED"
  | "PARTIAL"
  | "CANCELED"
  | "FAILED";

export interface ProviderAddOrderInput {
  externalServiceId: string;
  link: string;
  quantity: number;
  comments?: string;
  runs?: number;
  intervalMinutes?: number;
  requestId?: string;
}

export interface ProviderAddOrderResult {
  providerOrderId: string;
  charge?: string;
}

export interface ProviderStatusResult {
  status: NormalizedOrderStatus;
  rawStatus: string;
  startCount: number | null;
  remains: number | null;
  charge?: string;
}

export interface ProviderBalanceResult {
  balance: string;
  currency: string;
}

export interface ProviderServiceItem {
  externalServiceId: string;
  name: string;
  category: string;
  type: string;
  rate: string;
  min: number;
  max: number;
  refill: boolean;
  cancel: boolean;
  dripfeed: boolean;
}

export interface ProviderRefillResult {
  providerRefillId: string;
}

export interface ProviderCancelResult {
  accepted: boolean;
  message?: string;
}

export class ProviderError extends Error {
  public readonly code: string;
  public readonly retryable: boolean;
  public readonly definitiveFailure: boolean;
  public readonly httpStatus?: number;

  constructor(
    message: string,
    options?: {
      code?: string;
      retryable?: boolean;
      definitiveFailure?: boolean;
      httpStatus?: number;
    },
  ) {
    super(message);
    this.name = "ProviderError";
    this.code = options?.code ?? "PROVIDER_ERROR";
    this.retryable = options?.retryable ?? false;
    this.definitiveFailure = options?.definitiveFailure ?? false;
    this.httpStatus = options?.httpStatus;
  }
}

export interface ProviderAdapter {
  readonly code: string;
  readonly name: string;
  readonly adapterType: "STANDARD_V2" | "NOTPANEL_V3";
  getServices(): Promise<ProviderServiceItem[]>;
  addOrder(input: ProviderAddOrderInput): Promise<ProviderAddOrderResult>;
  getStatus(providerOrderId: string): Promise<ProviderStatusResult>;
  getBalance(): Promise<ProviderBalanceResult>;
  requestRefill?(providerOrderId: string): Promise<ProviderRefillResult>;
  requestCancel?(providerOrderId: string): Promise<ProviderCancelResult>;
  /**
   * Read-only lookup by client request_id to safely reconcile SUBMISSION_UNKNOWN orders
   * without risking a duplicate upstream order submission.
   */
  lookupOrderByRequestId?(requestId: string): Promise<{ providerOrderId: string; status: NormalizedOrderStatus } | null>;
}

export function normalizeProviderStatus(raw: string | undefined | null): NormalizedOrderStatus {
  const s = (raw ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  switch (s) {
    case "pending":
    case "queued":
    case "awaiting":
      return "PENDING";
    case "in_progress":
    case "inprogress":
    case "running":
      return "IN_PROGRESS";
    case "processing":
      return "PROCESSING";
    case "completed":
    case "complete":
    case "done":
      return "COMPLETED";
    case "partial":
    case "partially_completed":
      return "PARTIAL";
    case "canceled":
    case "cancelled":
    case "refunded":
      return "CANCELED";
    case "failed":
    case "fail":
    case "error":
    case "rejected":
      return "FAILED";
    default:
      return "IN_PROGRESS";
  }
}

export function parseOptionalInt(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.trunc(n);
}
