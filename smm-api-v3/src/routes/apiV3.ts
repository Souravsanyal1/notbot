import crypto from "node:crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import { ApiError } from "../errors.js";
import type { OrderService } from "../services/orderService.js";
import {
  addOrderSchema,
  baseRequestSchema,
  catalogSchema,
  orderDetailsSchema,
  orderIdActionSchema,
  parseOrderIdsCsv,
  refillStatusSchema,
  servicesSchema,
  statusSchema,
  webhookAddSchema,
  webhookRemoveSchema,
} from "../validation/apiV3.js";

interface WebhookEntry {
  id: string;
  accountId: string;
  url: string;
  events: string[];
  secret: string;
  createdAt: string;
}

const webhooksByAccount = new Map<string, Map<string, WebhookEntry>>();

export function signWebhookPayload(secret: string, timestamp: string, body: string): string {
  return crypto.createHmac("sha256", secret).update(`${timestamp}.${body}`, "utf8").digest("hex");
}

export interface ApiV3RouterDeps {
  orderService: OrderService;
  authMiddleware: (req: Request, res: Response, next: NextFunction) => void | Promise<void>;
  rateLimitMiddleware: (req: Request, res: Response, next: NextFunction) => void | Promise<void>;
}

export function createApiV3Router(deps: ApiV3RouterDeps): Router {
  const router = Router();

  router.post(
    "/",
    deps.authMiddleware,
    deps.rateLimitMiddleware,
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const auth = req.auth;
        if (!auth) {
          throw new ApiError("Invalid API key", "INVALID_KEY", 401);
        }

        const base = baseRequestSchema.parse(req.body ?? {});
        const action = base.action;

        switch (action) {
          case "services": {
            const input = servicesSchema.parse(req.body ?? {});
            let serviceIds: number[] | undefined;
            if (input.service) {
              try {
                serviceIds = parseOrderIdsCsv(input.service);
              } catch (err) {
                throw new ApiError(
                  err instanceof Error ? err.message : "Invalid service parameter",
                  "VALIDATION_ERROR",
                  400,
                );
              }
            }
            const services = await deps.orderService.listServices(serviceIds);
            res.status(200).json(services);
            return;
          }

          case "catalog": {
            const input = catalogSchema.parse(req.body ?? {});
            let serviceIds: number[] | undefined;
            if (input.service) {
              try {
                serviceIds = parseOrderIdsCsv(input.service);
              } catch (err) {
                throw new ApiError(
                  err instanceof Error ? err.message : "Invalid service parameter",
                  "VALIDATION_ERROR",
                  400,
                );
              }
            }
            const catalog = await deps.orderService.getCatalog({
              page: input.page,
              limit: input.limit,
              serviceIds,
              platform: input.platform,
              category: input.category,
              search: input.search,
            });
            res.status(200).json(catalog);
            return;
          }

          case "balance": {
            const balance = await deps.orderService.getBalance(auth.accountId);
            res.status(200).json(balance);
            return;
          }

          case "add": {
            const input = addOrderSchema.parse(req.body);
            const result = await deps.orderService.addOrder({
              accountId: auth.accountId,
              currency: auth.currency,
              serviceId: input.service,
              link: input.link,
              quantity: input.quantity,
              comments: input.comments,
              runs: input.runs,
              intervalMinutes: input.interval,
              requestId: input.request_id,
              rawPayload: req.body as Record<string, unknown>,
            });
            res.status(200).json(result);
            return;
          }

          case "status": {
            const input = statusSchema.parse(req.body);
            if (input.order !== undefined) {
              const status = await deps.orderService.getOrderStatus(auth.accountId, input.order);
              res.status(200).json(status);
              return;
            }
            if (input.orders !== undefined) {
              let orderIds: number[];
              try {
                orderIds = parseOrderIdsCsv(input.orders);
              } catch (err) {
                throw new ApiError(
                  err instanceof Error ? err.message : "Invalid orders parameter",
                  "VALIDATION_ERROR",
                  400,
                );
              }
              if (orderIds.length === 0) {
                throw new ApiError("orders parameter cannot be empty", "VALIDATION_ERROR", 400);
              }
              const statuses = await deps.orderService.getMultipleOrderStatuses(
                auth.accountId,
                orderIds,
              );
              res.status(200).json(statuses);
              return;
            }
            throw new ApiError(
              "Either order or orders parameter is required for status action",
              "VALIDATION_ERROR",
              400,
            );
          }

          case "order_details": {
            const input = orderDetailsSchema.parse(req.body ?? {});
            const details = await deps.orderService.getOrderDetails(auth.accountId, {
              orderId: input.order,
              requestId: input.request_id,
            });
            res.status(200).json(details);
            return;
          }

          case "refill": {
            const input = orderIdActionSchema.parse(req.body);
            const result = await deps.orderService.requestRefill(
              auth.accountId,
              input.order,
              input.request_id,
              req.body as Record<string, unknown>,
            );
            res.status(200).json(result);
            return;
          }

          case "refill_status": {
            const input = refillStatusSchema.parse(req.body ?? {});
            const result = await deps.orderService.getRefillStatus(auth.accountId, input.refill);
            res.status(200).json(result);
            return;
          }

          case "cancel": {
            const input = orderIdActionSchema.parse(req.body);
            const result = await deps.orderService.requestCancel(
              auth.accountId,
              input.order,
              input.request_id,
              req.body as Record<string, unknown>,
            );
            res.status(200).json(result);
            return;
          }

          case "webhook.add": {
            const input = webhookAddSchema.parse(req.body ?? {});
            const id = `wh_${crypto.randomBytes(12).toString("hex")}`;
            const secret = `whsec_${crypto.randomBytes(24).toString("hex")}`;
            const events = input.events
              ? input.events
                  .split(",")
                  .map((e) => e.trim())
                  .filter(Boolean)
              : [
                  "order.processing",
                  "order.in_progress",
                  "order.completed",
                  "order.partial",
                  "order.canceled",
                  "refill.completed",
                  "refill.rejected",
                ];
            let acctMap = webhooksByAccount.get(auth.accountId);
            if (!acctMap) {
              acctMap = new Map();
              webhooksByAccount.set(auth.accountId, acctMap);
            }
            const entry: WebhookEntry = {
              id,
              accountId: auth.accountId,
              url: input.url,
              events,
              secret,
              createdAt: new Date().toISOString(),
            };
            acctMap.set(id, entry);
            res.status(200).json({
              id: entry.id,
              webhook_id: entry.id,
              url: entry.url,
              events: entry.events,
              secret: entry.secret,
              created_at: entry.createdAt,
            });
            return;
          }

          case "webhook.remove": {
            const input = webhookRemoveSchema.parse(req.body ?? {});
            const acctMap = webhooksByAccount.get(auth.accountId);
            const deleted = acctMap?.delete(input.id) ?? false;
            res.status(200).json({ ok: true, id: input.id, deleted });
            return;
          }

          case "webhook.list": {
            const acctMap = webhooksByAccount.get(auth.accountId);
            const items = acctMap
              ? Array.from(acctMap.values()).map(({ id, url, events, createdAt }) => ({
                  id,
                  webhook_id: id,
                  url,
                  events,
                  created_at: createdAt,
                }))
              : [];
            res.status(200).json({ items });
            return;
          }

          default: {
            throw new ApiError(`Unsupported action: ${String(action)}`, "INVALID_ACTION", 400);
          }
        }
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
