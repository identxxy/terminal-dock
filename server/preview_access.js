const crypto = require("crypto");
const { URL, fileURLToPath } = require("url");

function safeEqualText(left, right) {
  const leftBuffer = Buffer.from(String(left), "utf8");
  const rightBuffer = Buffer.from(String(right), "utf8");

  if (leftBuffer.length !== rightBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function normalizePreviewAccessUrl(rawUrl) {
  const parsed = new URL(rawUrl);

  if (!["file:", "http:", "https:"].includes(parsed.protocol)) {
    throw new Error("Only file://, http://, and https:// URLs are supported.");
  }

  return parsed.href;
}

// A token covers what the page it was issued for may read: a file's directory,
// so its relative resources load without a token each, or a site's whole origin.
function previewAccessScopeForUrl(rawUrl) {
  const parsed = new URL(normalizePreviewAccessUrl(rawUrl));
  parsed.pathname = parsed.protocol === "file:" ? parsed.pathname.slice(0, parsed.pathname.lastIndexOf("/") + 1) : "/";
  parsed.search = "";
  parsed.hash = "";
  return parsed.href;
}

// Signed, expiring tokens that let the Browser frame fetch proxied resources
// without the session cookie (the frame is an opaque origin). Each names its
// holder, the login it was issued to, and is good only while that login is.
function createPreviewAccess(options = {}) {
  const secret = options.secret || crypto.randomBytes(32);
  const ttlMs = options.ttlMs || 2 * 60 * 60 * 1000;
  // A notebook or viewer keeps talking to its service for as long as it is open.
  const siteTtlMs = Math.max(ttlMs, options.siteTtlMs || 24 * 60 * 60 * 1000);
  const now = options.now || Date.now;

  function sign(payloadText) {
    return crypto.createHmac("sha256", secret).update(payloadText).digest("base64url");
  }

  function createToken(targetId, rawUrl, holder) {
    const urlPrefix = previewAccessScopeForUrl(rawUrl);
    const expiresAt = now() + (urlPrefix.startsWith("file:") ? ttlMs : siteTtlMs);
    const payload = { targetId: String(targetId || ""), urlPrefix, expiresAt, holder: String(holder || "") };
    const payloadText = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    return {
      accessToken: `${payloadText}.${sign(payloadText)}`,
      expiresAt: new Date(expiresAt).toISOString(),
      urlPrefix: payload.urlPrefix
    };
  }

  // The holder of a token that covers this URL, or "". Whether the holder is still
  // signed in is the caller's to check.
  function verifyToken(accessToken, targetId, rawUrl) {
    const [payloadText, signature, ...extra] = String(accessToken || "").split(".");

    if (!payloadText || !signature || extra.length || !safeEqualText(signature, sign(payloadText))) {
      return "";
    }

    let payload;
    try {
      payload = JSON.parse(Buffer.from(payloadText, "base64url").toString("utf8"));
    } catch (error) {
      return "";
    }

    if (
      payload.targetId !== String(targetId || "") ||
      !payload.urlPrefix ||
      !Number.isFinite(payload.expiresAt) ||
      payload.expiresAt < now()
    ) {
      return "";
    }

    try {
      return normalizePreviewAccessUrl(rawUrl).startsWith(payload.urlPrefix) ? payload.holder : "";
    } catch (error) {
      return "";
    }
  }

  return { createToken, verifyToken };
}

function filePathFromLocalFileUrl(url) {
  const parsed = new URL(url);

  if (parsed.protocol !== "file:") {
    return "";
  }

  if (parsed.hostname && !["localhost", "127.0.0.1"].includes(parsed.hostname)) {
    throw new Error("file:// URLs must point to the selected host.");
  }

  if (parsed.hostname === "127.0.0.1") {
    parsed.host = "";
  }

  return fileURLToPath(parsed);
}

function parseByteRange(rangeHeader, size) {
  const match = String(rangeHeader || "").match(/^bytes=(\d*)-(\d*)$/);

  if (!match || !Number.isSafeInteger(size) || size < 1) {
    return null;
  }

  const [, startText, endText] = match;
  let start;
  let end;

  if (!startText && !endText) {
    return null;
  }

  if (!startText) {
    const suffixLength = Number(endText);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return null;
    }
    start = Math.max(0, size - suffixLength);
    end = size - 1;
  } else {
    start = Number(startText);
    end = endText ? Number(endText) : size - 1;
  }

  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= size) {
    return null;
  }

  return { start, end: Math.min(end, size - 1) };
}

module.exports = {
  createPreviewAccess,
  filePathFromLocalFileUrl,
  normalizePreviewAccessUrl,
  parseByteRange,
  previewAccessScopeForUrl
};
