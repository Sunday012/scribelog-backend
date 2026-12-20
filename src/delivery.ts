export function createDelivery(env: NodeJS.ProcessEnv) {
  return {
    async sendEmail(to: string, subject: string, url: string, content?: { html?: string; text: string }, idempotencyKey?: string) {
      if (!env.RESEND_API_KEY || !env.SCRIBELOG_EMAIL_FROM) throw new Error("Email delivery is not configured.");
      const result = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          "Content-Type": "application/json",
          ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
        },
        body: JSON.stringify({ to: [to], from: env.SCRIBELOG_EMAIL_FROM, subject, ...(content ?? { text: url }) }),
        signal: AbortSignal.timeout(10000),
      });
      if (!result.ok) throw new Error("Email delivery failed.");
    },
    async sendSms(to: string, code: string) {
      const { TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: token, TWILIO_FROM: from } = env;
      if (!sid || !token || !from) throw new Error("SMS delivery is not configured.");
      const result = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
        method: "POST",
        headers: { Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}` },
        body: new URLSearchParams({ From: from, To: to, Body: `Your Scribe Log verification code is ${code}.` }),
        signal: AbortSignal.timeout(10000),
      });
      if (!result.ok) throw new Error("SMS delivery failed.");
    },
  };
}
