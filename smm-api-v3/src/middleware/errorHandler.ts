import type { NextFunction, Request, Response } from "express";
import type { Logger } from "pino";
import { ZodError } from "zod";
import { ApiError } from "../errors.js";

export function createErrorHandler(log: Logger) {
  return (err: unknown, req: Request, res: Response, _next: NextFunction): void => {
    if (err instanceof SyntaxError && "body" in err) {
      res.status(400).json(new ApiError("Malformed JSON request body", "INVALID_REQUEST", 400).toJSON());
      return;
    }

    if (err instanceof ApiError) {
      if (err.statusCode >= 500) {
        log.error(
          {
            err,
            requestId: req.requestId,
            accountId: req.auth?.accountId,
            code: err.code,
          },
          "API server error",
        );
      } else {
        log.warn(
          {
            requestId: req.requestId,
            accountId: req.auth?.accountId,
            code: err.code,
            statusCode: err.statusCode,
          },
          err.message,
        );
      }
      res.status(err.statusCode).json(err.toJSON());
      return;
    }

    if (err instanceof ZodError) {
      const details: Record<string, string> = {};
      for (const issue of err.issues) {
        details[issue.path.join(".") || "body"] = issue.message;
      }
      res
        .status(400)
        .json(new ApiError("Validation error", "VALIDATION_ERROR", 400, { details }).toJSON());
      return;
    }

    log.error(
      {
        err,
        requestId: req.requestId,
        accountId: req.auth?.accountId,
      },
      "Unhandled error",
    );

    res
      .status(500)
      .json(new ApiError("Internal server error", "INTERNAL_ERROR", 500, { retryable: true }).toJSON());
  };
}
