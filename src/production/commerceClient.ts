import type { CommerceApi, CommerceCapabilities } from '../../shared/commerce';
import { commerceRoutes } from '../../shared/commerce';
import type { MenuLayout } from '../../shared/menuLayout';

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
          schemaReady: false, reservationsEnabled: false, paymentMode: 'in_store', pushEnabled: false, chatEnabled: false,
          unavailableReason: '取り置き・通知は準備中です。',
        };
      }
    },
    listOffers: () => request(commerceRoutes.offers, 'GET', undefined, true),
    getMenuLayout: async (staffView = false) => {
      try { return await request<MenuLayout>(staffView ? commerceRoutes.staffMenuLayout : commerceRoutes.menuLayout, 'GET', undefined, !staffView); }
      catch (cause) {
        if (typeof cause !== 'object' || cause === null || !('status' in cause) || cause.status !== 404) throw cause;
        return { ready: false, version: 0, unassignedColumns: 2, sections: [] };
      }
    },
    saveMenuLayout: input => request(commerceRoutes.staffMenuLayout, 'PUT', input),
    listMyReservations: () => request(commerceRoutes.myReservations),
    requestReservation: (input) => request(commerceRoutes.myReservations, 'POST', input),
    listStaffOffers: () => request(commerceRoutes.staffOffers),
    saveOffer: ({ id, ...input }) => request(`${commerceRoutes.staffOffers}${id ? `/${encodeURIComponent(id)}` : ''}`, id ? 'PUT' : 'POST', input),
    listStaffReservations: () => request(commerceRoutes.staffReservations),
    getStaffDashboard: () => request(commerceRoutes.staffDashboard),
    getStaffReservation: (id) => request(`${commerceRoutes.staffReservations}/${encodeURIComponent(id)}`),
    getStaffReservationsPage: ({ filter, cursor }) => request(`${commerceRoutes.staffReservations}/page?filter=${encodeURIComponent(filter)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`),
    setReservationAutoCancelPaused: (id, input) => request(`${commerceRoutes.staffReservations}/${encodeURIComponent(id)}/auto-cancel`, 'POST', input),
    decideReservation: (id, input) => request(`${commerceRoutes.staffReservations}/${encodeURIComponent(id)}/decision`, 'POST', input),
    collectReservation: (id, expectedVersion) => request(`${commerceRoutes.staffReservations}/${encodeURIComponent(id)}/collect`, 'POST', { expectedVersion }),
    listReservationMessages: (id, staffView = false, before) => request(`${staffView ? commerceRoutes.staffReservations : commerceRoutes.myReservations}/${encodeURIComponent(id)}/messages${before ? `?before=${encodeURIComponent(before)}` : ''}`),
    sendReservationMessage: (id, text, staffView = false) => request(`${staffView ? commerceRoutes.staffReservations : commerceRoutes.myReservations}/${encodeURIComponent(id)}/messages`, 'POST', { text }),
    registerPushDevice: (input) => request(commerceRoutes.pushDevices, 'PUT', input),
    unregisterPushDevice: (id) => request(`${commerceRoutes.pushDevices}/${encodeURIComponent(id)}`, 'DELETE'),
    announceTimeSale: (input) => request(commerceRoutes.timeSales, 'POST', input),
    queuePushTest: (installationId, category) => request(commerceRoutes.pushTests, 'POST', { installationId, category }),
    getPushTest: (id) => request(`${commerceRoutes.pushTests}/${encodeURIComponent(id)}`),
  };
}
