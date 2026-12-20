function escapeAttribute(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function verificationEmail(url: string) {
  const { protocol } = new URL(url);
  if (protocol !== "https:" && protocol !== "http:") {
    throw new Error("Email verification requires a web link.");
  }
  return {
    text: `Verify your email to continue setting up your Scribe Log account.\n\nVerify email: ${url}\n\nIf you didn’t create an account, you can ignore this email.`,
    html: `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Verify your Scribe Log email</title>
</head>
<body style="margin:0;padding:0;background-color:#0b1511;color:#f3f6f3;font-family:Arial,Helvetica,sans-serif;">
  <table role="presentation" cellpadding="0" cellspacing="0" width="100%" bgcolor="#0b1511" style="background-color:#0b1511;">
    <tr>
      <td align="center" style="padding:32px 16px;">
        <table role="presentation" cellpadding="0" cellspacing="0" width="100%" bgcolor="#101e18"
          style="max-width:520px;background-color:#101e18;border:1px solid #385044;border-radius:20px;">
          <tr>
            <td style="padding:24px 28px 20px;border-bottom:1px solid #30443a;">
              <p style="margin:0;color:#e1bb72;font-size:16px;line-height:24px;font-weight:bold;">Scribe Log</p>
            </td>
          </tr>
          <tr>
            <td style="padding:28px;">
              <h1 style="margin:0 0 12px;color:#f3f6f3;font-size:28px;line-height:34px;">Verify your email</h1>
              <p style="margin:0 0 24px;color:#c0cec5;font-size:16px;line-height:25px;">Confirm this email address to continue setting up your Scribe Log account.</p>
              <table role="presentation" cellpadding="0" cellspacing="0" width="100%">
                <tr>
                  <td align="center" bgcolor="#e1bb72" style="background-color:#e1bb72;border-radius:28px;mso-padding-alt:14px 24px;">
                    <a href="${escapeAttribute(url)}"
                      style="display:block;padding:14px 24px;border-radius:28px;color:#111b15;font-size:16px;line-height:20px;font-weight:bold;text-decoration:none;">Verify email</a>
                  </td>
                </tr>
              </table>
              <p style="margin:24px 0 0;color:#a9bcb0;font-size:13px;line-height:21px;">If you didn’t create a Scribe Log account, you can ignore this email.</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`,
  };
}
