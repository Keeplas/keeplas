import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internal } from "../_generated/api";
import { makeT } from "./test.helpers";

// When the Infobip account runs out of credits, every WhatsApp send (login
// codes included) is rejected while the API still answers 2xx. Ops must hear
// about it by email instead of finding out from locked-out users.

type Email = { to: string[]; idempotencyKey: string | null };

function stubInfobip(statusName: string, groupName: string): Email[] {
  const emails: Email[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      if (url === "https://api.resend.com/emails") {
        emails.push({
          to: JSON.parse(init.body as string).to,
          idempotencyKey: new Headers(init.headers).get("Idempotency-Key"),
        });
        return new Response(JSON.stringify({ id: "email_1" }));
      }
      return new Response(
        JSON.stringify({
          messages: [{ status: { groupName, name: statusName } }],
        }),
      );
    }),
  );
  return emails;
}

const sendOtp = () =>
  makeT().action(internal.dispatch.sendWhatsAppOtp, {
    phoneNumber: "+254711804099",
    code: "123456",
  });

describe("Infobip out-of-credits alert", () => {
  beforeEach(() => {
    process.env.INFOBIP_BASE_URL = "infobip.test";
    process.env.INFOBIP_API_KEY = "key";
    process.env.INFOBIP_WHATSAPP_SENDER = "33100000000";
    process.env.RESEND_API_KEY = "re_key";
    process.env.RESEND_FROM_EMAIL = "Keeplas <noreply@keeplas.test>";
    process.env.OPS_ALERT_EMAIL = "ops@keeplas.test";
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.RESEND_API_KEY;
    delete process.env.RESEND_FROM_EMAIL;
    delete process.env.OPS_ALERT_EMAIL;
  });

  it("emails ops once per hour when Infobip has no credits", async () => {
    const emails = stubInfobip("REJECTED_NOT_ENOUGH_CREDITS", "REJECTED");

    expect(await sendOtp()).toBe("rejected:REJECTED_NOT_ENOUGH_CREDITS");
    await sendOtp();

    expect(emails).toHaveLength(2);
    expect(emails[0].to).toEqual(["ops@keeplas.test"]);
    // Same key within the hour: Resend delivers only the first one.
    expect(emails[0].idempotencyKey).toMatch(/^infobip-no-credits\//);
    expect(emails[1].idempotencyKey).toBe(emails[0].idempotencyKey);
  });

  it("sends no alert for other rejections", async () => {
    const emails = stubInfobip(
      "REJECTED_DESTINATION_NOT_REGISTERED",
      "REJECTED",
    );
    await sendOtp();
    expect(emails).toEqual([]);
  });
});
