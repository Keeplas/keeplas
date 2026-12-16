import type * as Rtl from "@testing-library/react-native";
import { ConvexError } from "convex/values";

import VerifyScreen from "@/app/(auth)/verify";

// Loaded eagerly: babel's lazyImports would otherwise load the library inside
// the first test, where its jest hooks can't register.
const rtl = jest.requireActual<typeof Rtl>("@testing-library/react-native");

const mockDismissTo = jest.fn();
let mockParams: Record<string, string> = {};
jest.mock("expo-router", () => ({
  useRouter: () => ({
    dismissTo: mockDismissTo,
    back: jest.fn(),
    canGoBack: () => false,
  }),
  useLocalSearchParams: () => mockParams,
}));
jest.mock("convex/react", () => ({
  useConvex: () => ({
    connectionState: () => ({ isWebSocketConnected: true }),
    subscribeToConnectionState: () => () => undefined,
  }),
}));
const mockSignIn = jest.fn();
jest.mock("@convex-dev/auth/react", () => ({
  useAuthActions: () => ({ signIn: mockSignIn }),
}));
jest.mock("@/lib/use-request-phone-code", () => ({
  AttestationFailed: class extends Error {},
  useRequestPhoneCode: () => jest.fn(async () => undefined),
}));
jest.mock("@/providers/i18n-provider", () => ({
  useI18n: () => ({ t: (key: string) => key, language: "en" }),
}));
jest.mock("@/components/screen", () => ({
  Screen: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
jest.mock("@/components/text", () => ({
  Text: jest.requireActual("react-native").Text,
}));
jest.mock("@/components/button", () => {
  const { Pressable, Text } = jest.requireActual("react-native");
  return {
    Button: ({ label, onPress }: { label: string; onPress: () => void }) => (
      <Pressable onPress={onPress}>
        <Text>{label}</Text>
      </Pressable>
    ),
  };
});
jest.mock("@/components/app-header", () => ({ AppHeader: () => null }));
jest.mock("@/components/surfaces", () => ({ Callout: () => null }));
jest.mock("@/components/otp-input", () => {
  const { Pressable, Text } = jest.requireActual("react-native");
  return {
    OTP_LENGTH: 6,
    OtpInput: ({ onComplete }: { onComplete: (code: string) => void }) => (
      <Pressable onPress={() => onComplete("123456")}>
        <Text>submit-code</Text>
      </Pressable>
    ),
  };
});
type MockAction = { label: string; onPress: () => void };
jest.mock("@/components/state-message", () => {
  const { Pressable, Text } = jest.requireActual("react-native");
  return {
    StateSheet: (p: {
      title: string;
      body?: string;
      primary?: MockAction;
      secondary?: MockAction;
    }) => (
      <>
        <Text>{`sheet:${p.title}`}</Text>
        <Text>{`sheet:${p.body}`}</Text>
        {[p.primary, p.secondary].map((a) =>
          a ? (
            <Pressable key={a.label} onPress={a.onPress}>
              <Text>{`sheet-action:${a.label}`}</Text>
            </Pressable>
          ) : null,
        )}
      </>
    ),
  };
});

const goToSignUp = {
  pathname: "/phone",
  params: { intent: "signup" },
};

// A sign-in for a number with no account sends nothing and the server never
// says so (no account enumeration). The code screen must not claim a code
// was sent, and every dead end must lead to sign-up.
describe("sign-in code screen for a number that may have no account", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockParams = { phone: "+447403923481", intent: "signin" };
  });

  it("says a code was sent only if the number has an account", () => {
    rtl.render(<VerifyScreen />);
    expect(rtl.screen.getByText("verify.bodySignIn")).toBeTruthy();
    expect(rtl.screen.queryByText("verify.body")).toBeNull();
    expect(rtl.screen.getByText("phone.newToKeeplas")).toBeTruthy();
  });

  it("offers sign-up when the code does not arrive", async () => {
    rtl.render(<VerifyScreen />);
    rtl.fireEvent.press(rtl.screen.getByText("verify.resendIn"));
    expect(
      rtl.screen.getByText("sheet:codeErrors.notArrivingSignInBody"),
    ).toBeTruthy();
    rtl.fireEvent.press(
      rtl.screen.getByText("sheet-action:phone.createAccount"),
    );
    expect(mockDismissTo).toHaveBeenCalledWith(goToSignUp);
  });

  it("explains a code that was never sent instead of calling it expired", async () => {
    mockSignIn.mockRejectedValueOnce(
      new ConvexError("Code expired or not requested"),
    );
    rtl.render(<VerifyScreen />);
    await rtl.act(() =>
      rtl.fireEvent.press(rtl.screen.getByText("submit-code")),
    );
    expect(
      rtl.screen.getByText("sheet:codeErrors.unknownCodeTitle"),
    ).toBeTruthy();
    expect(rtl.screen.queryByText("sheet:codeErrors.expiredTitle")).toBeNull();
    rtl.fireEvent.press(
      rtl.screen.getByText("sheet-action:phone.createAccount"),
    );
    expect(mockDismissTo).toHaveBeenCalledWith(goToSignUp);
  });

  it("keeps the sign-up screens as they are", async () => {
    mockParams = { phone: "+447403923481", intent: "signup" };
    mockSignIn.mockRejectedValueOnce(
      new ConvexError("Code expired or not requested"),
    );
    rtl.render(<VerifyScreen />);
    expect(rtl.screen.getByText("verify.body")).toBeTruthy();
    expect(rtl.screen.queryByText("phone.newToKeeplas")).toBeNull();
    await rtl.act(() =>
      rtl.fireEvent.press(rtl.screen.getByText("submit-code")),
    );
    expect(rtl.screen.getByText("sheet:codeErrors.expiredTitle")).toBeTruthy();
  });
});
