import { PrismaClient } from "@prisma/client";
import { SUPPORTED_CATEGORIES } from "../src/lib/categories.js";

/**
 * Seeds ONLY the 6 canonical supported categories.
 * Does NOT invent providers, credentials, or external service IDs.
 */
async function main(): Promise<void> {
  const prisma = new PrismaClient();
  try {
    for (const cat of SUPPORTED_CATEGORIES) {
      await prisma.serviceCategory.upsert({
        where: { slug: cat.slug },
        update: { name: cat.name, sortOrder: cat.sortOrder, isActive: true },
        create: { name: cat.name, slug: cat.slug, sortOrder: cat.sortOrder, isActive: true },
      });
    }
    console.log(`Seeded ${SUPPORTED_CATEGORIES.length} supported categories.`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
