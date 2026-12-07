import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFirebaseAuth } from '../src/production/firebaseAuth';
import { MIN_PASSWORD_LENGTH, PASSWORD_REQUIREMENT_TEXT } from '../src/production/passwordPolicy';
import type { ClientConfiguration } from '../src/production/config';

const sdk = vi.hoisted(() => {
  const user = { uid: 'test-user', email: 'member@example.invalid', emailVerified: true, getIdToken: vi.fn().mockResolvedValue('test-token') };
  const auth = { currentUser: user, languageCode: '' };
  return {
    user, auth,
    initializeApp: vi.fn(() => ({})), initializeAuth: vi.fn(() => auth), onIdTokenChanged: vi.fn(),
    signUp: vi.fn().mockResolvedValue({ user }), signIn: vi.fn().mockResolvedValue({ user }),
    reload: vi.fn().mockResolvedValue(undefined), reauthenticate: vi.fn().mockResolvedValue(undefined),
    credential: vi.fn((email: string, password: string) => ({ email, password })),
  };
});

vi.mock('firebase/app', () => ({ initializeApp: sdk.initializeApp }));
vi.mock('firebase/auth', () => ({
  initializeAuth: sdk.initializeAuth, onIdTokenChanged: sdk.onIdTokenChanged,
  createUserWithEmailAndPassword: sdk.signUp, signInWithEmailAndPassword: sdk.signIn,
  reload: sdk.reload, reauthenticateWithCredential: sdk.reauthenticate,
  EmailAuthProvider: { credential: sdk.credential }, browserLocalPersistence: {},
  connectAuthEmulator: vi.fn(), sendEmailVerification: vi.fn(), sendPasswordResetEmail: vi.fn(), signOut: vi.fn(),
}));

const config: ClientConfiguration = {
  mode: 'production', storeId: 'tamaya', apiUrl: 'https://api.example.invalid',
  firebase: { apiKey: 'test-api-key', authDomain: 'auth.example.invalid', projectId: 'test-project', appId: 'test-app' },
};

beforeEach(() => { vi.clearAllMocks(); sdk.signUp.mockResolvedValue({ user: sdk.user }); });

describe('registration password minimum at the Firebase boundary', () => {
  it.each(['1234', '12345'])('rejects a short password before calling Firebase: %s', async (password) => {
    const auth = createFirebaseAuth(config);
    await expect(auth.signUp('member@example.invalid', password)).rejects.toThrow(PASSWORD_REQUIREMENT_TEXT);
    expect(sdk.signUp).not.toHaveBeenCalled();
  });

  it.each(['123456', 'abcdef', 'あいうえおか', '!!!!!!', '  ab  '])('passes six-character input unchanged without complexity rules: %j', async (password) => {
    const auth = createFirebaseAuth(config);
    expect(MIN_PASSWORD_LENGTH).toBe(6);
    await auth.signUp(' member@example.invalid ', password);
    expect(sdk.signUp).toHaveBeenCalledExactlyOnceWith(sdk.auth, 'member@example.invalid', password);
  });

  it('preserves existing long passwords for sign-in and recent-login confirmation', async () => {
    const auth = createFirebaseAuth(config);
    const password = ' existing long password 2026! ';
    await auth.signIn(' member@example.invalid ', password);
    expect(sdk.signIn).toHaveBeenCalledExactlyOnceWith(sdk.auth, 'member@example.invalid', password);
    await auth.reauthenticate(password);
    expect(sdk.credential).toHaveBeenCalledExactlyOnceWith(sdk.user.email, password);
    expect(sdk.reauthenticate).toHaveBeenCalledExactlyOnceWith(sdk.user, { email: sdk.user.email, password });
  });

  it.each(['auth/weak-password', 'auth/password-does-not-meet-requirements'])('uses the same length-only message for Firebase policy errors: %s', async (code) => {
    sdk.signUp.mockRejectedValueOnce({ code });
    await expect(createFirebaseAuth(config).signUp('member@example.invalid', '123456')).rejects.toThrow(PASSWORD_REQUIREMENT_TEXT);
  });
});
