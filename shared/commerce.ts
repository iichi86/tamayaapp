import type { MenuLayout, SaveMenuLayout } from './menuLayout.js';

/** Physical goods only. Prices are integer JPY and are always computed by the server. */
export type PaymentMethod = 'card' | 'paypay';
// Historical payment states remain readable, but no online payment action is exposed.
export type ReservationStatus = 'requested' | 'approved' | 'awaiting_payment' | 'paid' | 'rejected'
  | 'cancelled' | 'expired' | 'collected' | 'refund_required' | 'refunded';

export const PICKUP_POLICY_VERSION = '2026-12-10-1';
export const PICKUP_LIFECYCLE_VERSION = 1;

export interface PickupLifecycle {
  policyVersion: string;
  autoCancelAt: string;
  autoCancelPaused: boolean;
  autoCancelPausedAt: string | null;
  autoCancelledAt: string | null;
}
export type StaffReservationFilter = 'all' | 'requested' | 'approved' | 'today' | 'overdue' | 'held' | 'history';
export interface StaffReservationPageInput { filter: StaffReservationFilter; cursor?: string }
export interface StaffReservationPage { reservations: PickupReservation[]; nextCursor: string | null; total: number; now: string }
export interface PickupStaffDashboard {
  now: string;
  japanDate: string;
  counts: Record<StaffReservationFilter, number>;
}
export interface SetReservationAutoCancelPaused { expectedVersion: number; paused: boolean; confirmImmediateCancel?: boolean }

export interface CommerceCapabilities {
  schemaReady: boolean;
  reservationsEnabled: boolean;
  paymentMode: 'in_store';
  pushEnabled: boolean;
  /** False until the reservation-message schema is available; pickup still works. */
  chatEnabled: boolean;
  /** Optional for compatibility with servers published before the own-device test API. */
  pushTestEnabled?: boolean;
  /** Optional for older servers; store announcements have their own consent. */
  noticePushEnabled?: boolean;
  /** Browser notifications require their own standard Web Push configuration. */
  webPushReady?: boolean;
  webPushPublicKey?: string;
  webPushVersion?: number;
  /** Custom categories and columns are optional for older servers. */
  menuLayoutReady?: boolean;
  pickupLifecycleReady?: boolean;
  pickupLifecycleVersion?: number;
  pickupPolicyVersion?: string;
  unavailableReason: string | null;
}
export interface PickupOffer {
  id: string;
  name: string;
  description: string;
  priceYen: number;
  published: boolean;
  version: number;
  updatedAt: string;
}
export interface SavePickupOffer {
  id?: string;
  expectedVersion?: number;
  name: string;
  description: string;
  priceYen: number;
  published: boolean;
}
export interface PickupReservation {
  id: string;
  offerId: string;
  productName: string;
  unitPriceYen: number;
  quantity: number;
  totalAmountYen: number;
  desiredPickupAt: string;
  note: string;
  customerName: string;
  customerPhone: string;
  status: ReservationStatus;
  version: number;
  createdAt: string;
  updatedAt: string;
  customer: { nickname: string; number: string } | null;
  lifecycle?: PickupLifecycle;
}
export interface RequestPickupReservation {
  offerId: string;
  expectedOfferVersion: number;
  quantity: number;
  desiredPickupAt: string;
  note: string;
  customerName: string;
  customerPhone: string;
  acceptedPickupPolicyVersion?: string;
}
export interface DecidePickupReservation { decision: 'approve' | 'reject'; expectedVersion: number }
export interface PickupChatMessage {
  id: string;
  reservationId: string;
  sequence: number;
  senderRole: 'customer' | 'staff';
  text: string;
  createdAt: string;
}
export interface PickupChatPage {
  /** Oldest first. The initial page contains the latest 50 messages. */
  messages: PickupChatMessage[];
  nextCursor: string | null;
  canSend: boolean;
}
export interface CheckoutSession { id: string; url: string; expiresAt: string }
export interface WebPushSubscription {
  endpoint: string;
  expirationTime?: number | null;
  keys: { p256dh: string; auth: string };
}
interface PushDevicePreferences {
  installationId: string;
  bookingUpdates: boolean;
  marketing: boolean;
  /** Missing in older apps and treated as no announcement consent. */
  notices?: boolean;
}
export type RegisterPushDevice = PushDevicePreferences & (
  | { token: string; platform: 'ios' | 'android' }
  | { platform: 'web'; subscription: WebPushSubscription; bindingId: string }
);
export interface TimeSaleInput { title: string; body: string }
export interface TimeSaleResult { id: string; queued: boolean; recipients: number }
export type PushTestCategory = 'booking' | 'marketing' | 'notices';
export interface PushTestStatus {
  id: string;
  category: PushTestCategory;
  state: 'pending' | 'leased' | 'accepted' | 'delivered' | 'failed';
  errorCode: string | null;
  createdAt: string;
  updatedAt: string;
}

/** All methods share the normal authenticated and idempotent production API transport. */
export interface CommerceApi {
  getCapabilities(): Promise<CommerceCapabilities>;
  listOffers(): Promise<PickupOffer[]>;
  listMyReservations(): Promise<PickupReservation[]>;
  requestReservation(input: RequestPickupReservation): Promise<PickupReservation>;
  listStaffOffers(): Promise<PickupOffer[]>;
  saveOffer(input: SavePickupOffer): Promise<PickupOffer>;
  getMenuLayout?(staffView?: boolean): Promise<MenuLayout>;
  saveMenuLayout?(input: SaveMenuLayout): Promise<MenuLayout>;
  listStaffReservations(): Promise<PickupReservation[]>;
  getStaffDashboard?(): Promise<PickupStaffDashboard>;
  getStaffReservation?(id: string): Promise<PickupReservation>;
  getStaffReservationsPage?(input: StaffReservationPageInput): Promise<StaffReservationPage>;
  setReservationAutoCancelPaused?(id: string, input: SetReservationAutoCancelPaused): Promise<PickupReservation>;
  decideReservation(id: string, input: DecidePickupReservation): Promise<PickupReservation>;
  collectReservation(id: string, expectedVersion: number): Promise<PickupReservation>;
  listReservationMessages(id: string, staffView?: boolean, before?: string): Promise<PickupChatPage>;
  sendReservationMessage(id: string, text: string, staffView?: boolean): Promise<PickupChatMessage>;
  registerPushDevice(input: RegisterPushDevice): Promise<{ registered: true }>;
  unregisterPushDevice(installationId: string): Promise<{ removed: true }>;
  announceTimeSale(input: TimeSaleInput): Promise<TimeSaleResult>;
  queuePushTest(installationId: string, category: PushTestCategory): Promise<PushTestStatus>;
  getPushTest(id: string): Promise<PushTestStatus>;
}

export const commerceRoutes = {
  capabilities: '/commerce/capabilities',
  offers: '/commerce/offers',
  myReservations: '/commerce/me/reservations',
  staffOffers: '/commerce/staff/offers',
  menuLayout: '/commerce/menu-layout',
  staffMenuLayout: '/commerce/staff/menu-layout',
  staffReservations: '/commerce/staff/reservations',
  staffDashboard: '/commerce/staff/dashboard',
  pushDevices: '/commerce/me/push-devices',
  timeSales: '/commerce/staff/time-sales',
  pushTests: '/commerce/me/push-tests',
} as const;
