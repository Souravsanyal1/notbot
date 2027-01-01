import pino, { type Logger } from "pino";

export function createLogger(level: string = process.env.LOG_LEVEL ?? "info"): Logger {
  return pino({
    level,
    base: { service: "smm-reseller-api-v3" },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [
        "req.body.key",
        "body.key",
        "key",
        "apiKey",
        "api_key",
        "apiKeyEncrypted",
        "authorization",
        "req.headers.authorization",
        "*.apiKey",
        "*.key",
      ],
      censor: "[REDACTED]",
    },
  });
}

export const logger = createLogger();
