import { initializeApp } from 'firebase/app';
import {
  connectAuthEmulator, createUserWithEmailAndPassword,
  EmailAuthProvider, initializeAuth, onIdTokenChanged,
  reauthenticateWithCredential, reload, sendEmailVerification, sendPasswordResetEmail,
  signInWithEmailAndPassword, signOut,
} from 'firebase/auth';
import { authPersistence } from './firebasePersistence';
import { meetsPasswordMinimum, PASSWORD_REQUIREMENT_TEXT } from './passwordPolicy';
import type { ClientConfiguration } from './config';
import type { AuthPort, AuthSnapshot } from './ports';

function friendly(error: unknown): Error {
  const code = (error as { code?: string })?.code;
  const message = code === 'auth/invalid-email' ? 'メールアドレスを確認してください。'
    : code === 'auth/email-already-in-use' ? 'このメールアドレスでは登録できません。ログインまたはパスワードの再設定をお試しください。'
    : code === 'auth/weak-password' || code === 'auth/password-does-not-meet-requirements' ? PASSWORD_REQUIREMENT_TEXT
    : code === 'auth/too-many-requests' ? '操作が続いたため一時的に制限されています。少し時間をおいてください。'
    : code === 'auth/network-request-failed' ? '通信できません。インターネット接続を確認してください。'
    : code === 'auth/requires-recent-login' ? '安全のため、もう一度ログインしてください。'
    : '操作を完了できません。メールアドレスとパスワード、通信状態を確認してください。';
  return new Error(message);
}

export function createFirebaseAuth(config: ClientConfiguration): AuthPort {
  const app = initializeApp(config.firebase, `tamaya-${config.mode}`);
  const auth = initializeAuth(app, { persistence: authPersistence() });
  auth.languageCode = 'ja';
  if (config.authEmulatorUrl) connectAuthEmulator(auth, config.authEmulatorUrl, { disableWarnings: true });
  let snapshot: AuthSnapshot = { loading: true, user: null };
  const listeners = new Set<() => void>();
  let verificationReload: { uid: string; token: Promise<string> } | null = null;
  let requiredVerificationTokenUid: string | null = null;
  const changedDuringReload = () => new Error('ログイン中の会員が変わりました。もう一度ログインしてください。');
  const publish = () => {
    const user = auth.currentUser;
    if (requiredVerificationTokenUid !== null && user?.uid !== requiredVerificationTokenUid) requiredVerificationTokenUid = null;
    snapshot = { loading: false, user: user ? { uid: user.uid, email: user.email, emailVerified: user.emailVerified } : null };
    listeners.forEach((listener) => listener());
  };
  const verificationToken = (user: NonNullable<typeof auth.currentUser>, refreshDetails: boolean) => {
    if (verificationReload?.uid === user.uid) return verificationReload;
    requiredVerificationTokenUid = user.uid;
    // Install this record synchronously. reload() can publish emailVerified=true
    // before the forced token is ready; subscriber API reads must join this work.
    const pending: { uid: string; token: Promise<string> } = {
      uid: user.uid,
      token: Promise.resolve().then(async () => {
        if (refreshDetails) await reload(user);
        if (auth.currentUser?.uid !== user.uid) throw changedDuringReload();
        const token = await user.getIdToken(true);
        if (auth.currentUser?.uid !== user.uid) throw changedDuringReload();
        if (requiredVerificationTokenUid === user.uid) requiredVerificationTokenUid = null;
        return token;
      }).finally(() => { if (verificationReload === pending) verificationReload = null; }),
    };
    verificationReload = pending;
    return pending;
  };
  onIdTokenChanged(auth, publish, () => { snapshot = { loading: false, user: null }; listeners.forEach((fn) => fn()); });
  const attempt = async (fn: () => Promise<unknown>): Promise<void> => { try { await fn(); } catch (error) { throw friendly(error); } };
  return {
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => snapshot,
    signIn: (email, password) => attempt(async () => { await signInWithEmailAndPassword(auth, email.trim(), password); await reload(auth.currentUser!); publish(); }),
    signUp: (email, password) => attempt(async () => {
      if (!meetsPasswordMinimum(password)) throw { code: 'auth/weak-password' };
      await createUserWithEmailAndPassword(auth, email.trim(), password);
      publish();
    }),
    sendVerification: () => attempt(async () => { if (!auth.currentUser) throw new Error(); await sendEmailVerification(auth.currentUser); }),
    resetPassword: async (email) => {
      try { await sendPasswordResetEmail(auth, email.trim()); }
      catch (error) {
        // Avoid revealing whether an email address is registered.
        if ((error as { code?: string }).code !== 'auth/user-not-found') throw friendly(error);
      }
    },
    reloadUser: () => attempt(async () => {
      const user = auth.currentUser;
      if (!user) { publish(); return; }
      await verificationToken(user, true).token;
      publish();
    }),
    signOut: () => attempt(async () => { await signOut(auth); publish(); }),
    reauthenticate: (password) => attempt(async () => {
      const user = auth.currentUser;
      if (!user?.email) throw new Error();
      await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, password));
      await user.getIdToken(true); publish();
    }),
    getIdToken: async (forceRefresh = false) => {
      const user = auth.currentUser;
      if (!user) return null;
      const pending = verificationReload?.uid === user.uid ? verificationReload
        : requiredVerificationTokenUid === user.uid ? verificationToken(user, false) : null;
      // If forcing the verified token previously failed, retry that refresh on
      // the next read instead of falling back to the cached unverified token.
      const token = await (pending ? pending.token : user.getIdToken(forceRefresh));
      // A caller waiting on the previous account must never receive its token
      // after signout or a switch to a different member.
      if (auth.currentUser?.uid !== user.uid) throw changedDuringReload();
      return token;
    },
  };
}
