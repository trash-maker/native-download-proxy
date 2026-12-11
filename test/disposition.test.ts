import { describe, expect, it } from 'vitest';
import { encodeRfc5987, parseDispositionFilename, toAttachmentDisposition } from '../src/disposition';

describe('toAttachmentDisposition', () => {
  it('uses an explicit filename (RFC 5987)', () => {
    expect(toAttachmentDisposition('inline; filename="x.pdf"', 'Résumé (1).pdf')).toBe(
      "attachment; filename*=UTF-8''R%C3%A9sum%C3%A9%20%281%29.pdf",
    );
  });
  it('keeps an upstream attachment', () => {
    expect(toAttachmentDisposition('attachment; filename="a.csv"')).toBe('attachment; filename="a.csv"');
    expect(toAttachmentDisposition("Attachment; filename*=UTF-8''%E2%82%AC.txt")).toBe(
      "Attachment; filename*=UTF-8''%E2%82%AC.txt",
    );
  });
  it('adds a filename to a bare attachment', () => {
    expect(toAttachmentDisposition('attachment')).toBe('attachment; filename="download"');
  });
  it('rewrites inline to attachment keeping parameters', () => {
    expect(toAttachmentDisposition('inline; filename="report.pdf"; size=10')).toBe(
      'attachment; filename="report.pdf"; size=10',
    );
    expect(toAttachmentDisposition('inline')).toBe('attachment; filename="download"');
  });
  it('handles a missing type', () => {
    expect(toAttachmentDisposition('filename="a.txt"')).toBe('attachment; filename="a.txt"');
  });
  it('defaults when absent', () => {
    expect(toAttachmentDisposition(null)).toBe('attachment; filename="download"');
    expect(toAttachmentDisposition('  ')).toBe('attachment; filename="download"');
  });
});

describe('parseDispositionFilename', () => {
  it.each([
    ['attachment; filename="a b.txt"', 'a b.txt'],
    ['attachment; filename=plain.txt', 'plain.txt'],
    ['attachment; filename="q\\"uote.txt"', 'q"uote.txt'],
    ["attachment; filename*=UTF-8''%E2%82%AC%20rates.pdf", '€ rates.pdf'],
    ["attachment; filename=\"fallback.pdf\"; filename*=UTF-8''%C3%A9.pdf", 'é.pdf'],
    ["attachment; filename*=iso-8859-1'en'%E9t%E9.txt", 'été.txt'],
    ["attachment; filename*=UTF-8''%E0%A4%A; filename=\"ok.txt\"", 'ok.txt'],
    ['inline', undefined],
    [null, undefined],
  ])('%s → %s', (header, expected) => {
    expect(parseDispositionFilename(header)).toBe(expected);
  });
  it('round-trips with the encoder', () => {
    const name = "naïve 'quoted' (copy)*.txt";
    expect(parseDispositionFilename(`attachment; filename*=UTF-8''${encodeRfc5987(name)}`)).toBe(name);
  });
});
