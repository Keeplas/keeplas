import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internal } from "../_generated/api";
import { makeT, type TestConvex } from "./test.helpers";

// The keeplas.com "iPhone app coming soon" popup leaves a phone number; the
// website forwards it here, and on launch day `notifyLaunchWaitlist` sends
// each number the App Store link on WhatsApp, once.

const SECRET = "waitlist_test_secret";

function join(
  t: TestConvex,
  body: Record<string, unknown>,
  secret: string | null = SECRET,
) {
  return t.fetch("/launch-waitlist", {
    method: "POST",
    headers: secret ? { "x-keeplas-waitlist-secret": secret } : {},
    body: JSON.stringify(body),
  });
}

function rows(t: TestConvex) {
  return t.run((ctx) => ctx.db.query("launch_waitlist").collect());
}

describe("POST /launch-waitlist", () => {
  beforeEach(() => {
    process.env.LAUNCH_WAITLIST_SECRET = SECRET;
  });

  it("rejects a request without the shared secret", async () => {
    const t = makeT();
    const body = { phoneNumber: "+33611111111", language: "fr", ip: "1.1.1.1" };

    expect((await join(t, body, null)).status).toBe(401);
    expect((await join(t, body, "wrong")).status).toBe(401);
    expect(await rows(t)).toHaveLength(0);
  });

  it("rejects a malformed number", async () => {
    const t = makeT();

    const res = await join(t, {
      phoneNumber: "0611",
      language: "en",
      ip: "1.1.1.1",
    });

    expect(res.status).toBe(400);
    expect(await rows(t)).toHaveLength(0);
  });

  it("stores a new number once and says whether it was new", async () => {
    const t = makeT();
    const body = { phoneNumber: "+33611111111", language: "fr", ip: "1.1.1.1" };

    const first = await join(t, body);
    const second = await join(t, { ...body, ip: "2.2.2.2" });

    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ status: "joined" });
    expect(await second.json()).toEqual({ status: "already_joined" });
    const stored = await rows(t);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      phoneNumber: "+33611111111",
      language: "fr",
    });
  });

  it("falls back to English for an unknown language", async () => {
    const t = makeT();

    await join(t, {
      phoneNumber: "+12025550101",
      language: "de",
      ip: "1.1.1.1",
    });

    expect((await rows(t))[0]?.language).toBe("en");
  });

  it("throttles one IP after 5 sign-ups an hour", async () => {
    const t = makeT();
    for (let i = 0; i < 5; i++) {
      const res = await join(t, {
        phoneNumber: `+3361111111${i}`,
        language: "en",
        ip: "9.9.9.9",
      });
      expect(res.status).toBe(200);
    }

    const sixth = await join(t, {
      phoneNumber: "+33611111119",
      language: "en",
      ip: "9.9.9.9",
    });

    expect(sixth.status).toBe(429);
    expect(await rows(t)).toHaveLength(5);
  });
});

type Sent = { to: string; templateName: string; language: string };

function captureWhatsApp(): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith("/whatsapp/1/message/template")) {
        const message = JSON.parse(init.body as string).messages[0];
        sent.push({
          to: message.to,
          templateName: message.content.templateName,
          language: message.content.language,
        });
      }
      return new Response(JSON.stringify({}));
    }),
  );
  return sent;
}

describe("notifyLaunchWaitlist", () => {
  beforeEach(() => {
    process.env.INFOBIP_BASE_URL = "infobip.test";
    process.env.INFOBIP_API_KEY = "key";
    process.env.INFOBIP_WHATSAPP_SENDER = "33100000000";
    process.env.WHATSAPP_IOS_LAUNCH_TEMPLATE_NAME = "keeplas_ios_launch_en";
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.WHATSAPP_IOS_LAUNCH_TEMPLATE_NAME;
  });

  async function seed(t: TestConvex, phoneNumber: string, language: string) {
    await t.mutation(internal.launch_waitlist.join, {
      phoneNumber,
      language,
      ip: phoneNumber,
    });
  }

  it("sends each number the template in its language, then marks it notified", async () => {
    const sent = captureWhatsApp();
    const t = makeT();
    await seed(t, "+33611111111", "fr");
    await seed(t, "+12025550101", "en");

    await t.action(internal.dispatch.notifyLaunchWaitlist, {});

    expect(sent).toEqual([
      {
        to: "33611111111",
        templateName: "keeplas_ios_launch_fr",
        language: "fr",
      },
      {
        to: "12025550101",
        templateName: "keeplas_ios_launch_en",
        language: "en",
      },
    ]);
    for (const row of await rows(t)) {
      expect(row.notifiedAt).toEqual(expect.any(Number));
      expect(row.notifyResult).toBe("sent");
    }
  });

  it("never messages a number twice", async () => {
    const sent = captureWhatsApp();
    const t = makeT();
    await seed(t, "+33611111111", "fr");

    await t.action(internal.dispatch.notifyLaunchWaitlist, {});
    await t.action(internal.dispatch.notifyLaunchWaitlist, {});

    expect(sent).toHaveLength(1);
  });

  it("refuses to run before the approved template is configured", async () => {
    const sent = captureWhatsApp();
    delete process.env.WHATSAPP_IOS_LAUNCH_TEMPLATE_NAME;
    const t = makeT();
    await seed(t, "+33611111111", "fr");

    await expect(
      t.action(internal.dispatch.notifyLaunchWaitlist, {}),
    ).rejects.toThrow(/WHATSAPP_IOS_LAUNCH_TEMPLATE_NAME/);
    expect(sent).toHaveLength(0);
    expect((await rows(t))[0]?.notifiedAt).toBeUndefined();
  });
});
