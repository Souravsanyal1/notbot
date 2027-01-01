import type { PrismaClient } from "@prisma/client";

export interface WebhookRecord {
  id: string;
  accountId: string;
  url: string;
  events: string[];
  secret: string;
  createdAt: Date;
}

export interface WebhookRepository {
  create(entry: Omit<WebhookRecord, "createdAt"> & { createdAt?: Date }): Promise<WebhookRecord>;
  listByAccount(accountId: string): Promise<Array<Omit<WebhookRecord, "secret">>>;
  remove(accountId: string, id: string): Promise<boolean>;
}

export function createPrismaWebhookRepository(prisma: PrismaClient): WebhookRepository {
  return {
    async create(entry) {
      const created = await prisma.webhook.create({
        data: {
          id: entry.id,
          accountId: entry.accountId,
          url: entry.url,
          events: entry.events,
          secret: entry.secret,
          isActive: true,
        },
        select: {
          id: true,
          accountId: true,
          url: true,
          events: true,
          secret: true,
          createdAt: true,
        },
      });
      return created;
    },

    async listByAccount(accountId) {
      return prisma.webhook.findMany({
        where: { accountId, isActive: true },
        select: {
          id: true,
          accountId: true,
          url: true,
          events: true,
          createdAt: true,
        },
        orderBy: { createdAt: "asc" },
      });
    },

    async remove(accountId, id) {
      const res = await prisma.webhook.deleteMany({
        where: { id, accountId },
      });
      return res.count > 0;
    },
  };
}

export function createInMemoryWebhookRepository(): WebhookRepository {
  const byAccount = new Map<string, Map<string, WebhookRecord>>();

  return {
    async create(entry) {
      const record: WebhookRecord = {
        id: entry.id,
        accountId: entry.accountId,
        url: entry.url,
        events: entry.events,
        secret: entry.secret,
        createdAt: entry.createdAt ?? new Date(),
      };
      let acctMap = byAccount.get(entry.accountId);
      if (!acctMap) {
        acctMap = new Map();
        byAccount.set(entry.accountId, acctMap);
      }
      acctMap.set(entry.id, record);
      return record;
    },

    async listByAccount(accountId) {
      const acctMap = byAccount.get(accountId);
      if (!acctMap) return [];
      return Array.from(acctMap.values()).map(({ id, accountId: aId, url, events, createdAt }) => ({
        id,
        accountId: aId,
        url,
        events,
        createdAt,
      }));
    },

    async remove(accountId, id) {
      const acctMap = byAccount.get(accountId);
      return acctMap?.delete(id) ?? false;
    },
  };
}
