import { randomUUID } from "node:crypto";
import { betterAuth } from "better-auth";
import type { Pool } from "pg";
import { phoneNumber } from "better-auth/plugins";
import { verificationEmail } from "./verification-email.js";

type AuthOptions = {
  pool: Pool;
  origin: string;
  trustedOrigins?: string[];
  secret: string;
  sendEmail: (address: string, subject: string, url: string, content?: { html: string; text: string }) => Promise<unknown>;
  sendSms: (phone: string, code: string) => Promise<unknown>;
};

export function createAuth({ pool, origin, trustedOrigins = [origin], secret, sendEmail, sendSms }: AuthOptions) {
  return betterAuth({
    appName: "Scribe Log",
    baseURL: origin,
    trustedOrigins,
    secret,
    database: pool,
    advanced: { ipAddress: { ipAddressHeaders: ["x-scribelog-client-ip"] } },
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
      sendResetPassword: async ({ user, url }) => { await sendEmail(user.email, "Reset your Scribe Log password", url); },
    },
    emailVerification: {
      sendOnSignUp: true,
      autoSignInAfterVerification: true,
      sendVerificationEmail: async ({ user, url }) => {
        await sendEmail(user.email, "Verify your Scribe Log email", url, verificationEmail(url));
      },
    },
    rateLimit: { enabled: true, storage: "database", customRules: { "/phone-number/send-otp": { window: 60, max: 5 } } },
    plugins: [phoneNumber({
      allowedAttempts: 3,
      expiresIn: 300,
      phoneNumberValidator: (number) => /^\+[1-9]\d{7,14}$/.test(number),
      sendOTP: async ({ phoneNumber: number, code }) => { await sendSms(number, code); },
      signUpOnVerification: {
        getTempEmail: () => `${randomUUID()}@phone.scribelog.invalid`,
        getTempName: () => "Workspace member",
      },
    })],
  });
}
