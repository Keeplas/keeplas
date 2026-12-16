"use node";

import { type ObjectType, v } from "convex/values";
import { type ActionCtx, internalAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { Doc, Id } from "./_generated/dataModel";
import { formatSenderIdentity } from "./lib/identity";
import { requireEnv } from "./lib/require_env";
import { signLifeCheckToken } from "./lib/life_check_token";
import {
  type Locale,
  resolveLocale,
  userLanguageForLocale,
} from "./lib/locale";
import { isNotificationsPaused } from "./lib/pause";
import { verifiedChannels } from "./lib/identity";

const CHANNEL_TYPE = v.union(
  v.literal("push"),
  v.literal("email"),
  v.literal("whatsapp"),
);

interface DispatchContext {
  cycle: Doc<"life_check_cycles">;
  user: Doc<"users">;
  pushTokens: string[];
}

/**
 * Out-of-band sender for a Life Check cycle. Picks the right driver based
 * on `channelType` and gracefully no-ops when the matching API credentials
 * are missing — so cycles still progress through the schedule even in dev
 * environments without external integrations wired up.
 */
export const sendChannel = internalAction({
  args: {
    cycleId: v.id("life_check_cycles"),
    channelType: CHANNEL_TYPE,
  },
  handler: async (ctx, args) => {
    const dispatch: DispatchContext | null = await ctx.runQuery(
      internal.life_check.getDispatchContext,
      { cycleId: args.cycleId },
    );
    if (!dispatch) return;

    if (
      dispatch.cycle.status === "validated" ||
      dispatch.cycle.status === "cancelled"
    ) {
      return;
    }

    let response: string | undefined;

    if (isNotificationsPaused()) {
      // Kill switch: leave a trace on the cycle instead of silently dropping.
      response = "paused";
    } else {
      try {
        switch (args.channelType) {
          case "push":
            response = await sendPush(ctx, dispatch);
            break;
          case "email":
            response = await sendEmail(dispatch);
            break;
          case "whatsapp":
            response = await sendWhatsApp(dispatch);
            break;
        }
      } catch (error) {
        response = `error:${error instanceof Error ? error.message : String(error)}`;
      }
    }

    await ctx.runMutation(internal.life_check.recordChannelAttempt, {
      cycleId: args.cycleId,
      channelType: args.channelType,
      response,
    });
  },
});

/** Life Check push to the owner's phones. */
async function sendPush(
  ctx: ActionCtx,
  { user, pushTokens }: DispatchContext,
): Promise<string> {
  const copy = LIFE_CHECK_PUSH_COPY[resolveLocale(user.language)];
  return await sendExpoPush(ctx, pushTokens, {
    title: copy.title,
    body: copy.body(user.name),
    url: "/life-check",
  });
}

// How long the one-click confirm link stays valid after it's sent. Comfortably
// covers the 7-day check-in window (reminders keep issuing fresh tokens) while
// bounding how long a leaked link could reset a later cycle.
const CONFIRM_TOKEN_TTL_MS = 10 * 24 * 60 * 60 * 1000;

/**
 * Build the one-click confirmation URL. Always points at the Next.js app
 * (APP_URL) so user-facing emails never expose the raw Convex deployment
 * origin. The confirm page calls `life_check.confirmFromEmailToken`
 * server-side, which verifies the HMAC token without requiring a logged-in
 * session.
 */
async function buildConfirmUrl(
  cycleId: Id<"life_check_cycles">,
  userId: Id<"users">,
): Promise<string> {
  const base = requireEnv("APP_URL");
  const token = await signLifeCheckToken({
    cycleId,
    userId,
    exp: Date.now() + CONFIRM_TOKEN_TTL_MS,
  });
  return `${base}/life-check/confirm?token=${token}`;
}

async function sendEmail({ cycle, user }: DispatchContext): Promise<string> {
  if (!user.email) return "no_email";
  const { email } = verifiedChannels(user);
  if (!email) return "email_unverified";

  const verifyUrl = await buildConfirmUrl(cycle._id, user._id);
  const locale = resolveLocale(user.language);
  const copy = LIFE_CHECK_EMAIL_COPY[locale];

  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.warn(
      `[life_check_email] Resend not configured; confirm URL = ${verifyUrl}`,
    );
    return "resend_not_configured";
  }

  const from = requireEnv("RESEND_FROM_EMAIL");

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from,
      to: [email],
      subject: copy.subject,
      html: lifeCheckEmailHtml(user.name, verifyUrl, locale),
      text: copy.text(user.name, verifyUrl),
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`resend ${res.status}: ${text.slice(0, 120)}`);
  }
  return "sent";
}

/**
 * Single transport for outbound WhatsApp template messages via Infobip.
 * Returns "whatsapp_not_configured" when credentials are absent so callers
 * can degrade gracefully in dev; throws on a non-2xx Infobip response.
 *
 * Infobip API: POST {baseUrl}/whatsapp/1/message/template
 * Auth: `Authorization: App {apiKey}`
 */
async function sendWhatsAppTemplate(args: {
  to: string;
  templateName: string;
  language: string;
  placeholders?: string[];
  // Dynamic URL-button suffix(es), in button order. Required when a template
  // has a "Click to URL" button with a trailing {{1}} placeholder (e.g. the
  // invitation token appended to https://app.keeplas.com/invite/).
  buttons?: { type: "URL" | "QUICK_REPLY"; parameter: string }[];
}): Promise<string> {
  const baseUrl = process.env.INFOBIP_BASE_URL;
  const apiKey = process.env.INFOBIP_API_KEY;
  const sender = process.env.INFOBIP_WHATSAPP_SENDER;
  if (!baseUrl || !apiKey || !sender) return "whatsapp_not_configured";

  // Infobip's dashboard hands out the base URL as a bare host
  // (e.g. "d83lev.api.infobip.com"); fetch() requires an absolute URL, so
  // default to https:// when no scheme is present.
  const root = baseUrl.replace(/\/$/, "");
  const origin = /^https?:\/\//i.test(root) ? root : `https://${root}`;

  const res = await fetch(`${origin}/whatsapp/1/message/template`, {
    method: "POST",
    headers: {
      Authorization: `App ${apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      messages: [
        {
          from: sender,
          to: args.to.replace(/^\+/, ""),
          content: {
            templateName: args.templateName,
            templateData: {
              body: { placeholders: args.placeholders ?? [] },
              ...(args.buttons ? { buttons: args.buttons } : {}),
            },
            language: args.language,
          },
        },
      ],
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`whatsapp ${res.status}: ${text.slice(0, 120)}`);
  }

  // HTTP 2xx only means Infobip accepted the request — the per-message status
  // tells us whether it was actually queued for delivery or rejected (wrong /
  // unapproved template, number not on WhatsApp, outside the 24h session
  // window, ...). Surface it so a rejected send isn't silently logged as "sent".
  const body = (await res.json().catch(() => null)) as {
    messages?: {
      status?: { groupName?: string; name?: string; description?: string };
    }[];
  } | null;
  const status = body?.messages?.[0]?.status;
  if (!status?.name) return "sent";
  const group = (status.groupName ?? "").toUpperCase();
  if (group === "REJECTED" || group === "UNDELIVERABLE") {
    if (status.name === "REJECTED_NOT_ENOUGH_CREDITS") {
      await alertInfobipOutOfCredits();
    }
    return `rejected:${status.name}${status.description ? ` (${status.description})` : ""}`;
  }
  return status.name.toLowerCase();
}

/**
 * An empty Infobip balance rejects every WhatsApp send, login codes included,
 * while the API still answers 2xx — so nothing else surfaces it. Emails
 * OPS_ALERT_EMAIL; the hourly Resend idempotency key caps it at one email per
 * hour however many sends fail. Best-effort: never masks the send's result.
 */
async function alertInfobipOutOfCredits(): Promise<void> {
  console.error("[whatsapp] Infobip rejected a send: not enough credits");
  const to = process.env.OPS_ALERT_EMAIL;
  const apiKey = process.env.RESEND_API_KEY;
  if (!to || !apiKey) return;
  const hour = new Date().toISOString().slice(0, 13); // e.g. 2026-12-16T08
  const text = `Infobip rejected a WhatsApp send with REJECTED_NOT_ENOUGH_CREDITS (first seen in the hour starting ${hour}:00 UTC). All WhatsApp messages are failing: phone accounts cannot receive their login code. Top up the Infobip balance.`;
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": `infobip-no-credits/${hour}`,
      },
      body: JSON.stringify({
        from: requireEnv("RESEND_FROM_EMAIL"),
        to: [to],
        subject: "[Keeplas] Infobip out of credits: WhatsApp sends failing",
        text,
      }),
    });
    // 409 = this hour's alert was already sent.
    if (!res.ok && res.status !== 409) {
      console.error(`[whatsapp] credit alert email failed: ${res.status}`);
    }
  } catch (error) {
    console.error("[whatsapp] credit alert email failed", error);
  }
}

async function sendWhatsApp({ user }: DispatchContext): Promise<string> {
  if (!user.phoneNumber) return "no_phone";
  const { phoneNumber } = verifiedChannels(user);
  if (!phoneNumber) return "phone_unverified";
  const locale = resolveLocale(user.language);
  return sendWhatsAppTemplate({
    to: phoneNumber,
    templateName: localizedTemplateName(
      process.env.WHATSAPP_LIFE_CHECK_TEMPLATE_NAME,
      "keeplas_life_check",
      locale,
    ),
    language: locale,
    // The template carries a single "I'm well" QUICK_REPLY button; Infobip
    // rejects the send (error 7008, UNDELIVERABLE_REJECTED_OPERATOR) unless we
    // echo it back. The payload is irrelevant to us — any reply maps to the
    // user by phone in validateFromWhatsApp — but it must be present.
    buttons: [{ type: "QUICK_REPLY", parameter: "im_well" }],
  });
}

/**
 * Out-of-band delivery of a 6-digit OTP via WhatsApp (Infobip transport).
 * Uses an authentication-category template (configurable via
 * WHATSAPP_OTP_TEMPLATE_NAME). WhatsApp authentication templates require the
 * code in BOTH the body placeholder AND the copy-code button parameter —
 * omitting the button yields Infobip error 7008 ("Failed to match template
 * parameters"). Per Meta convention the copy-code button is sent as type
 * "URL". Falls back to a console log in dev when credentials are missing so
 * manual testing remains possible.
 */
export const sendWhatsAppOtp = internalAction({
  args: {
    phoneNumber: v.string(),
    code: v.string(),
    language: v.optional(v.string()),
  },
  handler: async (_ctx, args) => {
    const locale = resolveLocale(args.language);
    const result = await sendWhatsAppTemplate({
      to: args.phoneNumber,
      templateName: localizedTemplateName(
        process.env.WHATSAPP_OTP_TEMPLATE_NAME,
        "keeplas_otp",
        locale,
      ),
      language: locale,
      placeholders: [args.code],
      buttons: [{ type: "URL", parameter: args.code }],
    });
    if (result === "whatsapp_not_configured") {
      console.warn(
        `[whatsapp_otp] credentials missing; OTP for ${args.phoneNumber} = ${args.code}`,
      );
    }
    return result;
  },
});

/**
 * WhatsApp invitation to a trusted contact (additive — email via Resend
 * stays the primary channel). Utility template `keeplas_invite_tc_en`:
 * body placeholder = inviter name; the "Click to URL" button appends the
 * invitation token to https://app.keeplas.com/invite/. No-op when the
 * Infobip credentials are missing.
 */
export const sendInvitationWhatsApp = internalAction({
  args: {
    phoneNumber: v.string(),
    inviterName: v.string(),
    invitationToken: v.string(),
    language: v.optional(v.string()),
  },
  handler: async (_ctx, args) => {
    if (isNotificationsPaused()) return "paused";
    const locale = resolveLocale(args.language);
    return sendWhatsAppTemplate({
      to: args.phoneNumber,
      templateName: localizedTemplateName(
        process.env.WHATSAPP_TC_INVITE_TEMPLATE_NAME,
        "keeplas_invite_tc",
        locale,
      ),
      language: locale,
      placeholders: [args.inviterName],
      buttons: [{ type: "URL", parameter: args.invitationToken }],
    });
  },
});

/**
 * WhatsApp availability re-confirmation nudge to a trusted contact whose
 * availability check is stale/missing. Utility template
 * `keeplas_tc_reconfirm_en` (`_fr` variant auto-selected by locale): body
 * placeholder = vault owner name; static URL button (no parameter). No-op when
 * Infobip is not configured.
 */
export const sendReconfirmWhatsApp = internalAction({
  args: {
    phoneNumber: v.string(),
    ownerName: v.string(),
    language: v.optional(v.string()),
  },
  handler: async (_ctx, args) => {
    if (isNotificationsPaused()) return "paused";
    const locale = resolveLocale(args.language);
    return sendWhatsAppTemplate({
      to: args.phoneNumber,
      templateName: localizedTemplateName(
        process.env.WHATSAPP_TC_RECONFIRM_TEMPLATE_NAME,
        "keeplas_tc_reconfirm",
        locale,
      ),
      language: locale,
      placeholders: [args.ownerName],
    });
  },
});

/**
 * Out-of-band delivery of a 6-digit OTP via email (Resend). `purpose` picks
 * the copy: a passwordless sign-in (email_auth), the login step-up of a
 * password account (login_otp) or an email added in Settings
 * (email_verification). No-ops with a console log in dev when Resend is
 * unconfigured so manual testing remains possible.
 */
export const sendEmailOtp = internalAction({
  args: {
    email: v.string(),
    code: v.string(),
    purpose: v.union(
      v.literal("sign_in"),
      v.literal("password_login"),
      v.literal("verify_email"),
    ),
    language: v.optional(v.string()),
  },
  handler: async (_ctx, args) => {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      console.warn(
        `[login_otp] Resend not configured; OTP for ${args.email} = ${args.code}`,
      );
      return "resend_not_configured";
    }
    const from = requireEnv("RESEND_FROM_EMAIL");
    const copy = EMAIL_OTP_COPY[resolveLocale(args.language)][args.purpose];
    const code = escapeHtml(args.code);
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: [args.email],
        subject: copy.subject,
        html: otpEmailHtml(code, copy),
        text: copy.text(args.code),
      }),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Resend ${res.status}: ${text.slice(0, 200)}`);
    }
    return "sent";
  },
});

function localizedTemplateName(
  configuredName: string | undefined,
  baseName: string,
  locale: Locale,
): string {
  const fallback = `${baseName}_${locale}`;
  if (!configuredName) return fallback;
  if (locale === "en") return configuredName.replace(/_fr$/i, "_en");
  if (/_en$/i.test(configuredName))
    return configuredName.replace(/_en$/i, "_fr");
  if (/_fr$/i.test(configuredName)) return configuredName;
  return `${configuredName}_fr`;
}

const LIFE_CHECK_PUSH_COPY = {
  en: {
    title: "Keeplas Life Check",
    body: (name: string | undefined) =>
      `${name ?? "Hi"}, please confirm you are well.`,
  },
  fr: {
    title: "Vérification Keeplas",
    body: (name: string | undefined) =>
      `${name ?? "Bonjour"}, confirmez que vous allez bien.`,
  },
} satisfies Record<Locale, { title: string; body: (name?: string) => string }>;

interface OtpEmailCopy {
  subject: string;
  intro: string;
  expiry: string;
  text: (code: string) => string;
}

const SIGN_IN_OTP_COPY = {
  en: {
    subject: "Your Keeplas login code",
    intro: "Use this code to finish signing in to Keeplas:",
    expiry:
      "This code expires in 10 minutes. If you didn't try to sign in, you can ignore this email.",
    text: (code: string) =>
      `Your Keeplas login code is ${code}. It expires in 10 minutes.`,
  },
  fr: {
    subject: "Votre code de connexion Keeplas",
    intro: "Utilisez ce code pour terminer votre connexion à Keeplas :",
    expiry:
      "Ce code expire dans 10 minutes. Si vous n'avez pas tenté de vous connecter, ignorez cet e-mail.",
    text: (code: string) =>
      `Votre code de connexion Keeplas est ${code}. Il expire dans 10 minutes.`,
  },
} satisfies Record<Locale, OtpEmailCopy>;

const EMAIL_OTP_COPY = {
  en: {
    sign_in: SIGN_IN_OTP_COPY.en,
    password_login: {
      ...SIGN_IN_OTP_COPY.en,
      expiry:
        "This code expires in 10 minutes. If you didn't try to sign in, change your password.",
    },
    verify_email: {
      subject: "Confirm your email for Keeplas",
      intro: "Use this code to confirm this email address in Keeplas:",
      expiry:
        "This code expires in 10 minutes. If you didn't add this address, you can ignore this email.",
      text: (code: string) =>
        `Your Keeplas code to confirm this email address is ${code}. It expires in 10 minutes.`,
    },
  },
  fr: {
    sign_in: SIGN_IN_OTP_COPY.fr,
    password_login: {
      ...SIGN_IN_OTP_COPY.fr,
      expiry:
        "Ce code expire dans 10 minutes. Si vous n'avez pas tenté de vous connecter, changez votre mot de passe.",
    },
    verify_email: {
      subject: "Confirmez votre adresse e-mail pour Keeplas",
      intro:
        "Utilisez ce code pour confirmer cette adresse e-mail dans Keeplas :",
      expiry:
        "Ce code expire dans 10 minutes. Si vous n'avez pas ajouté cette adresse, ignorez cet e-mail.",
      text: (code: string) =>
        `Votre code Keeplas pour confirmer cette adresse e-mail est ${code}. Il expire dans 10 minutes.`,
    },
  },
} satisfies Record<
  Locale,
  Record<"sign_in" | "password_login" | "verify_email", OtpEmailCopy>
>;

const LIFE_CHECK_EMAIL_COPY = {
  en: {
    subject: "Keeplas: your scheduled check-in",
    greeting: (name: string | undefined) => (name ? `Hi ${name},` : "Hi,"),
    body: "It's time for your scheduled Keeplas check-in. Tap the button below to confirm you're well and reset your countdown. No need to log in.",
    button: "I am well",
    fallback:
      "If you cannot use the button, open {{url}} in your browser. If you don't respond, Keeplas will keep reminding you, then begin your continuity protocol.",
    text: (name: string | undefined, url: string) =>
      `${name ? `Hi ${name},\n\n` : ""}It's time for your scheduled Keeplas check-in. Confirm you're well here: ${url}`,
  },
  fr: {
    subject: "Keeplas : votre vérification programmée",
    greeting: (name: string | undefined) =>
      name ? `Bonjour ${name},` : "Bonjour,",
    body: "C'est le moment de votre vérification programmée Keeplas. Appuyez sur le bouton ci-dessous pour confirmer que vous allez bien et réinitialiser le compte à rebours, sans vous connecter.",
    button: "Je vais bien",
    fallback:
      "Si le bouton ne fonctionne pas, ouvrez {{url}} dans votre navigateur. Sans réponse de votre part, Keeplas continuera les rappels, puis lancera votre protocole de continuité.",
    text: (name: string | undefined, url: string) =>
      `${name ? `Bonjour ${name},\n\n` : ""}C'est le moment de votre vérification programmée Keeplas. Confirmez que vous allez bien ici : ${url}`,
  },
} satisfies Record<
  Locale,
  {
    subject: string;
    greeting: (name?: string) => string;
    body: string;
    button: string;
    fallback: string;
    text: (name: string | undefined, url: string) => string;
  }
>;

function otpEmailHtml(code: string, copy: OtpEmailCopy) {
  return `<!DOCTYPE html><html><body style="font-family:system-ui;line-height:1.5;color:#1a1a1a;max-width:480px;margin:auto;padding:24px"><p>${copy.intro}</p><p style="font-size:28px;font-weight:700;letter-spacing:0.4em;text-align:center;margin:32px 0;padding:16px;background:#f5f5f7;border-radius:12px">${code}</p><p style="color:#666;font-size:13px">${copy.expiry}</p></body></html>`;
}

function lifeCheckEmailHtml(
  name: string | undefined,
  url: string,
  locale: Locale,
) {
  const copy = LIFE_CHECK_EMAIL_COPY[locale];
  const greeting = escapeHtml(copy.greeting(name));
  const fallback = copy.fallback.replace("{{url}}", url);
  return `<!DOCTYPE html><html><body style="font-family:system-ui;line-height:1.5;color:#1a1a1a;max-width:480px;margin:auto;padding:24px">
<p>${greeting}</p>
<p>${copy.body}</p>
<p style="margin:32px 0"><a href="${url}" style="display:inline-block;padding:12px 24px;background:#0b1f3b;color:#fff;text-decoration:none;border-radius:8px">${copy.button}</a></p>
<p style="color:#666;font-size:13px">${fallback}</p>
</body></html>`;
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) =>
    c === "&"
      ? "&amp;"
      : c === "<"
        ? "&lt;"
        : c === ">"
          ? "&gt;"
          : c === '"'
            ? "&quot;"
            : "&#39;",
  );
}

// ---------------------------------------------------------------------------
// Welcome message — fired once after onboarding completes (storeKeyBundle).
// Thanks the user, drives home that their 24 recovery words are the only key to
// their vault (we never see them), and nudges the 3 priority actions. Email via
// Resend (works today); WhatsApp via an Infobip utility template that must be
// provisioned + Meta-approved as an _en/_fr pair before it delivers — until
// then the send is a harmless no-op, exactly like the escalation templates.
// ---------------------------------------------------------------------------

// Prod hub; the WhatsApp template's static "Open Keeplas" URL button points here
// too (configured in the Infobip console), so keep them in sync.
const WELCOME_HUB_URL = "https://app.keeplas.com/hub";

const WELCOME_EMAIL_COPY = {
  en: {
    subject: "Welcome to Keeplas, and a word about your 24 words",
    greeting: (name: string | undefined) =>
      name ? `Hi ${name},` : "Hi there,",
    thanks:
      "Thank you for joining Keeplas. Your vault is now sealed and yours alone.",
    wordsTitle: "First, take care of your 24 words.",
    wordsBody:
      "Those 24 recovery words are the only key that encrypts your vault. We never see them, and we can't recover them for you. Your password only signs you in (and can be reset with these words); the words themselves can only ever be recovered through your trusted contacts. Write them down and keep them offline, somewhere safe, ideally in two separate places.",
    stepsTitle: "Then, finish setting up your continuity in 3 quick steps:",
    steps: [
      "🔑 Secure your 24 words: store them offline, away from your screen.",
      "👥 Invite a trusted contact: your safety net if you ever lose your words.",
      "🗂️ Add your first vault item: a password, a document, a letter for later.",
    ],
    button: "Finish setting up",
    closing: "You're in control of everything, always.",
    signoff: "The Keeplas team",
    text: (name: string | undefined, url: string) =>
      `${name ? `Hi ${name},` : "Hi there,"}\n\nThank you for joining Keeplas. Your vault is now sealed and yours alone.\n\nFirst, take care of your 24 words. Those 24 recovery words are the only key that encrypts your vault. We never see them, and we can't recover them for you. Keep them offline and safe.\n\nThen, finish setting up your continuity:\n1. Secure your 24 words.\n2. Invite a trusted contact.\n3. Add your first vault item.\n\nFinish setting up: ${url}\n\nThe Keeplas team`,
  },
  fr: {
    subject: "Bienvenue sur Keeplas, et un mot sur vos 24 mots",
    greeting: (name: string | undefined) =>
      name ? `Bonjour ${name},` : "Bonjour,",
    thanks:
      "Merci d'avoir rejoint Keeplas. Votre coffre est désormais scellé, et n'appartient qu'à vous.",
    wordsTitle: "D'abord, prenez soin de vos 24 mots.",
    wordsBody:
      "Ces 24 mots de récupération sont la seule clé qui chiffre votre coffre. Nous ne les voyons jamais et nous ne pouvons pas les récupérer à votre place. Votre mot de passe ne sert qu'à vous connecter (et peut être réinitialisé avec ces mots) ; les mots, eux, ne peuvent être récupérés que via vos contacts de confiance. Notez-les et conservez-les hors ligne, en lieu sûr, idéalement à deux endroits distincts.",
    stepsTitle: "Ensuite, finalisez votre continuité en 3 étapes rapides :",
    steps: [
      "🔑 Sécurisez vos 24 mots : conservez-les hors ligne, loin de votre écran.",
      "👥 Invitez un contact de confiance : votre filet de sécurité si vous perdez vos mots.",
      "🗂️ Ajoutez un premier élément au coffre : un mot de passe, un document, une lettre.",
    ],
    button: "Finaliser ma configuration",
    closing: "Vous gardez le contrôle de tout, à tout moment.",
    signoff: "L'équipe Keeplas",
    text: (name: string | undefined, url: string) =>
      `${name ? `Bonjour ${name},` : "Bonjour,"}\n\nMerci d'avoir rejoint Keeplas. Votre coffre est désormais scellé, et n'appartient qu'à vous.\n\nD'abord, prenez soin de vos 24 mots. Ces 24 mots de récupération sont la seule clé qui chiffre votre coffre. Nous ne les voyons jamais et nous ne pouvons pas les récupérer à votre place. Conservez-les hors ligne, en lieu sûr.\n\nEnsuite, finalisez votre continuité :\n1. Sécurisez vos 24 mots.\n2. Invitez un contact de confiance.\n3. Ajoutez un premier élément au coffre.\n\nFinaliser ma configuration : ${url}\n\nL'équipe Keeplas`,
  },
} satisfies Record<
  Locale,
  {
    subject: string;
    greeting: (name?: string) => string;
    thanks: string;
    wordsTitle: string;
    wordsBody: string;
    stepsTitle: string;
    steps: string[];
    button: string;
    closing: string;
    signoff: string;
    text: (name: string | undefined, url: string) => string;
  }
>;

function welcomeEmailHtml(
  name: string | undefined,
  url: string,
  locale: Locale,
) {
  const copy = WELCOME_EMAIL_COPY[locale];
  const greeting = escapeHtml(copy.greeting(name));
  const steps = copy.steps
    .map((s) => `<li style="margin:8px 0">${escapeHtml(s)}</li>`)
    .join("");
  return `<!DOCTYPE html><html><body style="font-family:system-ui;line-height:1.5;color:#1a1a1a;max-width:480px;margin:auto;padding:24px">
<p>${greeting}</p>
<p>${escapeHtml(copy.thanks)}</p>
<p style="font-weight:700;margin-top:24px">${escapeHtml(copy.wordsTitle)}</p>
<p>${escapeHtml(copy.wordsBody)}</p>
<p style="font-weight:700;margin-top:24px">${escapeHtml(copy.stepsTitle)}</p>
<ul style="padding-left:20px;margin:8px 0">${steps}</ul>
<p style="margin:32px 0"><a href="${url}" style="display:inline-block;padding:12px 24px;background:#0E2340;color:#fff;text-decoration:none;border-radius:8px">${escapeHtml(copy.button)}</a></p>
<p style="color:#666;font-size:13px">${escapeHtml(copy.closing)}<br>${escapeHtml(copy.signoff)}</p>
</body></html>`;
}

/**
 * Post-onboarding welcome email via Resend. Sibling of `sendEmailOtp`: no-ops
 * with a console log in dev when Resend is unconfigured, so manual onboarding
 * testing remains possible. Fired by `onboarding.storeKeyBundle`.
 */
export const sendWelcomeEmail = internalAction({
  args: {
    email: v.string(),
    name: v.optional(v.string()),
    language: v.optional(v.string()),
  },
  handler: async (_ctx, args) => {
    if (isNotificationsPaused()) return "paused";
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      console.warn(
        `[welcome] Resend not configured; welcome email skipped for ${args.email}`,
      );
      return "resend_not_configured";
    }
    const from = requireEnv("RESEND_FROM_EMAIL");
    const locale = resolveLocale(args.language);
    const copy = WELCOME_EMAIL_COPY[locale];
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: [args.email],
        subject: copy.subject,
        html: welcomeEmailHtml(args.name, WELCOME_HUB_URL, locale),
        text: copy.text(args.name, WELCOME_HUB_URL),
      }),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Resend ${res.status}: ${text.slice(0, 200)}`);
    }
    return "sent";
  },
});

/**
 * Post-onboarding welcome WhatsApp message (additive — email stays primary).
 * Utility template `keeplas_welcome_en` (`_fr` auto-selected by locale): body
 * placeholder = first name; static "Open Keeplas" URL button (no parameter,
 * pointing at WELCOME_HUB_URL, configured in Infobip). No-op when Infobip is
 * not configured OR the template isn't approved yet. Fired by
 * `onboarding.storeKeyBundle`.
 */
export const sendWelcomeWhatsApp = internalAction({
  args: {
    phoneNumber: v.string(),
    name: v.optional(v.string()),
    language: v.optional(v.string()),
  },
  handler: async (_ctx, args) => {
    if (isNotificationsPaused()) return "paused";
    const locale = resolveLocale(args.language);
    return sendWhatsAppTemplate({
      to: args.phoneNumber,
      templateName: localizedTemplateName(
        process.env.WHATSAPP_WELCOME_TEMPLATE_NAME,
        "keeplas_welcome",
        locale,
      ),
      language: locale,
      placeholders: [greetedName(args.name, locale)],
    });
  },
});

/**
 * Templates that greet "{{1}}": WhatsApp rejects an empty placeholder, so
 * fall back to a neutral word in the recipient's language.
 */
function greetedName(name: string | undefined, locale: Locale): string {
  return name?.trim() || (locale === "fr" ? "à vous" : "there");
}

// ---------------------------------------------------------------------------
// Setup-completion reminders — fired at day 3 and day 10 after onboarding by
// onboarding.sendSetupReminder, but ONLY for users who still haven't added a
// trusted contact and/or a vault item. The email adapts to what's missing and
// hardens its tone at day 10; the WhatsApp template is a single generic nudge
// (one _en/_fr pair to provision in Infobip). Same "none of us know when life
// takes a turn" framing as the rest of the continuity copy.
// ---------------------------------------------------------------------------

const REMINDER_STAGE = v.union(v.literal("day3"), v.literal("day10"));

const SETUP_REMINDER_COPY = {
  en: {
    subject: (urgent: boolean) =>
      urgent
        ? "Don't leave your legacy unfinished"
        : "Your Keeplas vault isn't protecting anyone yet",
    greeting: (name: string | undefined) =>
      name ? `Hi ${name},` : "Hi there,",
    intro: (urgent: boolean) =>
      urgent
        ? "It's been over a week, and your Keeplas vault still can't do its job. A few minutes now is all it takes to change that."
        : "You set up your Keeplas vault a few days ago, but it isn't protecting anyone yet.",
    stake:
      "None of us know when life will take a turn. The whole point of Keeplas is to be ready before that day, not after.",
    actionsTitle: "Here's what's left:",
    actionContacts:
      "👥 Invite a trusted contact. Without one, no one can ever recover your vault.",
    actionItems:
      "🗂️ Add your first vault item: a password, a document, instructions for the people you love.",
    button: "Finish securing my vault",
    signoff: "The Keeplas team",
    text: (
      name: string | undefined,
      url: string,
      missingContacts: boolean,
      missingItems: boolean,
    ) => {
      const lines = [
        missingContacts &&
          "- Invite a trusted contact. Without one, no one can ever recover your vault.",
        missingItems &&
          "- Add your first vault item: a password, a document, instructions for your loved ones.",
      ].filter(Boolean);
      return `${name ? `Hi ${name},` : "Hi there,"}\n\nYour Keeplas vault isn't protecting anyone yet. None of us know when life will take a turn. The point of Keeplas is to be ready before that day.\n\nWhat's left:\n${lines.join("\n")}\n\nFinish now: ${url}\n\nThe Keeplas team`;
    },
  },
  fr: {
    subject: (urgent: boolean) =>
      urgent
        ? "Ne laissez pas votre héritage inachevé"
        : "Votre coffre Keeplas ne protège encore personne",
    greeting: (name: string | undefined) =>
      name ? `Bonjour ${name},` : "Bonjour,",
    intro: (urgent: boolean) =>
      urgent
        ? "Cela fait plus d'une semaine, et votre coffre Keeplas ne peut toujours pas remplir son rôle. Quelques minutes suffisent pour y remédier."
        : "Vous avez créé votre coffre Keeplas il y a quelques jours, mais il ne protège encore personne.",
    stake:
      "Nul ne sait quand le malheur frappera. Tout l'intérêt de Keeplas est d'être prêt avant ce jour-là, pas après.",
    actionsTitle: "Voici ce qu'il reste à faire :",
    actionContacts:
      "👥 Invitez un contact de confiance. Sans lui, personne ne pourra jamais récupérer votre coffre.",
    actionItems:
      "🗂️ Ajoutez un premier élément au coffre : un mot de passe, un document, des instructions pour vos proches.",
    button: "Finaliser mon coffre",
    signoff: "L'équipe Keeplas",
    text: (
      name: string | undefined,
      url: string,
      missingContacts: boolean,
      missingItems: boolean,
    ) => {
      const lines = [
        missingContacts &&
          "- Invitez un contact de confiance. Sans lui, personne ne pourra récupérer votre coffre.",
        missingItems &&
          "- Ajoutez un premier élément au coffre : un mot de passe, un document, des instructions pour vos proches.",
      ].filter(Boolean);
      return `${name ? `Bonjour ${name},` : "Bonjour,"}\n\nVotre coffre Keeplas ne protège encore personne. Nul ne sait quand le malheur frappera. L'intérêt de Keeplas est d'être prêt avant ce jour-là.\n\nCe qu'il reste :\n${lines.join("\n")}\n\nFinaliser : ${url}\n\nL'équipe Keeplas`;
    },
  },
} satisfies Record<
  Locale,
  {
    subject: (urgent: boolean) => string;
    greeting: (name?: string) => string;
    intro: (urgent: boolean) => string;
    stake: string;
    actionsTitle: string;
    actionContacts: string;
    actionItems: string;
    button: string;
    signoff: string;
    text: (
      name: string | undefined,
      url: string,
      missingContacts: boolean,
      missingItems: boolean,
    ) => string;
  }
>;

function setupReminderEmailHtml(
  name: string | undefined,
  url: string,
  locale: Locale,
  urgent: boolean,
  missingContacts: boolean,
  missingItems: boolean,
) {
  const copy = SETUP_REMINDER_COPY[locale];
  const actions = [
    missingContacts && copy.actionContacts,
    missingItems && copy.actionItems,
  ]
    .filter((a): a is string => Boolean(a))
    .map((a) => `<li style="margin:8px 0">${escapeHtml(a)}</li>`)
    .join("");
  return `<!DOCTYPE html><html><body style="font-family:system-ui;line-height:1.5;color:#1a1a1a;max-width:480px;margin:auto;padding:24px">
<p>${escapeHtml(copy.greeting(name))}</p>
<p>${escapeHtml(copy.intro(urgent))}</p>
<p>${escapeHtml(copy.stake)}</p>
<p style="font-weight:700;margin-top:24px">${escapeHtml(copy.actionsTitle)}</p>
<ul style="padding-left:20px;margin:8px 0">${actions}</ul>
<p style="margin:32px 0"><a href="${url}" style="display:inline-block;padding:12px 24px;background:#0E2340;color:#fff;text-decoration:none;border-radius:8px">${escapeHtml(copy.button)}</a></p>
<p style="color:#666;font-size:13px">${escapeHtml(copy.signoff)}</p>
</body></html>`;
}

/**
 * Day-3 / day-10 setup-completion reminder via email (Resend). Adapts to what
 * the user is still missing and hardens its subject/intro at day 10. No-ops
 * with a console log in dev when Resend is unconfigured.
 */
export const sendSetupReminderEmail = internalAction({
  args: {
    email: v.string(),
    name: v.optional(v.string()),
    language: v.optional(v.string()),
    stage: REMINDER_STAGE,
    missingContacts: v.boolean(),
    missingItems: v.boolean(),
  },
  handler: async (_ctx, args) => {
    if (isNotificationsPaused()) return "paused";
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      console.warn(
        `[setup_reminder] Resend not configured; ${args.stage} reminder skipped for ${args.email}`,
      );
      return "resend_not_configured";
    }
    const from = requireEnv("RESEND_FROM_EMAIL");
    const locale = resolveLocale(args.language);
    const copy = SETUP_REMINDER_COPY[locale];
    const urgent = args.stage === "day10";
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: [args.email],
        subject: copy.subject(urgent),
        html: setupReminderEmailHtml(
          args.name,
          WELCOME_HUB_URL,
          locale,
          urgent,
          args.missingContacts,
          args.missingItems,
        ),
        text: copy.text(
          args.name,
          WELCOME_HUB_URL,
          args.missingContacts,
          args.missingItems,
        ),
      }),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Resend ${res.status}: ${text.slice(0, 200)}`);
    }
    return "sent";
  },
});

/**
 * Day-3 / day-10 setup-completion reminder via WhatsApp. A single generic
 * Infobip utility template `keeplas_setup_reminder` (placeholder = first name,
 * static "Open Keeplas" URL button) covers both stages and any missing
 * combination, so only one _en/_fr pair needs provisioning. No-op when Infobip
 * is unconfigured / the template isn't approved.
 */
export const sendSetupReminderWhatsApp = internalAction({
  args: {
    phoneNumber: v.string(),
    name: v.optional(v.string()),
    language: v.optional(v.string()),
  },
  handler: async (_ctx, args) => {
    if (isNotificationsPaused()) return "paused";
    const locale = resolveLocale(args.language);
    return sendWhatsAppTemplate({
      to: args.phoneNumber,
      templateName: localizedTemplateName(
        process.env.WHATSAPP_SETUP_REMINDER_TEMPLATE_NAME,
        "keeplas_setup_reminder",
        locale,
      ),
      language: locale,
      placeholders: [greetedName(args.name, locale)],
    });
  },
});

// ---------------------------------------------------------------------------
// Escalation / grace-window notifications (trust contacts + owner)
//
// Unlike the Life Check check-in (handled by sendChannel, which is bound to a
// life_check_cycle and only sends the "confirm you're well" copy), these are
// one-shot, recipient-addressed messages fired at three points of the
// continuity protocol. They follow the same dedicated-sender pattern as
// sendInvitationWhatsApp / sendReconfirmWhatsApp: graceful no-op when creds
// are missing, EN/FR copy, Resend for email + an Infobip template for WhatsApp
// (provisioned in the dashboard, static "open Keeplas" URL button). Web push
// is intentionally out of scope for now.
// ---------------------------------------------------------------------------

interface CtaEmailCopy {
  subject: string;
  greeting: (name?: string) => string;
  body: (name?: string) => string;
  button: string;
  fallback: string;
  /**
   * Lock-screen text when the email body is too personal for it (alerts to
   * trusted contacts, App Review 4.5.4): no email, phone or situation, at
   * most the owner's first name. Without it the push shows subject + body.
   */
  push?: { title: string; body: (firstName?: string) => string };
}

/** How a contact's push names an owner without a name. */
const SOMEONE_WHO_CHOSE_YOU = {
  en: "Someone who chose you as a contact",
  fr: "Une personne qui vous a choisi comme contact",
} satisfies Record<Locale, string>;

/** Shared CTA email body — greeting + paragraph + button + plain-link fallback. */
function ctaEmailHtml(args: {
  greeting: string;
  body: string;
  button: string;
  url: string;
  fallbackTemplate: string;
}) {
  const greeting = escapeHtml(args.greeting);
  const body = escapeHtml(args.body);
  const button = escapeHtml(args.button);
  const fallback = escapeHtml(args.fallbackTemplate).replace(
    "{{url}}",
    args.url,
  );
  return `<!DOCTYPE html><html><body style="font-family:system-ui;line-height:1.5;color:#1a1a1a;max-width:480px;margin:auto;padding:24px">
<p>${greeting}</p>
<p>${body}</p>
<p style="margin:32px 0"><a href="${args.url}" style="display:inline-block;padding:12px 24px;background:#0b1f3b;color:#fff;text-decoration:none;border-radius:8px">${button}</a></p>
<p style="color:#666;font-size:13px">${fallback}</p>
</body></html>`;
}

/**
 * Send a CTA email via Resend. No-ops (with a console log carrying the URL) in
 * dev when Resend is unconfigured, so the wiring stays testable. `greetingName`
 * addresses the recipient; `bodyName` is the owner referenced in the body (the
 * two coincide for the owner-facing grace alert).
 */
async function sendCtaEmail(args: {
  to: string | undefined;
  copy: CtaEmailCopy;
  greetingName: string | undefined;
  bodyName: string;
  path: string;
}): Promise<string> {
  if (!args.to) return "no_email";
  const url = `${requireEnv("APP_URL")}${args.path}`;
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.warn(`[notify_email] Resend not configured; url = ${url}`);
    return "resend_not_configured";
  }
  const from = requireEnv("RESEND_FROM_EMAIL");
  const greeting = args.copy.greeting(args.greetingName);
  const body = args.copy.body(args.bodyName);
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from,
      to: [args.to],
      subject: args.copy.subject,
      html: ctaEmailHtml({
        greeting,
        body,
        button: args.copy.button,
        url,
        fallbackTemplate: args.copy.fallback,
      }),
      text: `${greeting}\n\n${body}\n\n${url}`,
    }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`resend ${res.status}: ${text.slice(0, 120)}`);
  }
  return "sent";
}

/** Send a WhatsApp template with at most one placeholder (static URL button). */
async function sendTemplateWhatsApp(args: {
  to: string | undefined;
  envName: string | undefined;
  base: string;
  placeholder: string;
  locale: Locale;
}): Promise<string> {
  if (!args.to) return "no_phone";
  return sendWhatsAppTemplate({
    to: args.to,
    templateName: localizedTemplateName(args.envName, args.base, args.locale),
    language: args.locale,
    placeholders: args.placeholder ? [args.placeholder] : [],
  });
}

/** Best-effort channel call — never let one channel's failure mask the other. */
async function safeSend(fn: () => Promise<string>): Promise<string> {
  try {
    return await fn();
  } catch (error) {
    return `error:${error instanceof Error ? error.message : String(error)}`;
  }
}

const TC_CONFIRM_COPY = {
  en: {
    subject: "Action needed: confirm a Keeplas contact's status",
    greeting: (name?: string) => (name ? `Hi ${name},` : "Hi,"),
    body: (owner?: string) =>
      `${owner ?? "A Keeplas user"} has stopped responding to their Keeplas check-ins. If you cannot reach them either, confirm they are unavailable from your Keeplas account. Once enough trusted contacts confirm, they get a final 72-hour window to cancel. After that, you'll be invited to help unlock their vault.`,
    button: "Open Keeplas",
    fallback: "If the button doesn't work, open {{url}} in your browser.",
    push: {
      title: "Keeplas: action needed",
      body: (name?: string) =>
        `${name ?? SOMEONE_WHO_CHOSE_YOU.en} needs your answer in Keeplas.`,
    },
  },
  fr: {
    subject: "Action requise : confirmer le statut d'un contact Keeplas",
    greeting: (name?: string) => (name ? `Bonjour ${name},` : "Bonjour,"),
    body: (owner?: string) =>
      `${owner ?? "Un utilisateur Keeplas"} ne répond plus à ses vérifications Keeplas. Si vous ne parvenez pas à le/la joindre non plus, confirmez son indisponibilité depuis votre compte Keeplas. Une fois qu'assez de contacts de confiance ont confirmé, cette personne dispose d'un dernier délai de 72 heures pour annuler. Ensuite, vous serez invité à aider à déverrouiller son coffre.`,
    button: "Ouvrir Keeplas",
    fallback:
      "Si le bouton ne fonctionne pas, ouvrez {{url}} dans votre navigateur.",
    push: {
      title: "Keeplas : action requise",
      body: (name?: string) =>
        `${name ?? SOMEONE_WHO_CHOSE_YOU.fr} attend votre réponse dans Keeplas.`,
    },
  },
} satisfies Record<Locale, CtaEmailCopy>;

const LC_GRACE_COPY = {
  en: {
    subject: "Keeplas: you have 72 hours to cancel vault transmission",
    greeting: (name?: string) => (name ? `Hi ${name},` : "Hi,"),
    body: () =>
      "Your trusted contacts have confirmed you are unreachable, so Keeplas has started your continuity protocol. If this is a mistake, you have 72 hours to cancel before your vault is transmitted. Open Keeplas to cancel the emergency access, or simply complete your next check-in.",
    button: "Cancel transmission",
    fallback: "If the button doesn't work, open {{url}} in your browser.",
  },
  fr: {
    subject: "Keeplas : vous avez 72 heures pour annuler la transmission",
    greeting: (name?: string) => (name ? `Bonjour ${name},` : "Bonjour,"),
    body: () =>
      "Vos contacts de confiance vous ont déclaré injoignable ; Keeplas a donc lancé votre protocole de continuité. S'il s'agit d'une erreur, vous avez 72 heures pour annuler avant la transmission de votre coffre. Ouvrez Keeplas pour annuler l'accès d'urgence, ou validez simplement votre prochaine vérification.",
    button: "Annuler la transmission",
    fallback:
      "Si le bouton ne fonctionne pas, ouvrez {{url}} dans votre navigateur.",
  },
} satisfies Record<Locale, CtaEmailCopy>;

const TC_RELEASE_COPY = {
  en: {
    subject: "You can now access a Keeplas vault",
    greeting: (name?: string) => (name ? `Hi ${name},` : "Hi,"),
    body: (owner?: string) =>
      `The 72-hour cancellation window has elapsed. ${owner ?? "A Keeplas user"} left items for you. Open Keeplas to see what they assigned to you.`,
    button: "Open Keeplas",
    fallback: "If the button doesn't work, open {{url}} in your browser.",
    push: {
      title: "Keeplas",
      body: (name?: string) =>
        `${name ?? SOMEONE_WHO_CHOSE_YOU.en} shared items with you. Open Keeplas to see them.`,
    },
  },
  fr: {
    subject: "Vous pouvez désormais accéder à un coffre Keeplas",
    greeting: (name?: string) => (name ? `Bonjour ${name},` : "Bonjour,"),
    body: (owner?: string) =>
      `Le délai d'annulation de 72 heures est écoulé. ${owner ?? "Un utilisateur Keeplas"} vous a laissé des éléments. Ouvrez Keeplas pour voir ce qui vous a été assigné.`,
    button: "Ouvrir Keeplas",
    fallback:
      "Si le bouton ne fonctionne pas, ouvrez {{url}} dans votre navigateur.",
    push: {
      title: "Keeplas",
      body: (name?: string) =>
        `${name ?? SOMEONE_WHO_CHOSE_YOU.fr} a partagé des éléments avec vous. Ouvrez Keeplas pour les voir.`,
    },
  },
} satisfies Record<Locale, CtaEmailCopy>;

/**
 * Push + email + WhatsApp alert with localized copy; each channel
 * best-effort. `path` is the web page the email links to, `appPath` the
 * phone route the push opens. `pushName` fills the copy's `push` text.
 */
async function sendAlert(
  ctx: ActionCtx,
  args: {
    email?: string;
    phoneNumber?: string;
    greetingName: string | undefined;
    bodyName: string;
    pushName?: string;
    language?: string;
    copy: Record<Locale, CtaEmailCopy>;
    path: string;
    appPath: string;
    templateEnv: string | undefined;
    templateBase: string;
    pushTokens?: string[];
  },
): Promise<string> {
  if (isNotificationsPaused()) return "paused";
  const locale = resolveLocale(args.language);
  const copy = args.copy[locale];
  const push = await safeSend(() =>
    sendExpoPush(ctx, args.pushTokens ?? [], {
      ...(copy.push
        ? { title: copy.push.title, body: copy.push.body(args.pushName) }
        : { title: copy.subject, body: copy.body(args.bodyName) }),
      url: args.appPath,
    }),
  );
  const email = await safeSend(() =>
    sendCtaEmail({
      to: args.email,
      copy,
      greetingName: args.greetingName,
      bodyName: args.bodyName,
      path: args.path,
    }),
  );
  const whatsapp = await safeSend(() =>
    sendTemplateWhatsApp({
      to: args.phoneNumber,
      envName: args.templateEnv,
      base: args.templateBase,
      placeholder: args.bodyName,
      locale,
    }),
  );
  return `push:${push} email:${email} whatsapp:${whatsapp}`;
}

const EXPO_PUSH_API = "https://exp.host/--/api/v2/push";
// Expo publishes delivery receipts once APNs / FCM answered; it recommends
// checking them about 15 minutes after the send.
const EXPO_RECEIPT_DELAY_MS = 15 * 60 * 1000;

type ExpoPushStatus =
  | { status: "ok"; id?: string }
  | { status: "error"; details?: { error?: string } };

/** The app was uninstalled or the token expired: never send to it again. */
function isUnregistered(status: ExpoPushStatus | undefined): boolean {
  return (
    status?.status === "error" &&
    status.details?.error === "DeviceNotRegistered"
  );
}

async function postExpo(endpoint: string, body: unknown): Promise<unknown> {
  const accessToken = process.env.EXPO_ACCESS_TOKEN;
  const res = await fetch(`${EXPO_PUSH_API}/${endpoint}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(accessToken && { Authorization: `Bearer ${accessToken}` }),
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`expo ${endpoint} ${res.status}`);
  return ((await res.json()) as { data: unknown }).data;
}

/**
 * Native push to the user's phones through the Expo push service. `url` is
 * the phone route opened when the notification is tapped. Dead tokens are
 * dropped now (tickets) or once the receipts are in.
 */
async function sendExpoPush(
  ctx: ActionCtx,
  tokens: string[],
  message: { title: string; body: string; url: string },
): Promise<string> {
  if (tokens.length === 0) return "no_device";
  const tickets = (await postExpo(
    "send",
    tokens.map((to) => ({
      to,
      title: message.title,
      body: message.body,
      data: { url: message.url },
      sound: "default",
      // Security alerts and Life Check: Android must not hold them in Doze.
      priority: "high",
      // The "Keeplas" channel the app creates before it registers a token
      // (apps/mobile lib/use-push-notifications.ts); without it Android
      // files them under "Miscellaneous".
      channelId: "default",
    })),
  )) as ExpoPushStatus[];
  const dead = tokens.filter((_, i) => isUnregistered(tickets[i]));
  if (dead.length > 0) {
    await ctx.runMutation(internal.devices.clearPushTokens, { tokens: dead });
  }
  const pending = tokens.flatMap((token, i) => {
    const ticket = tickets[i];
    return ticket?.status === "ok" && ticket.id
      ? [{ id: ticket.id, token }]
      : [];
  });
  if (pending.length > 0) {
    await ctx.scheduler.runAfter(
      EXPO_RECEIPT_DELAY_MS,
      internal.dispatch.checkExpoPushReceipts,
      { tickets: pending },
    );
  }
  return `sent:${pending.length}/${tokens.length}`;
}

/** Drop the tokens whose delivery receipt says the device is gone. */
export const checkExpoPushReceipts = internalAction({
  args: { tickets: v.array(v.object({ id: v.string(), token: v.string() })) },
  handler: async (ctx, args) => {
    const receipts = (await postExpo("getReceipts", {
      ids: args.tickets.map((ticket) => ticket.id),
    })) as Record<string, ExpoPushStatus>;
    const dead = args.tickets
      .filter((ticket) => isUnregistered(receipts[ticket.id]))
      .map((ticket) => ticket.token);
    if (dead.length > 0) {
      await ctx.runMutation(internal.devices.clearPushTokens, { tokens: dead });
    }
  },
});

const alertArgs = {
  email: v.optional(v.string()),
  phoneNumber: v.optional(v.string()),
  language: v.optional(v.string()),
  pushTokens: v.optional(v.array(v.string())),
};

/** Alerts to a trusted contact about the owner who chose them. */
const contactAlertArgs = {
  ...alertArgs,
  contactName: v.optional(v.string()),
  owner: v.object({
    name: v.optional(v.string()),
    email: v.optional(v.string()),
    phoneNumber: v.optional(v.string()),
  }),
};

const UNNAMED_OWNER = {
  en: "A Keeplas user",
  fr: "Un utilisateur Keeplas",
} satisfies Record<Locale, string>;

/**
 * Email and WhatsApp name the owner in full ("Name (email · phone)") so the
 * contact can tell homonyms apart; the push shows the first name at most.
 */
function sendContactAlert(
  ctx: ActionCtx,
  args: ObjectType<typeof contactAlertArgs>,
  alert: Pick<
    Parameters<typeof sendAlert>[1],
    "copy" | "path" | "appPath" | "templateEnv" | "templateBase"
  >,
): Promise<string> {
  const locale = resolveLocale(args.language);
  return sendAlert(ctx, {
    ...args,
    ...alert,
    greetingName: args.contactName,
    bodyName: formatSenderIdentity(args.owner, UNNAMED_OWNER[locale]),
    pushName: args.owner.name?.trim().split(/\s+/)[0] || undefined,
  });
}

const NEW_DEVICE_COPY = {
  en: {
    subject: "Keeplas: a new device was linked to your account",
    greeting: (name?: string) => (name ? `Hi ${name},` : "Hi,"),
    body: (device?: string) =>
      `${device ?? "A new device"} was just linked to your Keeplas account. If it was you, there is nothing to do. If not, open Keeplas on your phone and tap "It wasn't me": we remove the device, end its sessions and rotate your keys.`,
    button: "Review devices",
    fallback: "If the button doesn't work, open {{url}} in your browser.",
  },
  fr: {
    subject: "Keeplas : un nouvel appareil a été associé à votre compte",
    greeting: (name?: string) => (name ? `Bonjour ${name},` : "Bonjour,"),
    body: (device?: string) =>
      `${device ?? "Un nouvel appareil"} vient d'être associé à votre compte Keeplas. Si c'était vous, rien à faire. Sinon, ouvrez Keeplas sur votre téléphone et touchez « Ce n'était pas moi » : nous retirons l'appareil, fermons ses sessions et changeons vos clés.`,
    button: "Voir les appareils",
    fallback:
      "Si le bouton ne fonctionne pas, ouvrez {{url}} dans votre navigateur.",
  },
} satisfies Record<Locale, CtaEmailCopy>;

/** Phones the server names itself, in the owner's language. */
const SERVER_DEVICE_LABELS = {
  en: {
    icloud_restore: "A phone restored from iCloud",
    google_restore: "A phone restored from Google",
    new_number: "A phone using your new number",
  },
  fr: {
    icloud_restore: "Un téléphone restauré depuis iCloud",
    google_restore: "Un téléphone restauré depuis Google",
    new_number: "Un téléphone utilisant votre nouveau numéro",
  },
} satisfies Record<
  Locale,
  Record<"icloud_restore" | "google_restore" | "new_number", string>
>;

/**
 * New-device alert (M08-4) to the owner: every new link or sign-in is
 * announced on the other channels. The in-app alert is the
 * `devices.pendingAlerts` query. A registered device brings its own label
 * (its model); a restore or a number change passes a `deviceKind` instead.
 */
export const notifyNewDevice = internalAction({
  args: {
    ...alertArgs,
    ownerName: v.optional(v.string()),
    deviceLabel: v.optional(v.string()),
    deviceKind: v.optional(
      v.union(
        v.literal("icloud_restore"),
        v.literal("google_restore"),
        v.literal("new_number"),
      ),
    ),
  },
  handler: (ctx, args) =>
    sendAlert(ctx, {
      ...args,
      greetingName: args.ownerName,
      bodyName: args.deviceKind
        ? SERVER_DEVICE_LABELS[resolveLocale(args.language)][args.deviceKind]
        : (args.deviceLabel ?? ""),
      copy: NEW_DEVICE_COPY,
      path: "/devices",
      appPath: "/devices",
      templateEnv: process.env.WHATSAPP_NEW_DEVICE_TEMPLATE_NAME,
      templateBase: "keeplas_new_device",
    }),
});

const DELETION_SCHEDULED_COPY = {
  en: {
    subject: "Keeplas: your account will be deleted",
    greeting: (name?: string) => (name ? `Hi ${name},` : "Hi,"),
    body: (date?: string) =>
      `You asked to delete your Keeplas account. Everything in it will be erased for good on ${date ?? "the scheduled date"}. Changed your mind, or it wasn't you? Open Keeplas before then and cancel the deletion.`,
    button: "Review the deletion",
    fallback: "If the button doesn't work, open {{url}} in your browser.",
  },
  fr: {
    subject: "Keeplas : votre compte va être supprimé",
    greeting: (name?: string) => (name ? `Bonjour ${name},` : "Bonjour,"),
    body: (date?: string) =>
      `Vous avez demandé la suppression de votre compte Keeplas. Tout son contenu sera définitivement effacé le ${date ?? "jour prévu"}. Vous avez changé d'avis, ou ce n'était pas vous ? Ouvrez Keeplas avant cette date et annulez la suppression.`,
    button: "Voir la suppression",
    fallback:
      "Si le bouton ne fonctionne pas, ouvrez {{url}} dans votre navigateur.",
  },
} satisfies Record<Locale, CtaEmailCopy>;

/**
 * "November 6, 2026" / "6 novembre 2026". In UTC: the server doesn't know
 * the owner's time zone.
 */
function formatDay(timestamp: number, locale: Locale): string {
  return new Intl.DateTimeFormat(userLanguageForLocale(locale), {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(timestamp);
}

export const notifyDeletionScheduled = internalAction({
  args: {
    ...alertArgs,
    ownerName: v.optional(v.string()),
    scheduledAt: v.number(),
  },
  handler: (ctx, args) =>
    sendAlert(ctx, {
      ...args,
      greetingName: args.ownerName,
      bodyName: formatDay(args.scheduledAt, resolveLocale(args.language)),
      copy: DELETION_SCHEDULED_COPY,
      path: "/terminate",
      appPath: "/delete-account",
      templateEnv: process.env.WHATSAPP_ACCOUNT_DELETION_TEMPLATE_NAME,
      templateBase: "keeplas_account_deletion",
    }),
});

const RECOVERY_STARTED_COPY = {
  en: {
    subject: "Keeplas: someone asked to recover your account",
    greeting: (name?: string) => (name ? `Hi ${name},` : "Hi,"),
    body: () =>
      "A request to recover your Keeplas account was just made from a new phone. Your trust contacts are asked to confirm it by calling you. Nothing is released for 72 hours. If it wasn't you, open Keeplas on one of your devices and cancel the request.",
    button: "Review the request",
    fallback: "If the button doesn't work, open {{url}} in your browser.",
  },
  fr: {
    subject: "Keeplas : une demande de récupération de votre compte",
    greeting: (name?: string) => (name ? `Bonjour ${name},` : "Bonjour,"),
    body: () =>
      "Une demande de récupération de votre compte Keeplas vient d'être faite depuis un nouveau téléphone. Vos contacts de confiance doivent la confirmer en vous appelant. Rien n'est libéré pendant 72 heures. Si ce n'est pas vous, ouvrez Keeplas sur l'un de vos appareils et annulez la demande.",
    button: "Voir la demande",
    fallback:
      "Si le bouton ne fonctionne pas, ouvrez {{url}} dans votre navigateur.",
  },
} satisfies Record<Locale, CtaEmailCopy>;

/** Owner-facing alert: a recovery request started (cancel within 72 h). */
export const notifyRecoveryStarted = internalAction({
  args: { ...alertArgs, ownerName: v.optional(v.string()) },
  handler: (ctx, args) =>
    sendAlert(ctx, {
      ...args,
      greetingName: args.ownerName,
      // The owner is the recipient: the template takes no placeholder.
      bodyName: "",
      copy: RECOVERY_STARTED_COPY,
      path: "/settings/recovery",
      appPath: "/recovery",
      templateEnv: process.env.WHATSAPP_RECOVERY_STARTED_TEMPLATE_NAME,
      templateBase: "keeplas_recovery_started",
    }),
});

const NUMBER_CHANGE_COPY = {
  en: {
    subject: "Keeplas: someone asked to change your phone number",
    greeting: (name?: string) => (name ? `Hi ${name},` : "Hi,"),
    body: () =>
      "A request to move your Keeplas account to a new phone number was just made by someone who says they lost this one. Nothing changes for 72 hours, and our team checks the request. If it wasn't you, open Keeplas on your phone and tap \"It wasn't me\" to cancel it.",
    button: "Open Keeplas",
    fallback: "If the button doesn't work, open {{url}} in your browser.",
  },
  fr: {
    subject: "Keeplas : une demande de changement de votre numéro",
    greeting: (name?: string) => (name ? `Bonjour ${name},` : "Bonjour,"),
    body: () =>
      "Quelqu'un qui dit avoir perdu ce numéro vient de demander à déplacer votre compte Keeplas vers un nouveau numéro. Rien ne change pendant 72 heures, et notre équipe vérifie la demande. Si ce n'est pas vous, ouvrez Keeplas sur votre téléphone et touchez « Ce n'était pas moi » pour l'annuler.",
    button: "Ouvrir Keeplas",
    fallback:
      "Si le bouton ne fonctionne pas, ouvrez {{url}} dans votre navigateur.",
  },
} satisfies Record<Locale, CtaEmailCopy>;

/**
 * Owner-facing alert: a lost-number request started (number_change.ts).
 * WhatsApp reuses the approved recovery-started template, which says the
 * same thing: a recovery was asked, nothing for 72 h, cancel if not you.
 */
export const notifyNumberChangeRequested = internalAction({
  args: { ...alertArgs, ownerName: v.optional(v.string()) },
  handler: (ctx, args) =>
    sendAlert(ctx, {
      ...args,
      greetingName: args.ownerName,
      bodyName: "",
      copy: NUMBER_CHANGE_COPY,
      path: "/hub",
      appPath: "/number-change",
      templateEnv: process.env.WHATSAPP_RECOVERY_STARTED_TEMPLATE_NAME,
      templateBase: "keeplas_recovery_started",
    }),
});

const RECOVERY_CONTACT_COPY = {
  en: {
    subject: "Keeplas: someone needs your help",
    greeting: (name?: string) => (name ? `Hi ${name},` : "Hi,"),
    body: (owner?: string) =>
      `${owner ?? "Someone"} is trying to get back into their Keeplas account and named you as a trust contact. Call them first and compare the 6-digit code shown in your Keeplas app. Approve only if you recognise them and the codes match. You will not see their files.`,
    button: "Open Keeplas",
    fallback: "If the button doesn't work, open {{url}} in your browser.",
    push: {
      title: "Keeplas: someone needs your help",
      body: (name?: string) =>
        `${name ?? SOMEONE_WHO_CHOSE_YOU.en} needs your help. Open Keeplas.`,
    },
  },
  fr: {
    subject: "Keeplas : quelqu'un a besoin de votre aide",
    greeting: (name?: string) => (name ? `Bonjour ${name},` : "Bonjour,"),
    body: (owner?: string) =>
      `${owner ?? "Quelqu'un"} essaie de récupérer l'accès à son compte Keeplas et vous a désigné comme contact de confiance. Appelez-le d'abord et comparez le code à 6 chiffres affiché dans votre application Keeplas. N'approuvez que si vous le reconnaissez et que les codes correspondent. Vous ne verrez pas ses fichiers.`,
    button: "Ouvrir Keeplas",
    fallback:
      "Si le bouton ne fonctionne pas, ouvrez {{url}} dans votre navigateur.",
    push: {
      title: "Keeplas : quelqu'un a besoin de votre aide",
      body: (name?: string) =>
        `${name ?? SOMEONE_WHO_CHOSE_YOU.fr} a besoin de votre aide. Ouvrez Keeplas.`,
    },
  },
} satisfies Record<Locale, CtaEmailCopy>;

/** Trust-contact notice: the owner needs help recovering access (M02-3). */
export const notifyRecoveryContact = internalAction({
  args: contactAlertArgs,
  handler: (ctx, args) =>
    sendContactAlert(ctx, args, {
      copy: RECOVERY_CONTACT_COPY,
      path: "/shared-with-me",
      appPath: "/recovery",
      templateEnv: process.env.WHATSAPP_RECOVERY_CONTACT_TEMPLATE_NAME,
      templateBase: "keeplas_recovery_contact",
    }),
});

/**
 * Stage-2 notice to a trust contact: the owner stopped responding; confirming
 * unavailability opens the owner's 72h cancel window, after which the contact
 * is invited to help unlock the vault. Push, email + WhatsApp.
 */
export const notifyConfirmationRequest = internalAction({
  args: contactAlertArgs,
  handler: (ctx, args) =>
    sendContactAlert(ctx, args, {
      copy: TC_CONFIRM_COPY,
      path: "/shared-with-me",
      appPath: "/shared",
      templateEnv: process.env.WHATSAPP_TC_UNREACHABLE_TEMPLATE_NAME,
      templateBase: "keeplas_tc_unreachable",
    }),
});

/**
 * Owner-facing alert when the unreachability quorum is reached: the 72h
 * cancel window is now open. Links to /life-check (cancellation is step-up
 * gated, so a plain authenticated deep link — no one-click token). Push,
 * email + WhatsApp.
 */
export const notifyGraceCancel = internalAction({
  args: { ...alertArgs, ownerName: v.optional(v.string()) },
  handler: (ctx, args) =>
    sendAlert(ctx, {
      ...args,
      greetingName: args.ownerName,
      bodyName: greetedName(args.ownerName, resolveLocale(args.language)),
      copy: LC_GRACE_COPY,
      path: "/life-check",
      appPath: "/life-check",
      templateEnv: process.env.WHATSAPP_LC_GRACE_TEMPLATE_NAME,
      templateBase: "keeplas_lc_grace",
    }),
});

/**
 * Release notice to a recipient once the 72h window has elapsed and the vault
 * is open: the actionable trigger to come back and perform recovery, days
 * after they confirmed. Push, email + WhatsApp.
 */
export const notifyRelease = internalAction({
  args: contactAlertArgs,
  handler: (ctx, args) =>
    sendContactAlert(ctx, args, {
      copy: TC_RELEASE_COPY,
      path: "/shared-with-me",
      appPath: "/shared",
      templateEnv: process.env.WHATSAPP_TC_RELEASE_TEMPLATE_NAME,
      templateBase: "keeplas_tc_release",
    }),
});

const LAUNCH_BATCH_SIZE = 50;

/**
 * Launch-day message to the iPhone waitlist (launch_waitlist.ts): the App
 * Store link, once per number, in the language of the site it signed up on.
 * Run it by hand when the listing is live:
 *   npx convex run dispatch:notifyLaunchWaitlist --prod
 * Refuses to run until WHATSAPP_IOS_LAUNCH_TEMPLATE_NAME names the approved
 * template, so a missing template never burns the list. Works in batches and
 * schedules itself until no number is left.
 */
export const notifyLaunchWaitlist = internalAction({
  args: {},
  handler: async (ctx) => {
    const templateEnv = requireEnv("WHATSAPP_IOS_LAUNCH_TEMPLATE_NAME");
    const batch = await ctx.runQuery(internal.launch_waitlist.pendingBatch, {
      limit: LAUNCH_BATCH_SIZE,
    });
    for (const row of batch) {
      const result = await safeSend(() =>
        sendTemplateWhatsApp({
          to: row.phoneNumber,
          envName: templateEnv,
          base: "keeplas_ios_launch",
          placeholder: "",
          locale: row.language,
        }),
      );
      await ctx.runMutation(internal.launch_waitlist.markNotified, {
        id: row._id,
        result,
      });
    }
    if (batch.length === LAUNCH_BATCH_SIZE) {
      await ctx.scheduler.runAfter(
        0,
        internal.dispatch.notifyLaunchWaitlist,
        {},
      );
    }
  },
});
