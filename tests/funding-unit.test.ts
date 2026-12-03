import assert from 'node:assert/strict';
import test from 'node:test';
import { reevaluate, type PaymentTerms } from '../src/billing/funding.js';
import type { Ledger } from '../src/billing/ledger.js';
import type { Price } from '../src/billing/tariffs.js';

const price: Price = { tariffId: 't', unitRate: 2, bookingFee: 10, cancelFee: 3, ceiling: 130 };
const base = { start: 1000, end: 1120, tenant: 'studio', region: 'east', units: 1 };

function ledger(): Ledger {
    return {
        wallets: { studio: { tenant: 'studio', credited: 1000, held: 0, spent: 0, enabled: true } },
        vouchers: {
            grant: {
                id: 'grant', tenant: 'studio', region: 'east',
                startsAt: 900, expiresAt: 1060, amount: 200, reserved: 0, redeemed: 0,
            },
        },
        commitments: {}, entries: [], receipts: {},
    };
}

const terms: PaymentTerms = {
    version: 1, walletHold: 10,
    lines: [{ voucherId: 'grant', region: 'east', start: 1000, end: 1060, hold: 120 }],
};

test('券在确认时刻自然到期后，重评把券预留清零并标记条款变化', () => {
    const active = reevaluate(ledger(), base, price, terms, 1000);
    assert.equal(active.changed, false);
    assert.equal(active.terms.lines[0].hold, 120);
    const expired = reevaluate(ledger(), base, price, terms, 1060);
    assert.equal(expired.changed, true);
    assert.equal(expired.terms.lines[0].hold, 0);
    assert.equal(expired.terms.walletHold, 130);
});

test('券被别的订单占用部分额度时，重评按剩余额度下调券预留', () => {
    const state = ledger();
    state.vouchers.grant.reserved = 160;
    const result = reevaluate(state, base, price, terms, 1000);
    assert.equal(result.changed, true);
    assert.equal(result.terms.lines[0].hold, 40);
    assert.equal(result.terms.walletHold, 90);
});
