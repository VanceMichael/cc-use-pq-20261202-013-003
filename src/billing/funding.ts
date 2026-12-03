import { conflict, duration, invalid, within, type Minute, type Window } from '../core.js';
import type { Price } from './tariffs.js';
import { eligibleVoucher, type Ledger, type PlanChargeLine } from './ledger.js';

export interface FundingRequestLine extends Window {
    voucherId: string;
}

export interface TermsLine extends Window {
    voucherId: string;
    region: string;
    hold: number;
}

export interface PaymentTerms {
    version: number;
    walletHold: number;
    lines: TermsLine[];
}

interface QuoteContext extends Window {
    tenant: string;
    region: string;
    units: number;
}

export function lineCap(price: Price, line: Window, units: number): number {
    return price.unitRate * units * duration(line);
}

function normalizeRequests(input: FundingRequestLine[], order: Window): FundingRequestLine[] {
    const lines = input.map(line => ({ ...line }));
    for (const line of lines) {
        if (!within(line, order)) {
            invalid('funding_window', '每段出资都必须落在完整租用窗口内');
        }
        if (duration(line) < 1) {
            invalid('funding_window', '出资时段截止须晚于开始');
        }
    }
    lines.sort((a, b) => a.start - b.start || a.voucherId.localeCompare(b.voucherId));
    for (let index = 1; index < lines.length; index += 1) {
        if (lines[index].start < lines[index - 1].end) {
            invalid('funding_overlap', '同一租用承诺内的出资时段不得重叠');
        }
    }
    const used = new Set<string>();
    for (const line of lines) {
        if (used.has(line.voucherId)) {
            invalid('funding_duplicate_voucher', '同一算力券在一个租用承诺内只能安排一段出资');
        }
        used.add(line.voucherId);
    }
    return lines;
}

export function planTerms(
    ledger: Ledger,
    context: QuoteContext,
    price: Price,
    funding: FundingRequestLine[],
    now: Minute,
): PaymentTerms {
    const lines = normalizeRequests(funding, context);
    const stored: TermsLine[] = [];
    let voucherHoldTotal = 0;
    for (const line of lines) {
        const voucher = eligibleVoucher(ledger, line.voucherId, context.tenant, context.region, line, now);
        const hold = Math.min(lineCap(price, line, context.units),
            voucher.amount - voucher.reserved - voucher.redeemed);
        stored.push({ voucherId: line.voucherId, start: line.start, end: line.end, region: context.region, hold });
        voucherHoldTotal += hold;
    }
    if (voucherHoldTotal > price.ceiling) {
        invalid('funding_ceiling', '券预留总额不得超过报价上限');
    }
    return { version: 1, walletHold: price.ceiling - voucherHoldTotal, lines: stored };
}

export interface Reevaluation {
    terms: PaymentTerms;
    changed: boolean;
}

export function reevaluate(
    ledger: Ledger,
    context: QuoteContext,
    price: Price,
    accepted: PaymentTerms,
    _now: Minute,
): Reevaluation {
    const wallet = ledger.wallets[context.tenant];
    if (!wallet.enabled) {
        conflict('wallet_frozen', '账户已暂停新增资金承诺');
    }
    const fresh: TermsLine[] = [];
    let voucherHoldTotal = 0;
    for (const line of accepted.lines) {
        const voucher = ledger.vouchers[line.voucherId];
        const stillEligible = voucher && voucher.tenant === context.tenant && voucher.region === context.region
            && line.start >= voucher.startsAt && line.end <= voucher.expiresAt
            && _now < voucher.expiresAt && voucher.revokedAt === undefined;
        const available = stillEligible
            ? voucher.amount - voucher.reserved - voucher.redeemed : 0;
        const hold = Math.min(lineCap(price, line, context.units), available);
        fresh.push({ ...line, hold });
        voucherHoldTotal += hold;
    }
    const next: PaymentTerms = {
        version: accepted.version,
        walletHold: price.ceiling - voucherHoldTotal,
        lines: fresh,
    };
    const changed = next.walletHold !== accepted.walletHold
        || next.lines.some((line, index) => line.hold !== accepted.lines[index].hold);
    return { terms: next, changed };
}

export function assertAffirmable(
    ledger: Ledger,
    context: QuoteContext,
    terms: PaymentTerms,
    now: Minute,
): void {
    const wallet = ledger.wallets[context.tenant];
    if (!wallet.enabled) {
        conflict('wallet_frozen', '账户已暂停新增资金承诺');
    }
    const available = wallet.credited - wallet.held - wallet.spent;
    if (available < terms.walletHold) {
        conflict('insufficient_credit', '支付账户的可用余额不足以预留报价上限');
    }
    for (const line of terms.lines) {
        eligibleVoucher(ledger, line.voucherId, context.tenant, context.region, line, now);
        const voucher = ledger.vouchers[line.voucherId];
        if (voucher.amount - voucher.reserved - voucher.redeemed < line.hold) {
            conflict('voucher_empty', '算力券 ' + line.voucherId + ' 已被其他订单占用，须重新同意出资安排');
        }
    }
}

export function boundaries(terms: PaymentTerms | undefined, order: Window): Minute[] {
    if (!terms) {
        return [];
    }
    const points = new Set<Minute>();
    for (const line of terms.lines) {
        if (line.start > order.start && line.start < order.end) {
            points.add(line.start);
        }
        if (line.end > order.start && line.end < order.end) {
            points.add(line.end);
        }
    }
    return [...points].sort((a, b) => a - b);
}

export interface AllocatedLine {
    voucherId: string;
    region: string;
    start: Minute;
    end: Minute;
    unitMinutes: number;
    amount: number;
}

export interface UsageAllocation {
    lines: AllocatedLine[];
    walletUnitMinutes: number;
    walletMetered: number;
}

export function allocateUsage(
    terms: PaymentTerms,
    readings: { start: Minute; end: Minute; unitMinutes: number }[],
    rate: number,
): UsageAllocation {
    const spans = terms.lines.map(line => ({ ...line, unitMinutes: 0 }));
    let walletUnitMinutes = 0;
    for (const reading of readings) {
        const span = spans.find(item => reading.start >= item.start && reading.end <= item.end);
        if (span) {
            span.unitMinutes += reading.unitMinutes;
        } else {
            walletUnitMinutes += reading.unitMinutes;
        }
    }
    const lines = spans.map(span => ({
        voucherId: span.voucherId,
        region: span.region,
        start: span.start,
        end: span.end,
        unitMinutes: span.unitMinutes,
        amount: span.unitMinutes * rate,
    }));
    return { lines, walletUnitMinutes, walletMetered: walletUnitMinutes * rate };
}

export function planChargeLines(lines: AllocatedLine[]): PlanChargeLine[] {
    return lines.map(line => ({
        voucherId: line.voucherId,
        start: line.start,
        end: line.end,
        amount: line.amount,
    }));
}
