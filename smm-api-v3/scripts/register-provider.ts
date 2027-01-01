import { PrismaClient, ProviderAdapterType } from "@prisma/client";
import { encryptSecret } from "../src/lib/crypto.js";

function parseArgs(argv: string[]): Map<string, string> {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true";
      args.set(key, val);
    }
  }
  return args;
}

async function main(): Promise<void> {
  const encKey = process.env.PROVIDER_ENCRYPTION_KEY;
  if (!encKey || !/^[0-9a-fA-F]{64}$/.test(encKey)) {
    console.error("Set PROVIDER_ENCRYPTION_KEY (64 hex chars / 32 bytes) before running this script.");
    process.exit(1);
  }

  const args = parseArgs(process.argv.slice(2));
  const code = args.get("code")?.trim();
  const name = args.get("name")?.trim();
  const apiUrl = args.get("url")?.trim();
  const adapterRaw = (args.get("adapter") ?? "STANDARD_V2").trim().toUpperCase();
  const timeoutMs = Number(args.get("timeout-ms") ?? "25000");
  // Prefer reading the raw provider API key from an env var so it isn't leaked via shell history.
  const apiKey = process.env.PROVIDER_API_KEY?.trim();

  if (!code || !name || !apiUrl || !apiKey) {
    console.error(
      "Usage: PROVIDER_API_KEY=... tsx scripts/register-provider.ts --code my_provider --name \"My Provider\" --url https://provider.example/api/v2 [--adapter STANDARD_V2|NOTPANEL_V3] [--timeout-ms 25000]",
    );
    process.exit(1);
  }

  const adapter: ProviderAdapterType =
    adapterRaw === "NOTPANEL_V3" ? ProviderAdapterType.NOTPANEL_V3 : ProviderAdapterType.STANDARD_V2;
  const apiKeyEncrypted = encryptSecret(apiKey, encKey);

  const prisma = new PrismaClient();
  try {
    const provider = await prisma.provider.upsert({
      where: { code },
      update: { name, apiUrl, adapter, apiKeyEncrypted, timeoutMs, isActive: true },
      create: { code, name, apiUrl, adapter, apiKeyEncrypted, timeoutMs, isActive: true },
      select: { id: true, code: true, name: true, apiUrl: true, adapter: true, timeoutMs: true, isActive: true },
    });

    console.log(JSON.stringify(provider, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
