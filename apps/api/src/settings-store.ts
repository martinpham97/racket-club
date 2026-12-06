import {
  type BookingRules,
  type Branding,
  defaultBookingRules,
  noPaymentDetails,
  type PaymentDetails,
} from '@racket-club/core';

/**
 * Per-tenant settings. Phase 0 ships an in-memory store for local dev and tests;
 * the DynamoDB implementation (pk TENANT, sk SETTINGS) follows in the next step.
 */
export interface SettingsStore {
  getBranding(tenantId: string): Promise<Partial<Branding> | undefined>;
  saveBranding(tenantId: string, branding: Partial<Branding>): Promise<void>;
  getActivePlugins(tenantId: string): Promise<string[]>;
  setActivePlugins(tenantId: string, ids: string[]): Promise<void>;
  /** The coach's booking rules, or the defaults. */
  getBookingRules(tenantId: string): Promise<BookingRules>;
  saveBookingRules(tenantId: string, rules: BookingRules): Promise<void>;
  /** How students pay the coach by hand; nothing until the coach fills it in. */
  getPaymentDetails(tenantId: string): Promise<PaymentDetails>;
  savePaymentDetails(tenantId: string, details: PaymentDetails): Promise<void>;
}

export function memorySettingsStore(initial: { activePlugins?: string[] } = {}): SettingsStore {
  const branding = new Map<string, Partial<Branding>>();
  const plugins = new Map<string, string[]>();
  const rules = new Map<string, BookingRules>();
  const payment = new Map<string, PaymentDetails>();
  return {
    getBranding: async (t) => branding.get(t),
    saveBranding: async (t, b) => {
      branding.set(t, { ...branding.get(t), ...b });
    },
    getActivePlugins: async (t) => plugins.get(t) ?? initial.activePlugins ?? [],
    setActivePlugins: async (t, ids) => {
      plugins.set(t, ids);
    },
    getBookingRules: async (t) => rules.get(t) ?? defaultBookingRules,
    saveBookingRules: async (t, r) => {
      rules.set(t, r);
    },
    getPaymentDetails: async (t) => payment.get(t) ?? noPaymentDetails,
    savePaymentDetails: async (t, d) => {
      payment.set(t, d);
    },
  };
}
