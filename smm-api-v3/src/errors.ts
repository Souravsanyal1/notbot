export type ApiErrorCode =
  | "INVALID_KEY"
  | "INVALID_ACTION"
  | "INVALID_REQUEST"
  | "VALIDATION_ERROR"
  | "RATE_LIMITED"
  | "SERVICE_NOT_FOUND"
  | "ORDER_NOT_FOUND"
  | "INSUFFICIENT_BALANCE"
  | "DUPLICATE_ORDER"
  | "IDEMPOTENCY_CONFLICT"
  | "REFILL_NOT_SUPPORTED"
  | "CANCEL_NOT_SUPPORTED"
  | "ORDER_NOT_CANCELABLE"
  | "ORDER_NOT_REFILLABLE"
  | "PROVIDER_NOT_CONFIGURED"
  | "PROVIDER_UNAVAILABLE"
  | "PROVIDER_ERROR"
  | "INTERNAL_ERROR";

export class ApiError extends Error {
  public readonly statusCode: number;
  public readonly code: ApiErrorCode;
  public readonly retryable: boolean;
  public readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    code: ApiErrorCode,
    statusCode: number = 400,
    options?: { retryable?: boolean; details?: Record<string, unknown> },
  ) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.statusCode = statusCode;
    this.retryable = options?.retryable ?? false;
    this.details = options?.details;
  }

  toJSON(): {
    error: string;
    error_code: ApiErrorCode;
    retryable: boolean;
    details?: Record<string, unknown>;
  } {
    const body: {
      error: string;
      error_code: ApiErrorCode;
      retryable: boolean;
      details?: Record<string, unknown>;
    } = {
      error: this.message,
      error_code: this.code,
      retryable: this.retryable,
    };
    if (this.details && Object.keys(this.details).length > 0) {
      body.details = this.details;
    }
    return body;
  }
}
