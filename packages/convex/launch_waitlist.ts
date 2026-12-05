import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import { isE164 } from "./lib/phone";
import { resolveLocale } from "./lib/locale";
import { takeRateLimitSlot } from "./lib/rate_limit";

/**
 * iPhone launch waitlist: numbers left on keeplas.com while the iOS app is in
 * App Store review. Not account data (no user exists yet), so these are plain
 * internal functions behind the secret-checked `/launch-waitlist` route, not
 * audited mutations. On launch day `dispatch.notifyLaunchWaitlist` messages
 * each number once on WhatsApp.
 */

const SIGNUPS_PER_IP_PER_HOUR = 5;

export const join = internalMutation({
  args: { phoneNumber: v.string(), language: v.string(), ip: v.string() },
  returns: v.union(
    v.literal("joined"),
    v.literal("already_joined"),
    v.literal("invalid_phone"),
    v.literal("rate_limited"),
  ),
  handler: async (ctx, args) => {
    const phoneNumber = args.phoneNumber.trim();
    if (!isE164(phoneNumber)) return "invalid_phone";

    const existing = await ctx.db
      .query("launch_waitlist")
      .withIndex("by_phone", (q) => q.eq("phoneNumber", phoneNumber))
      .unique();
    if (existing) return "already_joined";

    if (
      !(await takeRateLimitSlot(
        ctx,
        `launch_waitlist:${args.ip}`,
        SIGNUPS_PER_IP_PER_HOUR,
      ))
    ) {
      return "rate_limited";
    }

    await ctx.db.insert("launch_waitlist", {
      phoneNumber,
      language: resolveLocale(args.language),
      createdAt: Date.now(),
    });
    return "joined";
  },
});

/** The next numbers still waiting for the launch message, oldest first. */
export const pendingBatch = internalQuery({
  args: { limit: v.number() },
  handler: (ctx, args) =>
    ctx.db
      .query("launch_waitlist")
      .withIndex("by_notified_at", (q) => q.eq("notifiedAt", undefined))
      .take(args.limit),
});

/**
 * Marks a number as messaged, whatever the outcome, so a rejected send is
 * never retried in a loop; `notifyResult` keeps the reason for follow-up.
 */
export const markNotified = internalMutation({
  args: { id: v.id("launch_waitlist"), result: v.string() },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.id, {
      notifiedAt: Date.now(),
      notifyResult: args.result,
    });
  },
});
