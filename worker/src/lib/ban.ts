/** better-auth's rule: a ban without an end date is permanent; one whose date has passed is over. */
export function isBanned(
  user: { banned: boolean | null; banExpires: Date | null },
  now = new Date(),
): boolean {
  return !!user.banned && (!user.banExpires || user.banExpires >= now);
}
