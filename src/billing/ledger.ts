import { conflict, invalid, lookup, unique, type Minute, type Window } from '../core.js';

export interface Wallet {
    tenant: string;
    credited: number;
    held: number;
    spent: number;
    enabled: boolean;
}

export interface Voucher {
    id: string;
    tenant: string;
    region: string;
    startsAt: Minute;
    expiresAt: Minute;
    amount: number;
    reserved: number;
    redeemed: number;
    revokedAt?: Minute;
}

export interface LedgerFundingLine {
    voucherId: string;
    start: Minute;
    end: Minute;
    hold: number;
    paid?: number;
    walletPaid?: number;
    released?: number;
}

export interface Commitment {
    id: string;
    tenant: string;
    walletHold: number;
    voucherId?: string;
    voucherHold: number;
    ceiling: number;
    state: 'held' | 'closed';
    receipt?: string;
    walletPaid?: number;
    voucherPaid?: number;
    closedAt?: Minute;
    lines?: LedgerFundingLine[];
}

interface LedgerEntry {
    key: string;
    tenant: string;
    voucher?: string;
    kind: 'credit' | 'withdraw' | 'hold' | 'charge' | 'release';
    amount: number;
    timestamp: Minute;
}

export interface Ledger {
    wallets: Record<string, Wallet>;
    vouchers: Record<string, Voucher>;
    commitments: Record<string, Commitment>;
    entries: LedgerEntry[];
    receipts: Record<string, string>;
}

export function openWallet(ledger: Ledger, tenant: string): Wallet {
    unique(ledger.wallets, tenant, '账户');
    const wallet = { tenant, credited: 0, held: 0, spent: 0, enabled: true };
    ledger.wallets[tenant] = wallet;
    return wallet;
}

function movement(ledger: Ledger, entry: LedgerEntry): void {
    if (entry.amount > 0) {
        ledger.entries.push(entry);
    }
}

function remaining(wallet: Wallet): number {
    return wallet.credited - wallet.held - wallet.spent;
}

export function credit(ledger: Ledger, tenant: string, key: string, amount: number, now: Minute) {
    const wallet = lookup(ledger.wallets, tenant, '账户');
    if (ledger.entries.some(entry => entry.key === key && entry.kind === 'credit')) {
        conflict('credit_exists', '充值凭据已登记');
    }
    if (wallet.credited + amount > 1_000_000_000_000) {
        invalid('wallet_limit', '累计账户充值超过规模上限');
    }
    wallet.credited += amount;
    movement(ledger, { key, tenant, kind: 'credit', amount, timestamp: now });
    return wallet;
}

export function withdraw(ledger: Ledger, tenant: string, key: string, amount: number, now: Minute) {
    const wallet = lookup(ledger.wallets, tenant, '账户');
    if (ledger.entries.some(entry => entry.key === key && entry.kind === 'withdraw')) {
        conflict('withdraw_exists', '退款凭据已登记');
    }
    if (amount > remaining(wallet)) {
        conflict('balance_promised', '只能退回仍可用的充值余额');
    }
    wallet.credited -= amount;
    movement(ledger, { key, tenant, kind: 'withdraw', amount, timestamp: now });
    return wallet;
}

export function setEnabled(ledger: Ledger, tenant: string, enabled: boolean): Wallet {
    const wallet = lookup(ledger.wallets, tenant, '账户');
    wallet.enabled = enabled;
    return wallet;
}

export function issueVoucher(ledger: Ledger, input: Omit<Voucher, 'reserved' | 'redeemed' | 'revokedAt'>, now: Minute): Voucher {
    lookup(ledger.wallets, input.tenant, '账户');
    unique(ledger.vouchers, input.id, '算力券');
    if (input.startsAt >= input.expiresAt) {
        invalid('voucher_window', '算力券生效时刻须早于失效时刻');
    }
    if (input.startsAt <= now && input.expiresAt <= now) {
        invalid('voucher_deadline', '算力券不得从失效日期开始');
    }
    const voucher = { ...input, reserved: 0, redeemed: 0 };
    ledger.vouchers[voucher.id] = voucher;
    return voucher;
}

export function revokeVoucher(ledger: Ledger, id: string, now: Minute): Voucher {
    const voucher = lookup(ledger.vouchers, id, '算力券');
    if (voucher.revokedAt !== undefined) {
        conflict('voucher_revoked', '算力券已经撤销');
    }
    voucher.revokedAt = now;
    return voucher;
}

export function voucherAvailable(voucher: Voucher, now: Minute): number {
    return voucher.revokedAt !== undefined || now < voucher.startsAt || now >= voucher.expiresAt
        ? 0
        : voucher.amount - voucher.reserved - voucher.redeemed;
}

export function eligibleVoucher(
    ledger: Ledger,
    id: string,
    tenant: string,
    region: string,
    window: Window,
    now: Minute,
): Voucher {
    const voucher = lookup(ledger.vouchers, id, '算力券');
    if (voucher.tenant !== tenant || voucher.region !== region
        || window.start < voucher.startsAt || window.end > voucher.expiresAt
        || now >= voucher.expiresAt || voucher.revokedAt !== undefined) {
        conflict('voucher_ineligible', '该算力券无法承担所选地区及时段的费用');
    }
    return voucher;
}

export function affordability(
    ledger: Ledger,
    tenant: string,
    region: string,
    endsAt: Minute,
    ceiling: number,
    now: Minute,
    voucherId?: string,
) {
    const wallet = lookup(ledger.wallets, tenant, '账户');
    if (!wallet.enabled) {
        conflict('wallet_frozen', '账户已暂停新增资金承诺');
    }
    let voucherHold = 0;
    if (voucherId) {
        const voucher = eligibleVoucher(ledger, voucherId, tenant, region, { start: now, end: endsAt }, now);
        voucherHold = Math.min(ceiling, voucher.amount - voucher.reserved - voucher.redeemed);
        if (!voucherHold) {
            conflict('voucher_empty', '所选算力券暂无可用余额');
        }
    }
    const walletHold = ceiling - voucherHold;
    if (remaining(wallet) < walletHold) {
        conflict('insufficient_credit', '支付账户的可用余额不足以预留报价上限');
    }
    return { walletHold, voucherHold };
}

export function reserve(
    ledger: Ledger, id: string, tenant: string, region: string, endsAt: Minute,
    ceiling: number, now: Minute, voucherId?: string,
): Commitment {
    unique(ledger.commitments, id, '费用承诺');
    const { walletHold, voucherHold } = affordability(ledger, tenant, region, endsAt, ceiling, now, voucherId);
    const item: Commitment = { id, tenant, walletHold, voucherHold, voucherId, ceiling, state: 'held' };
    ledger.wallets[tenant].held += walletHold;
    if (voucherId) {
        ledger.vouchers[voucherId].reserved += voucherHold;
    }
    ledger.commitments[id] = item;
    movement(ledger, { key: id, tenant, kind: 'hold', amount: walletHold, timestamp: now });
    movement(ledger, { key: id, tenant, kind: 'hold', amount: voucherHold, voucher: voucherId, timestamp: now });
    return item;
}

export function reservePlan(
    ledger: Ledger, id: string, tenant: string,
    lines: { voucherId: string; start: Minute; end: Minute; hold: number }[],
    ceiling: number, now: Minute,
): Commitment {
    unique(ledger.commitments, id, '费用承诺');
    const wallet = lookup(ledger.wallets, tenant, '账户');
    if (!wallet.enabled) {
        conflict('wallet_frozen', '账户已暂停新增资金承诺');
    }
    const voucherHoldTotal = lines.reduce((sum, line) => sum + line.hold, 0);
    const walletHold = ceiling - voucherHoldTotal;
    if (remaining(wallet) < walletHold) {
        conflict('insufficient_credit', '支付账户的可用余额不足以预留报价上限');
    }
    const stored: LedgerFundingLine[] = lines.map(line => {
        const voucher = ledger.vouchers[line.voucherId];
        if (voucher.amount - voucher.reserved - voucher.redeemed < line.hold) {
            conflict('voucher_empty', '算力券 ' + line.voucherId + ' 的可用余额不足以承担该时段');
        }
        voucher.reserved += line.hold;
        movement(ledger, { key: id, tenant, kind: 'hold', amount: line.hold, voucher: line.voucherId, timestamp: now });
        return { ...line };
    });
    wallet.held += walletHold;
    movement(ledger, { key: id, tenant, kind: 'hold', amount: walletHold, timestamp: now });
    const item: Commitment = { id, tenant, walletHold, voucherHold: voucherHoldTotal, ceiling, state: 'held', lines: stored };
    ledger.commitments[id] = item;
    return item;
}

export function reconcile(ledger: Ledger, id: string, receipt: string, total: number, now: Minute): Commitment {
    const item = lookup(ledger.commitments, id, '费用承诺');
    if (item.state !== 'held' || total < 0 || total > item.ceiling) {
        conflict('invalid_charge', '该费用已结清，或本次金额超出所承诺的范围');
    }
    unique(ledger.receipts, receipt, '结算回执');
    const wallet = ledger.wallets[item.tenant];
    const voucherPaid = Math.min(item.voucherHold, total);
    const walletPaid = total - voucherPaid;
    wallet.held -= item.walletHold;
    wallet.spent += walletPaid;
    if (item.voucherId) {
        const voucher = ledger.vouchers[item.voucherId];
        voucher.reserved -= item.voucherHold;
        voucher.redeemed += voucherPaid;
    }
    item.state = 'closed';
    item.receipt = receipt;
    item.closedAt = now;
    item.voucherPaid = voucherPaid;
    item.walletPaid = walletPaid;
    ledger.receipts[receipt] = id;
    const { tenant, voucherId } = item;
    movement(ledger, { key: id, tenant, kind: 'charge', amount: walletPaid, timestamp: now });
    movement(ledger, { key: id, tenant, kind: 'release', amount: item.walletHold - walletPaid, timestamp: now });
    movement(ledger, { key: id, tenant, kind: 'charge', amount: voucherPaid, voucher: voucherId, timestamp: now });
    movement(ledger, { key: id, tenant, kind: 'release', amount: item.voucherHold - voucherPaid, voucher: voucherId, timestamp: now });
    return item;
}

export interface PlanChargeLine {
    voucherId: string;
    start: Minute;
    end: Minute;
    amount: number;
}

export function reconcilePlan(
    ledger: Ledger,
    id: string,
    receipt: string,
    total: number,
    lineCharges: PlanChargeLine[],
    walletOnly: number,
    now: Minute,
): Commitment {
    const item = lookup(ledger.commitments, id, '费用承诺');
    if (!item.lines) {
        conflict('invalid_charge', '该费用承诺按单一算力券合同办理，不能使用分段结算');
    }
    if (item.state !== 'held' || total < 0 || total > item.ceiling) {
        conflict('invalid_charge', '该费用已结清，或本次金额超出所承诺的范围');
    }
    unique(ledger.receipts, receipt, '结算回执');
    const wallet = ledger.wallets[item.tenant];
    const chargeByVoucher = new Map<string, number>();
    for (const charge of lineCharges) {
        chargeByVoucher.set(charge.voucherId, (chargeByVoucher.get(charge.voucherId) ?? 0) + charge.amount);
    }
    let voucherPaidTotal = 0;
    let walletPaidTotal = walletOnly;
    for (const line of item.lines) {
        const asked = chargeByVoucher.get(line.voucherId) ?? 0;
        const paid = Math.min(line.hold, asked);
        const walletPaid = asked - paid;
        const released = line.hold - paid;
        const voucher = ledger.vouchers[line.voucherId];
        voucher.reserved -= line.hold;
        voucher.redeemed += paid;
        line.paid = paid;
        line.walletPaid = walletPaid;
        line.released = released;
        voucherPaidTotal += paid;
        walletPaidTotal += walletPaid;
        // 券流水只登记券本身的扣款与释放；账户补差不挂券，统一进入账户流水。
        movement(ledger, { key: id, tenant: item.tenant, kind: 'charge', amount: paid, voucher: line.voucherId, timestamp: now });
        movement(ledger, { key: id, tenant: item.tenant, kind: 'release', amount: released, voucher: line.voucherId, timestamp: now });
    }
    if (voucherPaidTotal + walletPaidTotal !== total) {
        conflict('invalid_charge', '分段结算金额与回单总额不一致');
    }
    const walletHold = item.walletHold;
    wallet.held -= walletHold;
    wallet.spent += walletPaidTotal;
    movement(ledger, { key: id, tenant: item.tenant, kind: 'charge', amount: walletPaidTotal, timestamp: now });
    movement(ledger, { key: id, tenant: item.tenant, kind: 'release', amount: Math.max(0, walletHold - walletPaidTotal), timestamp: now });
    item.state = 'closed';
    item.receipt = receipt;
    item.closedAt = now;
    item.voucherPaid = voucherPaidTotal;
    item.walletPaid = walletPaidTotal;
    ledger.receipts[receipt] = id;
    return item;
}

interface MoneyMovement {
    credit: number;
    withdraw: number;
    hold: number;
    charge: number;
    release: number;
}

function rolls(entries: LedgerEntry[]): MoneyMovement {
    const totals: MoneyMovement = { credit: 0, withdraw: 0, hold: 0, charge: 0, release: 0 };
    for (const entry of entries) {
        totals[entry.kind] += entry.amount;
    }
    return totals;
}

export function statement(ledger: Ledger, tenant: string, now: Minute, after: number, limit: number) {
    const wallet = lookup(ledger.wallets, tenant, '账户');
    const entries = ledger.entries.filter(entry => entry.tenant === tenant);
    const walletEntry = rolls(entries.filter(entry => !entry.voucher));
    const problems: string[] = [];
    if (walletEntry.credit - walletEntry.withdraw !== wallet.credited
        || walletEntry.charge !== wallet.spent
        || walletEntry.hold - walletEntry.charge - walletEntry.release !== wallet.held) {
        problems.push('wallet_mismatch');
    }
    const vouchers = Object.values(ledger.vouchers).filter(item => item.tenant === tenant).map(item => {
        const summary = rolls(entries.filter(entry => entry.voucher === item.id));
        if (summary.charge !== item.redeemed || summary.hold - summary.charge - summary.release !== item.reserved) {
            problems.push(item.id + ':voucher_mismatch');
        }
        return {
            ...item,
            available: voucherAvailable(item, now),
        };
    });
    const page = entries.slice(after, after + limit);
    return {
        wallet: { ...wallet, available: remaining(wallet) },
        vouchers,
        problems,
        entries: page,
        next: after + limit < entries.length ? after + limit : null,
    };
}
