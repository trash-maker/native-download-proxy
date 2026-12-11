/**
 * Content-Disposition helpers shared by the worker (rewriting) and the
 * page-side blob fallback (parsing). Pure functions, no DOM access.
 */

/** RFC 5987 / RFC 8187 encoding for `filename*=UTF-8''…`. */
export function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(
    /['()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
  );
}

/**
 * Builds the `Content-Disposition` header the worker returns to the browser.
 * - explicit filename → `attachment; filename*=UTF-8''<encoded>`
 * - upstream `attachment…` → kept as is (a filename is added when it has none,
 *   otherwise the browser would name the file after the job id)
 * - upstream `inline…` (or any other type) → type rewritten to `attachment`, parameters kept
 * - nothing → `attachment; filename="download"`
 */
export function toAttachmentDisposition(
  upstream: string | null | undefined,
  filename?: string,
): string {
  if (filename) return `attachment; filename*=UTF-8''${encodeRfc5987(filename)}`;
  const value = (upstream ?? '').trim();
  const semi = value.indexOf(';');
  const head = (semi === -1 ? value : value.slice(0, semi)).trim();
  // A parameter list without a disposition type, e.g. `filename="a.pdf"`.
  const params = head.includes('=') ? value : semi === -1 ? '' : value.slice(semi + 1).trim();
  // Without a filename the browser would name the file after the job id in the URL.
  if (!/filename\*?\s*=/i.test(params)) return 'attachment; filename="download"';
  if (/^attachment$/i.test(head)) return value;
  return `attachment; ${params}`;
}

/** Extracts the filename from a Content-Disposition value (`filename*` wins). */
export function parseDispositionFilename(header: string | null | undefined): string | undefined {
  if (!header) return undefined;
  const star = /filename\*\s*=\s*([^;]+)/i.exec(header);
  if (star) {
    const raw = star[1]!.trim().replace(/^"(.*)"$/, '$1');
    const m = /^([\w!#$%&+^`{}~-]*)'[^']*'(.*)$/.exec(raw);
    const encoded = m ? m[2]! : raw;
    const charset = m ? m[1]!.toLowerCase() : 'utf-8';
    try {
      if (charset === 'utf-8' || charset === '') return decodeURIComponent(encoded);
      // ISO-8859-1: percent-decode bytes as Latin-1.
      return encoded.replace(/%([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
    } catch {
      /* malformed: fall through to plain filename */
    }
  }
  const plain = /(?:^|;)\s*filename\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;]*))/i.exec(header);
  if (plain) {
    const v = plain[1] !== undefined ? plain[1].replace(/\\(.)/g, '$1') : plain[2]!.trim();
    return v || undefined;
  }
  return undefined;
}
