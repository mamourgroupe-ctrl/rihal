import { describe, expect, it } from 'vitest';
import { DomainRuleError } from '../src/domain/domain.errors';
import {
  assertDetectedMimeMatchesDeclared,
  assertDocumentFileSize,
  buildStorageKey,
  detectMimeTypeFromSignature,
  isSafeStorageKey,
  isTenantDocumentStorageKey,
  MAX_DOCUMENT_FILE_SIZE_BYTES,
  normalizeAllowedDocumentMimeType,
} from '../src/domain/document-storage';

describe('storage keys', () => {
  it('builds randomized tenant-prefixed keys', () => {
    const key = buildStorageKey('tenantA', 'doc-1');
    expect(key).toBe('tenants/tenantA/documents/doc-1');
    expect(isSafeStorageKey(key)).toBe(true);
    expect(isSafeStorageKey(buildStorageKey('tenantA'))).toBe(true);
  });

  it('rejects traversal, absolute paths, backslashes and URLs as keys', () => {
    for (const key of [
      '../escape',
      'tenants/../secret',
      '/absolute/path',
      'tenants\\windows\\path',
      'https://files.example.invalid/public.jpg',
      'http://files.example.invalid/public.jpg',
      '',
      'tenants//double-slash',
      'tenants/./dot',
    ]) {
      expect(isSafeStorageKey(key), key).toBe(false);
    }
  });

  it('accepts exactly the current tenant prefixed keys', () => {
    expect(isTenantDocumentStorageKey(buildStorageKey('tenantA', 'doc-1'), 'tenantA')).toBe(true);
    // Server-generated default segment is a random UUID.
    expect(isTenantDocumentStorageKey(buildStorageKey('tenantA'), 'tenantA')).toBe(true);
    expect(isTenantDocumentStorageKey('tenants/tenantA/documents/doc-1', 'tenantA')).toBe(true);
  });

  it('rejects missing prefixes, other tenants, arbitrary paths and malformed keys', () => {
    for (const key of [
      // Another tenant's namespace.
      'tenants/tenantB/documents/doc-1',
      // Prefix trick: tenant segment must match exactly, not as a prefix.
      'tenants/tenantA-evil/documents/doc-1',
      // Missing tenant prefix.
      'documents/doc-1',
      'doc-1',
      'tenantA/documents/doc-1',
      // Arbitrary paths outside the tenant documents layout.
      'avatars/me',
      'private-test/domain/passport-object',
      // Path traversal and unsafe shapes.
      '../other-tenant/passport.jpg',
      'tenants/tenantA/documents/../../secret',
      'tenants/../secret',
      '/tenants/tenantA/documents/doc-1',
      'https://files.example.invalid/public.jpg',
      // Empty and malformed keys.
      '',
      '   ',
      'tenants/tenantA/documents/',
      'tenants/tenantA/documents/doc-1/extra',
      'tenants/tenantA/files/doc-1',
      'tenants//documents/doc-1',
    ]) {
      expect(isTenantDocumentStorageKey(key, 'tenantA'), key).toBe(false);
    }
    // The same valid key must not validate for a different tenant.
    expect(isTenantDocumentStorageKey('tenants/tenantA/documents/doc-1', 'tenantB')).toBe(false);
  });

  it('rejects unsafe tenant segments when building keys', () => {
    expect(() => buildStorageKey('../other')).toThrow(DomainRuleError);
    expect(() => buildStorageKey('tenantA', 'bad/key')).toThrow(DomainRuleError);
  });
});

describe('declared document metadata', () => {
  it('normalizes and allowlists MIME types', () => {
    expect(normalizeAllowedDocumentMimeType(' Image/PNG ')).toBe('image/png');
    expect(normalizeAllowedDocumentMimeType('application/pdf')).toBe('application/pdf');
    expect(() => normalizeAllowedDocumentMimeType('application/x-msdownload')).toThrow(DomainRuleError);
    expect(() => normalizeAllowedDocumentMimeType('text/html')).toThrow(DomainRuleError);
  });

  it('enforces the size ceiling', () => {
    expect(() => assertDocumentFileSize(MAX_DOCUMENT_FILE_SIZE_BYTES)).not.toThrow();
    expect(() => assertDocumentFileSize(MAX_DOCUMENT_FILE_SIZE_BYTES + 1)).toThrow(DomainRuleError);
    expect(() => assertDocumentFileSize(0)).toThrow(DomainRuleError);
    expect(() => assertDocumentFileSize(1.5)).toThrow(DomainRuleError);
  });
});

describe('signature detection (not malware scanning)', () => {
  const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const webp = new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
  ]);

  it('detects PDF, JPEG, PNG and WEBP signatures', () => {
    expect(detectMimeTypeFromSignature(pdf)).toBe('application/pdf');
    expect(detectMimeTypeFromSignature(jpeg)).toBe('image/jpeg');
    expect(detectMimeTypeFromSignature(png)).toBe('image/png');
    expect(detectMimeTypeFromSignature(webp)).toBe('image/webp');
    expect(detectMimeTypeFromSignature(new Uint8Array([0x4d, 0x5a, 0x90, 0x00]))).toBeNull();
    expect(detectMimeTypeFromSignature(new Uint8Array())).toBeNull();
  });

  it('accepts a matching declared type and rejects mismatches', () => {
    expect(() => assertDetectedMimeMatchesDeclared('application/pdf', pdf)).not.toThrow();
    expect(() => assertDetectedMimeMatchesDeclared('image/jpeg', pdf)).toThrow(DomainRuleError);
    expect(() => assertDetectedMimeMatchesDeclared('application/pdf', new Uint8Array([0x4d, 0x5a, 0x90, 0x00]))).toThrow(
      DomainRuleError,
    );
  });
});
