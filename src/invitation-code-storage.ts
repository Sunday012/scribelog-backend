import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

const version = 1;
const nonceLength = 12;
const tagLength = 16;

export function invitationCodeStorage(secret: string) {
  const key = Buffer.from(hkdfSync("sha256", secret, "scribe-log", "invitation-copy:v1", 32));
  const context = (workspace: string, hash: Buffer) => Buffer.concat([Buffer.from(workspace.toLowerCase()), hash]);
  return {
    seal(code: string, workspace: string, hash: Buffer) {
      const nonce = randomBytes(nonceLength);
      const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: tagLength });
      cipher.setAAD(context(workspace, hash));
      const encrypted = Buffer.concat([cipher.update(code, "utf8"), cipher.final()]);
      return Buffer.concat([Buffer.from([version]), nonce, cipher.getAuthTag(), encrypted]);
    },
    open(payload: Buffer, workspace: string, hash: Buffer): string | null {
      const ciphertextStart = 1 + nonceLength + tagLength;
      if (payload[0] !== version || payload.length <= ciphertextStart) return null;
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, payload.subarray(1, 1 + nonceLength), { authTagLength: tagLength });
        decipher.setAAD(context(workspace, hash));
        decipher.setAuthTag(payload.subarray(1 + nonceLength, ciphertextStart));
        return Buffer.concat([decipher.update(payload.subarray(ciphertextStart)), decipher.final()]).toString("utf8");
      } catch {
        return null; // An old key or an invalid envelope must never reveal a code.
      }
    },
  };
}
