import type { StampResult } from '../../shared/contracts';
import type { ProductionApi } from './ports';

type ScanApi = Pick<ProductionApi, 'scanAndGrantStamp' | 'resolveQr'>;
export type StaffScanResult = StampResult & { alreadyStamped: boolean };

/** One award attempt. An already-awarded visit may still need coupon lookup. */
export async function scanStaffVisit(api: ScanApi, qr: string): Promise<StaffScanResult> {
  try {
    const result = await api.scanAndGrantStamp(qr);
    return { ...result, alreadyStamped: false };
  } catch (error) {
    if (typeof error !== 'object' || error === null
      || !('code' in error) || error.code !== 'ALREADY_STAMPED'
      || !('status' in error) || error.status !== 409) throw error;
    // Resolve through the authenticated read-only endpoint. Never reuse a
    // previous customer's selection or send another award request.
    const member = await api.resolveQr(qr);
    return { member, coupon: null, alreadyStamped: true };
  }
}
