import { useLocalSearchParams, useRouter } from "expo-router";
import { useAuthActions } from "@convex-dev/auth/react";

import { Button } from "@/components/button";
import { Text } from "@/components/text";
import { CodeVerification } from "@/features/code-verification";
import { accountLanguageTag } from "@/i18n/translate";
import { attestationReference } from "@/lib/attestation";
import { formatPhone } from "@/lib/phone";
import {
  AttestationFailed,
  useRequestPhoneCode,
  type PhoneIntent,
} from "@/lib/use-request-phone-code";
import { useI18n } from "@/providers/i18n-provider";

/** M01-2 Verify your number → `signIn("phone-otp")`; the stage gate moves on. */
export default function VerifyScreen() {
  const router = useRouter();
  const { t, language } = useI18n();
  const { signIn } = useAuthActions();
  const requestCode = useRequestPhoneCode();
  const {
    phone = "",
    intent = "signup",
    name,
  } = useLocalSearchParams<{
    phone: string;
    intent: PhoneIntent;
    name?: string;
  }>();
  // The server answers a sign-in for a number with no account like any other
  // and sends nothing (no account enumeration): say a code went out only if
  // the number has an account, and offer sign-up.
  const createAccount =
    intent === "signin"
      ? () =>
          router.dismissTo({
            pathname: "/phone",
            params: { intent: "signup" },
          })
      : undefined;

  return (
    <CodeVerification
      title={t("verify.title")}
      body={t(createAccount ? "verify.bodySignIn" : "verify.body", {
        phone: formatPhone(phone),
      })}
      destination={formatPhone(phone)}
      confirmLabel={t("verify.confirm")}
      note={t("verify.note")}
      onSubmit={async (code) => {
        await signIn("phone-otp", {
          phoneNumber: phone,
          code,
          flow: intent === "signup" ? "signUp" : "signIn",
          language: accountLanguageTag(language),
          ...(name ? { name } : {}),
        });
      }}
      onResend={async () => {
        try {
          await requestCode(phone, intent);
        } catch (error) {
          if (!(error instanceof AttestationFailed)) throw error;
          router.replace({
            pathname: "/device-check",
            params: { ref: attestationReference() },
          });
        }
      }}
      onCreateAccount={createAccount}
      footer={
        createAccount ? (
          <>
            <Text variant="body-sm" color="text.muted" align="center">
              {t("phone.newToKeeplas")}
            </Text>
            <Button
              variant="text"
              label={t("phone.createAccount")}
              onPress={createAccount}
            />
          </>
        ) : undefined
      }
    />
  );
}
