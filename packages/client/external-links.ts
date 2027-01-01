// SPDX-License-Identifier: LGPL-3.0-only

const CONTROL = /\p{Cc}/u;
const HTTP_AUTHORITY_PREFIX = /^https?:\/\/(?![/\\])/i;
const MAILTO_PREFIX = /^mailto:(?!\/\/)/i;
const MAILTO_LOCAL = /^[^\s@<>\\/]+$/;
const MAILTO_DOMAIN =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i;

/** Admit only explicit absolute `http://` or `https://` URLs with a valid authority. */
export function safeWebUrl(raw: string | undefined): string | undefined {
  if (!raw || CONTROL.test(raw)) return;
  const trimmed = raw.trim();
  if (!trimmed || !HTTP_AUTHORITY_PREFIX.test(trimmed)) return;
  const afterScheme = trimmed.slice(trimmed.indexOf("://") + 3);
  const authorityEnd = afterScheme.search(/[/?#]/);
  const authority = authorityEnd === -1
    ? afterScheme
    : afterScheme.slice(0, authorityEnd);
  if (!authority || authority.includes("\\")) return;
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      !parsed.hostname
    ) return;
    return parsed.href;
  } catch {
    return;
  }
}

function safeMailtoHref(raw: string): string | undefined {
  if (!MAILTO_PREFIX.test(raw) || raw.includes("#")) return;
  try {
    const parsed = new URL(raw);
    if (
      parsed.protocol !== "mailto:" || parsed.hash ||
      parsed.href.includes("#") || !parsed.pathname
    ) return;
    const recipients = parsed.pathname.split(",");
    if (!recipients.length) return;
    for (const part of recipients) {
      if (!part) return;
      const address = decodeURIComponent(part);
      if (!address || CONTROL.test(address)) return;
      const at = address.indexOf("@");
      if (at <= 0 || at !== address.lastIndexOf("@")) return;
      const local = address.slice(0, at);
      const domain = address.slice(at + 1);
      if (!MAILTO_LOCAL.test(local) || !MAILTO_DOMAIN.test(domain)) return;
    }
    return parsed.href;
  } catch {
    return;
  }
}

/** Admit explicit absolute `http://`, `https://`, or validated `mailto:` destinations. */
export function safeExternalHref(raw: string | undefined): string | undefined {
  if (!raw || CONTROL.test(raw)) return;
  const trimmed = raw.trim();
  if (!trimmed) return;
  return safeWebUrl(trimmed) ?? safeMailtoHref(trimmed);
}

/** Admit a well-formed browser object URL (`blob:http(s)://host/id`). */
export function safeBlobUrl(raw: string | undefined): string | undefined {
  if (!raw || CONTROL.test(raw)) return;
  const trimmed = raw.trim();
  if (!/^blob:/i.test(trimmed)) return;
  const rest = trimmed.slice("blob:".length);
  if (!rest || /^\s/.test(rest) || rest.includes("?")) return;
  const inner = safeWebUrl(rest);
  if (!inner) return;
  try {
    const parsed = new URL(trimmed);
    const innerUrl = new URL(inner);
    if (
      parsed.protocol !== "blob:" ||
      innerUrl.username || innerUrl.password ||
      innerUrl.search ||
      !innerUrl.pathname || innerUrl.pathname === "/"
    ) return;
    return `blob:${inner}`;
  } catch {
    return;
  }
}

/** Admit `http(s)://` or `blob:` URLs safe to open in an image preview tab. */
export function safeWebOrBlobUrl(raw: string | undefined): string | undefined {
  return safeWebUrl(raw) ?? safeBlobUrl(raw);
}

/** Admit destinations safe to open in a new tab (`http(s)://`, `mailto:`, or `blob:`). */
export function safeNewTabHref(raw: string | undefined): string | undefined {
  return safeExternalHref(raw) ?? safeBlobUrl(raw);
}

function safeSamePageHashHref(raw: string | undefined): string | undefined {
  if (!raw || CONTROL.test(raw)) return;
  const trimmed = raw.trim();
  return trimmed.startsWith("#") && trimmed.length > 1 ? trimmed : undefined;
}

/** Shared destination boundary for `<Link>`. */
export function safeLinkDestination(
  raw: string | undefined,
  newTab?: boolean,
): string | undefined {
  return newTab
    ? safeNewTabHref(raw)
    : safeSamePageHashHref(raw) ?? safeExternalHref(raw);
}
