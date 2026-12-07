import { describe, expect, it } from 'vitest';
import { commerceConfiguration } from '../src/production/commerceConfiguration.js';

const context = { environment: 'production' as const, publicBaseUrl: 'https://api.example.test' };
describe('store-payment pickup runtime configuration', () => {
  it('keeps deployment gates disabled until explicitly enabled', () => {
    const config = commerceConfiguration({}, context);
    expect(config.reservationsEnabled).toBe(false);
    expect(config.pushEnabled).toBe(false);
    expect(config).not.toHaveProperty('gateway');
  });
  it('enables pickup without an online merchant or push credentials', () => {
    const config = commerceConfiguration({ RESERVATIONS_ENABLED: '1' }, context);
    expect(config.reservationsEnabled).toBe(true);
    expect(config.pushEnabled).toBe(false);
  });
  it('ignores obsolete online-payment settings without activating payment', () => {
    const config = commerceConfiguration({ RESERVATIONS_ENABLED: '1', PAYMENT_PROVIDER: 'komoju',
      KOMOJU_LIVE_APPROVED: '1', KOMOJU_SECRET_KEY: 'unused-fixture', KOMOJU_APPROVED_METHODS: 'unused-setting' }, context);
    expect(config.reservationsEnabled).toBe(true);
    expect(config).not.toHaveProperty('gateway');
    expect(config).not.toHaveProperty('returnOrigin');
  });
  it('requires explicit delivery opt-in and a server-only Expo token in production', () => {
    expect(commerceConfiguration({ EXPO_PUSH_ACCESS_TOKEN: 'fixture-token' }, context).pushEnabled).toBe(false);
    expect(commerceConfiguration({ PUSH_ENABLED: '1' }, context).pushEnabled).toBe(false);
    expect(commerceConfiguration({ PUSH_ENABLED: '1', EXPO_PUSH_ACCESS_TOKEN: 'fixture-token' }, context).pushEnabled).toBe(true);
    expect(commerceConfiguration({ PUSH_ENABLED: '1' }, { ...context, environment: 'local' }).pushEnabled).toBe(true);
  });
  it('rejects ambiguous active flags without exposing their supplied values', () => {
    for (const name of ['RESERVATIONS_ENABLED', 'PUSH_ENABLED']) {
      expect(() => commerceConfiguration({ [name]: 'private-invalid-value' }, context)).toThrow(name + 'は0か1');
    }
  });
});
