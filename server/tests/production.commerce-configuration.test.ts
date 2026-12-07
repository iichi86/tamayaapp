import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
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
  it('preserves the exact webhook signing secret through runtime configuration', async () => {
    const secret = '  fixture-webhook-signing-secret  ';
    const config = commerceConfiguration({
      RESERVATIONS_ENABLED: '1', PAYMENT_PROVIDER: 'komoju', KOMOJU_LIVE_APPROVED: '1', KOMOJU_SECRET_KEY: 'fixture-merchant-key',
      KOMOJU_WEBHOOK_SECRET: secret, KOMOJU_APPROVED_METHODS: 'card',
    }, context);
    expect(config.gateway.ready).toBe(true);
    const raw = Buffer.from(JSON.stringify({ resource: 'event', id: 'fixture-event', type: 'payment.authorized', created_at: '2026-12-07T00:00:00Z' }));
    const signature = createHmac('sha256', secret).update(raw).digest('hex');
    // An authentic but irrelevant event is ignored without merchant API calls.
    await expect(config.gateway.verifyWebhook(raw, { 'x-komoju-signature': signature })).resolves.toBeNull();
    const altered = createHmac('sha256', secret.trim()).update(raw).digest('hex');
    await expect(config.gateway.verifyWebhook(raw, { 'x-komoju-signature': altered })).rejects.toMatchObject({ code: 'PAYMENT_SIGNATURE_INVALID' });
  });
  it('does not convert test merchant keys or missing method approval to live payments', () => {
    const base = { RESERVATIONS_ENABLED: '1', PAYMENT_PROVIDER: 'komoju', KOMOJU_LIVE_APPROVED: '1', KOMOJU_SECRET_KEY: 'sk_test_fixture', KOMOJU_WEBHOOK_SECRET: 'fixture-secret', KOMOJU_APPROVED_METHODS: 'card,paypay' };
    expect(commerceConfiguration(base, context).gateway.ready).toBe(false);
    expect(commerceConfiguration({ ...base, KOMOJU_SECRET_KEY: 'sk_live_fixture', KOMOJU_APPROVED_METHODS: '' }, context).gateway.ready).toBe(false);
  });
  it('rejects ambiguous flags and unsupported payment methods without exposing their values', () => {
    expect(() => commerceConfiguration({ PUSH_ENABLED: 'secret-typo' }, context)).toThrow('PUSH_ENABLEDは0か1');
    expect(() => commerceConfiguration({ RESERVATIONS_ENABLED: '1', PAYMENT_PROVIDER: 'komoju', KOMOJU_APPROVED_METHODS: 'private-value' }, context)).toThrow('承認済み');
    expect(() => commerceConfiguration({ PAYMENT_PROVIDER: 'private-value' }, context)).toThrow('PAYMENT_PROVIDER');
  });
  it.each([undefined, 'disabled', 'airpay'])('does not select a candidate merchant when the requested provider is %s', provider => {
    const config = commerceConfiguration({
      RESERVATIONS_ENABLED: '1', PAYMENT_PROVIDER: provider,
      KOMOJU_LIVE_APPROVED: '1', KOMOJU_SECRET_KEY: 'fixture-merchant-key',
      KOMOJU_WEBHOOK_SECRET: 'fixture-webhook-signing-secret', KOMOJU_APPROVED_METHODS: 'card,paypay',
    }, context);
    expect(config.gateway.ready).toBe(false);
    expect(config.gateway.provider).toBe('disabled');
    expect(config.reservationsEnabled).toBe(false);
  });
  it('keeps legacy operations and independent push configuration available with Airpay selected but unconnected', () => {
    const config = commerceConfiguration({ PAYMENT_PROVIDER: 'airpay', RESERVATIONS_ENABLED: '1',
      PUSH_ENABLED: '1', EXPO_PUSH_ACCESS_TOKEN: 'fixture-token', KOMOJU_APPROVED_METHODS: 'unused-other-provider-setting' }, context);
    expect(config.reservationsEnabled).toBe(false);
    expect(config.pushEnabled).toBe(true);
  });
});
