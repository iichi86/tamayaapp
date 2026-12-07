import type { CommerceApi, CommerceCapabilities } from '../../shared/commerce';
import { commerceRoutes } from '../../shared/commerce';

/** Uses the normal production transport so authentication and operation IDs stay shared. */
export type CommerceTransport = <T>(path: string, method?: string, body?: unknown, publicRead?: boolean) => Promise<T>;

export function createCommerceClient(request: CommerceTransport): CommerceApi {
  return {
    getCapabilities: async () => {
      try { return await request<CommerceCapabilities>(commerceRoutes.capabilities, 'GET', undefined, true); }
      catch (cause) {
        // A new client may briefly reach the previous server during a staged rollout.
        // This compatibility fallback is deliberately limited to this one route/status.
        if (typeof cause !== 'object' || cause === null || !('status' in cause) || cause.status !== 404) throw cause;
        return {
          schemaReady: false, reservationsEnabled: false, paymentsReady: false, pushEnabled: false,
          paymentMethods: [], unavailableReason: '取り置き・オンライン決済・通知は準備中です。',
        };
      }
    },
    listOffers: () => request(commerceRoutes.offers, 'GET', undefined, true),
    listMyReservations: () => request(commerceRoutes.myReservations),
    requestReservation: (input) => request(commerceRoutes.myReservations, 'POST', input),
    checkout: (id, method) => request(`${commerceRoutes.myReservations}/${encodeURIComponent(id)}/checkout`, 'POST', { method }),
    listStaffOffers: () => request(commerceRoutes.staffOffers),
    saveOffer: ({ id, ...input }) => request(`${commerceRoutes.staffOffers}${id ? `/${encodeURIComponent(id)}` : ''}`, id ? 'PUT' : 'POST', input),
    listStaffReservations: () => request(commerceRoutes.staffReservations),
    decideReservation: (id, input) => request(`${commerceRoutes.staffReservations}/${encodeURIComponent(id)}/decision`, 'POST', input),
    collectReservation: (id, expectedVersion) => request(`${commerceRoutes.staffReservations}/${encodeURIComponent(id)}/collect`, 'POST', { expectedVersion }),
    registerPushDevice: (input) => request(commerceRoutes.pushDevices, 'PUT', input),
    unregisterPushDevice: (id) => request(`${commerceRoutes.pushDevices}/${encodeURIComponent(id)}`, 'DELETE'),
    announceTimeSale: (input) => request(commerceRoutes.timeSales, 'POST', input),
  };
}
