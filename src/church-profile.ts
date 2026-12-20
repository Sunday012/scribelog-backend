import type { Pool } from "pg";
import { InvitationError } from "./invitations.js";

const maxLogoLength = 180000;

type ChurchProfile = {
  contactEmail: string;
  phone: string;
  address: string;
  website: string;
  logoDataUrl: string | null;
};

function invalidLogo(): never {
  throw new InvitationError(400, "Choose a prepared JPG, PNG, or WebP logo up to 320 pixels wide and high.");
}

function allowedDimensions(width: number, height: number) {
  return width >= 1 && width <= 320 && height >= 1 && height <= 320;
}

function imageDimensionsOkay(bytes: Buffer, type: string) {
  if (type === "png") {
    if (bytes.length < 33 || bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" ||
        bytes.readUInt32BE(8) !== 13 || bytes.toString("ascii", 12, 16) !== "IHDR" ||
        !allowedDimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20))) return false;
    // Restrict uploads to nonanimated logos.
    for (let p = 8; p + 12 <= bytes.length;) {
      const end = p + 12 + bytes.readUInt32BE(p);
      if (end > bytes.length) return false;
      const chunk = bytes.toString("ascii", p + 4, p + 8);
      if (chunk === "acTL") return false;
      if (chunk === "IEND") return end === bytes.length && end === p + 12;
      p = end;
    }
    return false;
  }
  if (type === "jpeg") {
    if (bytes.length < 12 || bytes.readUInt16BE(0) !== 0xffd8 ||
        bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return false;
    for (let p = 2; p + 4 <= bytes.length;) {
      if (bytes[p++] !== 0xff) return false;
      while (bytes[p] === 0xff) p++;
      const marker = bytes[p++];
      if (marker === 0xda || p + 2 > bytes.length) return false;
      const size = bytes.readUInt16BE(p);
      if (size < 2 || p + size > bytes.length) return false;
      if ([0xc0, 0xc1, 0xc2].includes(marker)) {
        return size >= 8 && allowedDimensions(bytes.readUInt16BE(p + 5), bytes.readUInt16BE(p + 3));
      }
      p += size;
    }
    return false;
  }
  if (bytes.length < 25 || bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WEBP" ||
      bytes.readUInt32LE(4) !== bytes.length - 8) return false;
  const kind = bytes.toString("ascii", 12, 16);
  if (bytes.readUInt32LE(16) > bytes.length - 20) return false;
  if (kind === "VP8X" && bytes.length >= 30 && bytes.readUInt32LE(16) === 10) {
    return (bytes[20] & 2) === 0 && allowedDimensions(bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1);
  }
  if (kind === "VP8L" && bytes.readUInt32LE(16) >= 5 && bytes[20] === 0x2f) {
    const size = bytes.readUInt32LE(21);
    return allowedDimensions((size & 0x3fff) + 1, ((size >>> 14) & 0x3fff) + 1);
  }
  return kind === "VP8 " && bytes.length >= 30 && bytes.readUInt32LE(16) >= 10 &&
    bytes.subarray(23, 26).toString("hex") === "9d012a" &&
    allowedDimensions(bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff);
}

export function parseChurchProfile(input: unknown): ChurchProfile {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new InvitationError(400, "Enter a valid church profile.");
  const data = input as Record<string, unknown>;
  const field = (key: string, label: string, max: number) => {
    const value = data[key];
    if (value === undefined) return "";
    if (typeof value !== "string" || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) {
      throw new InvitationError(400, "Enter a valid " + label + ".");
    }
    return value.trim();
  };
  const contactEmail = field("contactEmail", "church email", 254);
  if (contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(contactEmail)) throw new InvitationError(400, "Enter a valid church email.");
  const phone = field("phone", "church phone number", 40);
  if (phone && (!/^\+?[\d ()#xX.-]+$/u.test(phone) || phone.replace(/\D/g, "").length < 3)) throw new InvitationError(400, "Enter a valid church phone number.");
  const address = field("address", "church address", 300);
  const website = field("website", "church website", 300);
  if (website) {
    let url: URL;
    try { url = new URL(website); }
    catch { throw new InvitationError(400, "Enter a website beginning with https:// or http://."); }
    if (!/^https?:\/\/[^\s\\]+$/iu.test(website) || !["https:", "http:"].includes(url.protocol) || url.username || url.password || !url.hostname) {
      throw new InvitationError(400, "Enter a website beginning with https:// or http://.");
    }
  }
  const image = data.logoDataUrl;
  let logoDataUrl: string | null = null;
  if (image !== undefined && image !== null) {
    if (typeof image !== "string" || image.length > maxLogoLength) invalidLogo();
    const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(image);
    if (!match) invalidLogo();
    const decoded = Buffer.from(match[2], "base64");
    if (decoded.toString("base64") !== match[2] || !imageDimensionsOkay(decoded, match[1])) invalidLogo();
    logoDataUrl = image;
  }
  return { contactEmail, phone, address, website, logoDataUrl };
}

type ProfileRow = ChurchProfile & { profileId: string | null };

export function createChurchProfiles(pool: Pool) {
  return {
    async read(workspace: string, user: string) {
      const sql = 'select p.workspace_id as "profileId", p.contact_email as "contactEmail", p.phone, p.address, p.website, p.logo_data_url as "logoDataUrl" from app_workspace_member m left join app_workspace_profile p on p.workspace_id=m.workspace_id where m.workspace_id=$1 and m.user_id=$2';
      const { rows: [row] } = await pool.query<ProfileRow>(sql, [workspace, user]);
      if (!row) throw new InvitationError(404, "Workspace not found.");
      const { profileId, ...profile } = row;
      return { profile: profileId ? profile : null };
    },
    async write(workspace: string, user: string, input: unknown) {
      const profile = parseChurchProfile(input);
      const db = await pool.connect();
      try {
        await db.query("begin");
        const { rowCount } = await db.query("select 1 from app_workspace_member where workspace_id=$1 and user_id=$2 and role in ('owner','admin') for share", [workspace, user]);
        if (!rowCount) throw new InvitationError(403, "Only workspace owners and administrators can edit its profile.");
        await db.query("insert into app_workspace_profile (workspace_id,contact_email,phone,address,website,logo_data_url) values ($1,$2,$3,$4,$5,$6) on conflict (workspace_id) do update set contact_email=excluded.contact_email,phone=excluded.phone,address=excluded.address,website=excluded.website,logo_data_url=excluded.logo_data_url", [workspace,profile.contactEmail,profile.phone,profile.address,profile.website,profile.logoDataUrl]);
        await db.query("commit");
        return { profile };
      } catch (error) {
        await db.query("rollback");
        throw error;
      } finally { db.release(); }
    },
  };
}
