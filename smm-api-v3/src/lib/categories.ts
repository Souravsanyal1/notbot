export const SUPPORTED_CATEGORIES = [
  { name: "Instagram Followers", slug: "instagram-followers", sortOrder: 1 },
  { name: "YouTube Views", slug: "youtube-views", sortOrder: 2 },
  { name: "TikTok Likes", slug: "tiktok-likes", sortOrder: 3 },
  { name: "Facebook Followers", slug: "facebook-followers", sortOrder: 4 },
  { name: "Telegram Members", slug: "telegram-members", sortOrder: 5 },
  { name: "YouTube Subscribers", slug: "youtube-subscribers", sortOrder: 6 },
] as const;

export const SUPPORTED_CATEGORY_NAMES: readonly string[] = SUPPORTED_CATEGORIES.map((c) => c.name);

export const SUPPORTED_CATEGORY_SET = new Set<string>(SUPPORTED_CATEGORY_NAMES);

export function isSupportedCategory(name: string): boolean {
  return SUPPORTED_CATEGORY_SET.has(name);
}
