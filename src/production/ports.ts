import type {
  AccountDeletion, AccountSnapshot, AuditRecord, BirthdayMonthInput, CouponResult, MemberPresentation,
  MemberSummary, ServerMember, ServerNotice, StaffAccount, StaffRole, StampResult,
  StoreInfo, StoreStats,
} from '../../shared/contracts';
import type { CommerceApi } from '../../shared/commerce';
import type { StoreCalendarApi } from '../../shared/storeCalendar';

export interface AuthUser { uid: string; email: string | null; emailVerified: boolean }
export interface AuthSnapshot { loading: boolean; user: AuthUser | null }
export interface AuthPort {
  subscribe(listener: () => void): () => void;
  getSnapshot(): AuthSnapshot;
  signIn(email: string, password: string): Promise<void>;
  signUp(email: string, password: string): Promise<void>;
  sendVerification(): Promise<void>;
  resetPassword(email: string): Promise<void>;
  reloadUser(): Promise<void>;
  signOut(): Promise<void>;
  reauthenticate(password: string): Promise<void>;
  getIdToken(forceRefresh?: boolean): Promise<string | null>;
}
export interface ProductionApi {
  /** Absent on legacy/local adapters; the production HTTP client supplies it. */
  commerce?: CommerceApi;
  calendar?: StoreCalendarApi;
  birthday?: {
    register(input: BirthdayMonthInput): Promise<AccountSnapshot>;
    redeem(couponId: string, eligiblePurchaseConfirmed: boolean): Promise<CouponResult>;
  };
  signupReward?: {
    redeem(couponId: string, eligiblePurchaseConfirmed: boolean): Promise<CouponResult>;
  };
  store(): Promise<StoreInfo>;
  notices(): Promise<ServerNotice[]>;
  me(): Promise<AccountSnapshot>;
  register(input: { nickname: string; acceptedTermsVersion: string; acceptedPrivacyVersion: string }): Promise<ServerMember>;
  updateNickname(nickname: string): Promise<ServerMember>;
  qr(): Promise<MemberPresentation>;
  deleteAccount(): Promise<AccountDeletion>;
  staffMembers(query: string): Promise<MemberSummary[]>;
  staffMember(id: string): Promise<ServerMember>;
  resolveQr(qr: string): Promise<ServerMember>;
  grantStamp(id: string, purchaseAmountYen: number): Promise<StampResult>;
  scanAndGrantStamp(qr: string): Promise<StampResult>;
  grantVisitStamp(id: string): Promise<StampResult>;
  redeemCoupon(id: string, purchaseAmountYen?: number): Promise<CouponResult>;
  saveNotice(input: { id?: string; title: string; body: string; notify?: boolean; expectedVersion?: number }): Promise<ServerNotice>;
  deleteNotice(id: string): Promise<{ deleted: true }>;
  stats(): Promise<StoreStats>;
  staffAccounts(): Promise<StaffAccount[]>;
  setStaffAccount(uid: string, input: { role: StaffRole; active: boolean }): Promise<StaffAccount>;
  audit(): Promise<AuditRecord[]>;
}
