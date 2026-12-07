import { describe, expect, it } from 'vitest';
import { commerceConfiguration } from '../src/production/commerceConfiguration.js';

const context = { environment: 'production' as const, publicBaseUrl: 'https://api.example.test' };
describe('commerce runtime configuration', () => {
  it('keeps new services disabled without credentials or flags', () => {
    const config = commerceConfiguration({}, context);
    expect(config.gateway.ready).toBe(false);
    expect(config.reservationsEnabled).toBe(false);
    expect(config.pushEnabled).toBe(false);
  });
  it('does not break the existing server if requested services are not connected', () => {
    const config = commerceConfiguration({ RESERVATIONS_ENABLED: '1', PUSH_ENABLED: '1' }, context);
    expect(config.gateway.ready).toBe(false);
    expect(config.reservationsEnabled).toBe(false);
    expect(config.pushEnabled).toBe(false);
  });
  it('requires both an explicit delivery flag and a server-only Expo token in production', () => {
    expect(commerceConfiguration({ EXPO_PUSH_ACCESS_TOKEN: 'fixture-token' }, context).pushEnabled).toBe(false);
    expect(commerceConfiguration({ PUSH_ENABLED: '1', EXPO_PUSH_ACCESS_TOKEN: 'fixture-token' }, context).pushEnabled).toBe(true);
    expect(commerceConfiguration({ PUSH_ENABLED: '1' }, { ...context, environment: 'local' }).pushEnabled).toBe(true);
  });
  it('does not convert test merchant keys or missing method approval to live payments', () => {
    const base = { RESERVATIONS_ENABLED: '1', KOMOJU_LIVE_APPROVED: '1', KOMOJU_SECRET_KEY: 'sk_test_fixture', KOMOJU_WEBHOOK_SECRET: 'fixture-secret', KOMOJU_APPROVED_METHODS: 'card,paypay' };
    expect(commerceConfiguration(base, context).gateway.ready).toBe(false);
    expect(commerceConfiguration({ ...base, KOMOJU_SECRET_KEY: 'sk_live_fixture', KOMOJU_APPROVED_METHODS: '' }, context).gateway.ready).toBe(false);
  });
  it('rejects ambiguous flags and unsupported payment methods without exposing their values', () => {
    expect(() => commerceConfiguration({ PUSH_ENABLED: 'secret-typo' }, context)).toThrow('PUSH_ENABLEDは0か1');
    expect(() => commerceConfiguration({ KOMOJU_APPROVED_METHODS: 'private-value' }, context)).toThrow('承認済み');
  });
});
