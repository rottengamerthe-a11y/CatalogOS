import { describe, expect, it } from 'vitest';
import { buildInviteLink, readInviteToken, stripInviteHash } from '@/lib/invite-links';

describe('readInviteToken', () => {
  it('reads the token from a fragment', () => {
    expect(readInviteToken('#token=raw-token-123')).toBe('raw-token-123');
  });

  it('accepts a fragment without the leading hash', () => {
    expect(readInviteToken('token=raw-token-123')).toBe('raw-token-123');
  });

  it('decodes percent-encoded tokens', () => {
    expect(readInviteToken('#token=a%2Fb%2Bc')).toBe('a/b+c');
  });

  it('returns null when the fragment is empty or has no token', () => {
    expect(readInviteToken('')).toBeNull();
    expect(readInviteToken('#')).toBeNull();
    expect(readInviteToken('#token=')).toBeNull();
    expect(readInviteToken('#other=value')).toBeNull();
  });
});

describe('stripInviteHash', () => {
  it('removes the fragment while preserving the path and query string', () => {
    window.history.replaceState(null, '', '/accept-invite?source=email#token=secret');
    stripInviteHash();
    expect(window.location.pathname).toBe('/accept-invite');
    expect(window.location.search).toBe('?source=email');
    expect(window.location.hash).toBe('');
  });

  it('does nothing when there is no fragment', () => {
    window.history.replaceState(null, '', '/accept-invite');
    expect(() => stripInviteHash()).not.toThrow();
    expect(window.location.pathname).toBe('/accept-invite');
  });
});

describe('buildInviteLink', () => {
  it('places the encoded token in the fragment', () => {
    expect(buildInviteLink('https://app.example.com', 'a/b+c')).toBe(
      'https://app.example.com/accept-invite#token=a%2Fb%2Bc',
    );
  });

  it('trims trailing slashes from the origin', () => {
    expect(buildInviteLink('https://app.example.com/', 'token')).toBe(
      'https://app.example.com/accept-invite#token=token',
    );
  });
});
