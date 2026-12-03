import assert from 'node:assert/strict';
import test from 'node:test';
import { minute as toMinute } from '../src/core.js';
import { at, connect, crossWindow, finance, nextAt, seed, supplier, tenant,
    type Desk } from './support.js';

const midnight = '00:00';

async function midnightSetup(h: Desk) {
    await seed(h, 2, 800);
    await h.send('/pools/pool/tariffs', supplier, {
        id: 'night-rate', start: at('20:00'), end: nextAt('08:00'),
        unitRate: 2, bookingFee: 10, cancelFee: 3,
    });
    // 第一张券：午夜失效，仅承担 23:00-00:00。
    await h.send('/vouchers', finance, {
        id: 'dusk', tenant: tenant.id, region: 'east',
        startsAt: at('20:00'), expiresAt: nextAt(midnight), amount: 200,
    });
    // 第二张券：其他机构次日起才生效，承担 00:00-01:00。
    await h.send('/vouchers', finance, {
        id: 'dawn', tenant: tenant.id, region: 'east',
        startsAt: nextAt(midnight), expiresAt: nextAt('06:00'), amount: 200,
    });
    const body = {
        id: 'night', poolId: 'pool', units: 1, timeout: 45, maximum: 500,
        ...crossWindow('23:00', '01:00'),
        funding: [
            { voucherId: 'dusk', start: at('23:00'), end: nextAt(midnight) },
            { voucherId: 'dawn', start: nextAt(midnight), end: nextAt('01:00') },
        ],
    };
    return h.send('/quotes', tenant, body);
}

test('跨午夜租用在一个承诺内按时间和地区安排两张券，确认页展示各自承担与账户预留', async t => {
    const h = await connect(t);
    const quote = await midnightSetup(h);
    // 每段 60 分钟 × 1 台 × 费率 2 = 120，办理费 10，上限 250。
    assert.equal(quote.result.price.ceiling, 250);
    assert.deepEqual(quote.result.terms.lines.map((l: { voucherId: string; hold: number }) => [l.voucherId, l.hold]),
        [['dusk', 120], ['dawn', 120]]);
    assert.equal(quote.result.terms.walletHold, 10);
    const live = (await h.get('/quotes/night', tenant)).liveFunding;
    assert.equal(live.affirmable, true);
    assert.equal(live.changed, false);
    const confirmed = await h.send('/quotes/night/confirm', tenant, {});
    assert.equal(confirmed.result.commitment.walletHold, 10);
    assert.equal(confirmed.result.commitment.voucherHold, 240);
    assert.deepEqual(confirmed.result.commitment.lines.map((l: { voucherId: string; hold: number }) => [l.voucherId, l.hold]),
        [['dusk', 120], ['dawn', 120]]);
    const order = await h.get('/orders/night', tenant);
    assert.equal(order.acceptedTerms.version, 1);
    assert.equal(order.quotedTerms.walletHold, 10);
    const account = await h.get('/wallets/studio');
    assert.equal(account.wallet.held, 10);
    const byId = Object.fromEntries(account.vouchers.map((v: { id: string }) => [v.id, v]));
    assert.equal(byId.dusk.reserved, 120);
    assert.equal(byId.dawn.reserved, 120);
    // 次日才生效的券在报价当时可用余额显示为 0，但已预留部分独立保留。
    assert.equal(byId.dawn.available, 0);
    assert.equal(byId.dawn.startsAt, toMinute(new Date(nextAt(midnight))));
});

test('一张券的未花余额不能替另一张券承担超限，超限部分由账户承担', async t => {
    const h = await connect(t);
    await seed(h, 2, 800);
    await h.send('/pools/pool/tariffs', supplier, {
        id: 'night-rate', start: at('20:00'), end: nextAt('08:00'),
        unitRate: 2, bookingFee: 10, cancelFee: 3,
    });
    await h.send('/vouchers', finance, {
        id: 'dusk2', tenant: tenant.id, region: 'east',
        startsAt: at('20:00'), expiresAt: nextAt(midnight), amount: 60,
    });
    await h.send('/vouchers', finance, {
        id: 'dawn', tenant: tenant.id, region: 'east',
        startsAt: nextAt(midnight), expiresAt: nextAt('06:00'), amount: 200,
    });
    await h.send('/quotes', tenant, {
        id: 'night', poolId: 'pool', units: 1, timeout: 45, maximum: 500,
        ...crossWindow('23:00', '01:00'),
        funding: [
            { voucherId: 'dusk2', start: at('23:00'), end: nextAt(midnight) },
            { voucherId: 'dawn', start: nextAt(midnight), end: nextAt('01:00') },
        ],
    });
    const quote = await h.get('/quotes/night', tenant);
    assert.deepEqual(quote.terms.lines.map((l: { voucherId: string; hold: number }) => [l.voucherId, l.hold]),
        [['dusk2', 60], ['dawn', 120]]);
    // 券预留共 180，账户预留 70（办理费 10 + 前一小时券缺口 60）。
    assert.equal(quote.terms.walletHold, 70);
    await h.send('/quotes/night/confirm', tenant, {});
    h.time('23:00');
    await h.send('/orders/night/activate', supplier, {});
    h.time(nextAt('01:00'));
    await h.send('/orders/night/close-service', supplier, {});
    await h.send('/orders/night/readings', supplier, {
        receipt: 'r1', unitMinutes: 60, start: at('23:00'), end: nextAt(midnight),
    });
    await h.send('/orders/night/readings', supplier, {
        receipt: 'r2', unitMinutes: 40, start: nextAt(midnight), end: nextAt('01:00'),
    });
    const billed = await h.send('/orders/night/invoice', finance, { receipt: 'bill-night' });
    const invoice = billed.result.invoice;
    // 前一小时计量费 120：dusk2 券付 60，账户补 60；后一小时 80 全由 dawn 券付；办理费 10 账户付。
    const duskLine = invoice.funding.find((l: { voucherId: string }) => l.voucherId === 'dusk2');
    const dawnLine = invoice.funding.find((l: { voucherId: string }) => l.voucherId === 'dawn');
    assert.equal(duskLine.voucherPaid, 60);
    assert.equal(duskLine.walletPaid, 60);
    assert.equal(duskLine.released, 0);
    assert.equal(dawnLine.voucherPaid, 80);
    assert.equal(dawnLine.walletPaid, 0);
    assert.equal(dawnLine.released, 40);
    assert.equal(invoice.voucher, 140);
    assert.equal(invoice.wallet, 70);
    assert.equal(invoice.total, 210);
    const account = await h.get('/wallets/studio', tenant);
    assert.deepEqual(account.problems, []);
});

test('确认前券被别的订单占满，必须企业重新同意更高账户承担额，不能偷偷换现金', async t => {
    const h = await connect(t);
    await midnightSetup(h);
    // 另一笔订单先占用 dawn 券的全部剩余额度（120 预留占满 200 中的 120，再补一笔到 200）。
    await h.send('/quotes', tenant, {
        id: 'grab1', poolId: 'pool', units: 1, timeout: 45, maximum: 500,
        start: nextAt('00:00'), end: nextAt('00:30'),
        funding: [{ voucherId: 'dawn', start: nextAt('00:00'), end: nextAt('00:30') }],
    });
    await h.send('/quotes/grab1/confirm', tenant, {});
    await h.send('/quotes', tenant, {
        id: 'grab2', poolId: 'pool', units: 1, timeout: 45, maximum: 500,
        start: nextAt('00:30'), end: nextAt('01:00'),
        funding: [{ voucherId: 'dawn', start: nextAt('00:30'), end: nextAt('01:00') }],
    });
    await h.send('/quotes/grab2/confirm', tenant, {});
    await h.fail('/quotes/night/confirm', tenant, {}, 409, 'funding_changed');
    const view = await h.get('/quotes/night', tenant);
    assert.equal(view.liveFunding.changed, true);
    assert.equal(view.phase, 'offered');
    // 企业重新同意：dawn 段全部转由账户预留。
    const amended = await h.send('/quotes/night/funding', tenant, {
        funding: [{ voucherId: 'dusk', start: at('23:00'), end: nextAt(midnight) }],
    });
    assert.equal(amended.result.terms.version, 2);
    assert.equal(amended.result.terms.walletHold, 130);
    await h.send('/quotes/night/confirm', tenant, {});
    const history = await h.get('/quotes/night/history', tenant);
    const amendedEvent = history.find((e: { event: string }) => e.event === 'funding_amended');
    assert.equal(amendedEvent.version, 2);
    const accepted = history.find((e: { event: string }) => e.event === 'accepted');
    assert.equal(accepted.quotedTerms.version, 1);
    assert.equal(accepted.acceptedTerms.version, 2);
});

test('横跨午夜只给总用量的回执被拒收，拆分补送后才结算，重复送达不重复扣券', async t => {
    const h = await connect(t);
    await midnightSetup(h);
    await h.send('/quotes/night/confirm', tenant, {});
    h.time('23:00');
    await h.send('/orders/night/activate', supplier, {});
    h.time(nextAt('01:00'));
    await h.send('/orders/night/close-service', supplier, {});
    const spanning = { receipt: 'spanning', unitMinutes: 30, start: at('23:30'), end: nextAt('00:30') };
    await h.fail('/orders/night/readings', supplier, spanning, 422, 'usage_crosses_funding_boundary');
    await h.fail('/meter-reports', supplier, { entries: [{ orderId: 'night', ...spanning }] },
        422, 'usage_crosses_funding_boundary');
    await h.fail('/orders/night/invoice', finance, { receipt: 'bill' }, 409, 'usage_incomplete');
    // 乱序：先送午夜后，再补午夜前。
    await h.send('/orders/night/readings', supplier, {
        receipt: 'after', unitMinutes: 40, start: nextAt(midnight), end: nextAt('01:00'),
    });
    await h.send('/orders/night/readings', supplier, {
        receipt: 'before', unitMinutes: 50, start: at('23:00'), end: nextAt(midnight),
    });
    const replay = await h.send('/orders/night/readings', supplier, {
        receipt: 'after', unitMinutes: 40, start: nextAt(midnight), end: nextAt('01:00'),
    });
    assert.equal(replay.result.receipt, 'after');
    const billed = await h.send('/orders/night/invoice', finance, { receipt: 'bill-night' });
    const duskPaid = billed.result.invoice.funding.find((l: { voucherId: string }) => l.voucherId === 'dusk').voucherPaid;
    assert.equal(duskPaid, 100);
    // 结算封表后同回执再送被拒绝，券额不会被第二次扣减。
    await h.fail('/orders/night/readings', supplier, {
        receipt: 'before', unitMinutes: 50, start: at('23:00'), end: nextAt(midnight),
    }, 409, 'meter_sealed');
    const account = await h.get('/wallets/studio', tenant);
    const dusk = account.vouchers.find((v: { id: string }) => v.id === 'dusk');
    assert.equal(dusk.redeemed, 100);
    assert.equal(dusk.reserved, 0);
    assert.deepEqual(account.problems, []);
    const bill = await h.get('/invoices/bill-night', finance);
    assert.deepEqual(bill.meterReceipts, ['before', 'after']);
    assert.equal(bill.invoice.funding.length, 2);
});

test('券地区不适用、时段越界或同券重复安排都被拒绝', async t => {
    const h = await connect(t);
    await seed(h, 2, 800);
    await h.send('/pools/pool/tariffs', supplier, {
        id: 'night-rate', start: at('20:00'), end: nextAt('08:00'),
        unitRate: 2, bookingFee: 10, cancelFee: 3,
    });
    await h.send('/vouchers', finance, {
        id: 'west-grant', tenant: tenant.id, region: 'west',
        startsAt: at('20:00'), expiresAt: nextAt('06:00'), amount: 200,
    });
    await h.send('/vouchers', finance, {
        id: 'dusk', tenant: tenant.id, region: 'east',
        startsAt: at('20:00'), expiresAt: nextAt(midnight), amount: 200,
    });
    const base = { id: 'night', poolId: 'pool', units: 1, timeout: 45, maximum: 500,
        ...crossWindow('23:00', '01:00') };
    await h.fail('/quotes', tenant, { ...base, funding: [
        { voucherId: 'west-grant', start: at('23:00'), end: nextAt(midnight) },
    ] }, 409, 'voucher_ineligible');
    await h.fail('/quotes', tenant, { ...base, funding: [
        { voucherId: 'dusk', start: at('23:30'), end: nextAt('00:30') },
    ] }, 409, 'voucher_ineligible');
    await h.fail('/quotes', tenant, { ...base, funding: [
        { voucherId: 'dusk', start: at('23:00'), end: at('23:30') },
        { voucherId: 'dusk', start: at('23:30'), end: nextAt(midnight) },
    ] }, 422, 'funding_duplicate_voucher');
    await h.fail('/quotes', tenant, { ...base, funding: [
        { voucherId: 'dusk', start: at('22:30'), end: at('23:30') },
    ] }, 422, 'funding_window');
});

test('财务从同一回单查清每张券、账户资金与归还余额的来历', async t => {
    const h = await connect(t);
    await midnightSetup(h);
    await h.send('/quotes/night/confirm', tenant, {});
    h.time('23:00');
    await h.send('/orders/night/activate', supplier, {});
    h.time(nextAt('01:00'));
    await h.send('/orders/night/close-service', supplier, {});
    await h.send('/orders/night/readings', supplier, {
        receipt: 'r1', unitMinutes: 60, start: at('23:00'), end: nextAt(midnight),
    });
    await h.send('/orders/night/readings', supplier, {
        receipt: 'r2', unitMinutes: 60, start: nextAt(midnight), end: nextAt('01:00'),
    });
    await h.send('/orders/night/invoice', finance, { receipt: 'bill-night' });
    const bill = await h.get('/invoices/bill-night', finance);
    assert.deepEqual(bill.invoice.funding.map((l: { voucherId: string }) => l.voucherId).sort(), ['dawn', 'dusk']);
    for (const line of bill.invoice.funding) {
        assert.equal(line.hold, line.voucherPaid + line.released);
    }
    assert.equal(bill.commitment.state, 'closed');
    assert.equal(bill.commitment.receipt, 'bill-night');
    // 供应方看不到资金承诺，仍可核对回执。
    const supplierView = await h.get('/invoices/bill-night', supplier);
    assert.equal(supplierView.commitment, undefined);
    assert.deepEqual(supplierView.meterReceipts, ['r1', 'r2']);
    const account = await h.get('/wallets/studio', finance);
    const vouchers = Object.fromEntries(account.vouchers.map((v: { id: string }) => [v.id, v]));
    assert.equal(vouchers.dusk.redeemed, 120);
    assert.equal(vouchers.dawn.redeemed, 120);
    assert.equal(vouchers.dusk.reserved, 0);
    assert.deepEqual(account.problems, []);
});

test('未到场订单只收办理费，券预留全部释放，回单仍保留分段来历', async t => {
    const h = await connect(t);
    await midnightSetup(h);
    await h.send('/quotes/night/confirm', tenant, {});
    h.time(nextAt('01:00'));
    await h.send('/orders/night/close-service', { role: 'dispatcher', id: 'desk' }, {});
    const billed = await h.send('/orders/night/invoice', finance, { receipt: 'no-show' });
    assert.equal(billed.result.outcome, 'no_show');
    assert.equal(billed.result.invoice.total, 10);
    assert.equal(billed.result.invoice.wallet, 10);
    assert.equal(billed.result.invoice.voucher, 0);
    for (const line of billed.result.invoice.funding) {
        assert.equal(line.voucherPaid, 0);
        assert.equal(line.released, line.hold);
        assert.equal(line.unitMinutes, 0);
    }
    const account = await h.get('/wallets/studio', tenant);
    assert.deepEqual(account.problems, []);
});

test('报价后券在确认前被撤销，确认被拒并要求重新同意，改约后可完成', async t => {
    const h = await connect(t);
    await seed(h, 2, 800);
    // 早券覆盖整条 11:00-11:30 出资线；报价做出后、确认前被撤销。
    await h.send('/vouchers', finance, {
        id: 'early', tenant: tenant.id, region: 'east',
        startsAt: at('08:00'), expiresAt: at('11:30'), amount: 200,
    });
    await h.send('/vouchers', finance, {
        id: 'regular', tenant: tenant.id, region: 'east',
        startsAt: at('08:00'), expiresAt: at('18:00'), amount: 200,
    });
    await h.send('/quotes', tenant, {
        id: 'shift', poolId: 'pool', units: 1, timeout: 80, maximum: 500,
        start: at('11:00'), end: at('12:00'),
        funding: [
            { voucherId: 'early', start: at('11:00'), end: at('11:30') },
            { voucherId: 'regular', start: at('11:30'), end: at('12:00') },
        ],
    });
    // 让早券在确认前提前撤销，模拟确认时券已不可用。
    h.time('09:40');
    await h.send('/vouchers/early/revoke', finance, {});
    await h.fail('/quotes/shift/confirm', tenant, {}, 409, 'funding_changed');
    const view = await h.get('/quotes/shift', tenant);
    const early = view.liveFunding.terms.lines.find((l: { voucherId: string }) => l.voucherId === 'early');
    assert.equal(early.hold, 0);
    assert.equal(view.liveFunding.changed, true);
    // 企业改约：放弃 early，只保留 regular，前半小时转账户承担。
    const amended = await h.send('/quotes/shift/funding', tenant, {
        funding: [{ voucherId: 'regular', start: at('11:30'), end: at('12:00') }],
    });
    assert.equal(amended.result.terms.version, 2);
    assert.equal(amended.result.terms.walletHold, 70);
    await h.send('/quotes/shift/confirm', tenant, {});
    const order = await h.get('/orders/shift', tenant);
    assert.equal(order.acceptedTerms.lines.length, 1);
});

test('分段订单进入财务对账汇总，金额与券/账户拆分核对一致', async t => {
    const h = await connect(t);
    await midnightSetup(h);
    await h.send('/quotes/night/confirm', tenant, {});
    h.time('23:00');
    await h.send('/orders/night/activate', supplier, {});
    h.time(nextAt('01:00'));
    await h.send('/orders/night/close-service', supplier, {});
    await h.send('/orders/night/readings', supplier, {
        receipt: 'r1', unitMinutes: 60, start: at('23:00'), end: nextAt(midnight),
    });
    await h.send('/orders/night/readings', supplier, {
        receipt: 'r2', unitMinutes: 60, start: nextAt(midnight), end: nextAt('01:00'),
    });
    await h.send('/orders/night/invoice', finance, { receipt: 'bill-night' });
    const report = await h.get('/operations/reconcile?start=' + at('20:00') + '&end=' + nextAt('08:00'), finance);
    assert.equal(report.total.billed, 250);
    assert.equal(report.total.voucher, 240);
    assert.equal(report.total.wallet, 10);
    assert.deepEqual(report.issues, []);
    assert.equal(report.page[0].reconciled, true);
});
