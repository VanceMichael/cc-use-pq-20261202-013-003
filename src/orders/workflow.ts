import { conflict, lookup, Problem, type Minute } from '../core.js';
import * as inventory from '../inventory/pools.js';
import { activeIncident, type Incident } from '../inventory/incidents.js';
import * as tariffs from '../billing/tariffs.js';
import * as accounts from '../billing/ledger.js';
import * as funding from '../billing/funding.js';
import * as usage from '../metering/usage.js';
import * as deals from './contracts.js';
import type { State } from '../store.js';

function quoteContext(offer: deals.Offer) {
    return {
        start: offer.start,
        end: offer.end,
        tenant: offer.tenant,
        region: offer.region,
        units: offer.units,
    };
}

export function quote(state: State, input: deals.Request, now: Minute) {
    const pool = inventory.getPool(state.inventory, input.poolId);
    if (activeIncident(state, pool.id)) {
        conflict('pool_fault', '资源池因故障暂不接单');
    }
    const price = tariffs.priceFor(state.tariffs, pool.id, input, input.units);
    let terms: funding.PaymentTerms | undefined;
    if (input.funding) {
        if (input.voucherId) {
            conflict('funding_shape', '分段出资与单一算力券只能选择一种办理方式');
        }
        terms = funding.planTerms(state.ledger, { ...input, region: pool.region }, price, input.funding, now);
        funding.assertAffirmable(state.ledger, { ...input, region: pool.region }, terms, now);
    } else {
        accounts.affordability(state.ledger, input.tenant, pool.region, input.end, price.ceiling, now, input.voucherId);
    }
    const offer = deals.recordQuote(state.quotes, input, price, {
        supplier: pool.supplier, region: pool.region, profile: pool.profile,
    }, now, terms);
    inventory.offer(state.inventory, {
        id: offer.id, poolId: offer.poolId, start: offer.start, end: offer.end,
        units: offer.units, expiresAt: offer.expiresAt,
    }, now);
    return offer;
}

export function amendFunding(state: State, offer: deals.Offer, plan: funding.FundingRequestLine[], now: Minute) {
    if (!offer.terms) {
        conflict('funding_unsupported', '旧报价只登记了单一算力券，不能改约为分段出资');
    }
    const terms = funding.planTerms(state.ledger, quoteContext(offer), offer.price, plan, now);
    if (samePlan(offer.terms, terms)) {
        conflict('funding_unchanged', '新的出资安排与当前条款一致，无需重新同意');
    }
    funding.assertAffirmable(state.ledger, quoteContext(offer), terms, now);
    return deals.amendTerms(offer, { ...terms, version: offer.terms.version + 1 }, now);
}

function samePlan(current: funding.PaymentTerms, next: funding.PaymentTerms): boolean {
    return current.walletHold === next.walletHold && current.lines.length === next.lines.length
        && current.lines.every((line, index) => line.voucherId === next.lines[index].voucherId
            && line.start === next.lines[index].start && line.end === next.lines[index].end
            && line.hold === next.lines[index].hold);
}

export function confirm(state: State, offer: deals.Offer, now: Minute) {
    deals.requireLive(offer, now);
    let commitment: accounts.Commitment;
    if (offer.terms) {
        const { terms, changed } = funding.reevaluate(state.ledger, quoteContext(offer), offer.price, offer.terms, now);
        if (changed) {
            conflict('funding_changed', '算力券已失效、撤销或被其他订单占用，账户承担额上升，须企业重新同意出资安排');
        }
        try {
            funding.assertAffirmable(state.ledger, quoteContext(offer), terms, now);
        } catch (error) {
            if (error instanceof Problem && (error.code === 'voucher_ineligible' || error.code === 'voucher_empty')) {
                conflict('funding_changed', '算力券已失效、撤销或被其他订单占用，账户承担额上升，须企业重新同意出资安排');
            }
            throw error;
        }
        inventory.book(state.inventory, offer.id, now);
        commitment = accounts.reservePlan(state.ledger, offer.id, offer.tenant,
            terms.lines.map(line => ({ voucherId: line.voucherId, start: line.start, end: line.end, hold: line.hold })),
            offer.price.ceiling, now);
    } else {
        inventory.book(state.inventory, offer.id, now);
        commitment = accounts.reserve(state.ledger, offer.id, offer.tenant, offer.region,
            offer.end, offer.price.ceiling, now, offer.voucherId);
    }
    const order = deals.sign(state.orders, offer, now);
    return { order, commitment };
}

export function discardQuote(state: State, offer: deals.Offer, cause: string, now: Minute) {
    deals.voidOffer(offer, now, cause);
    inventory.release(state.inventory, offer.id, now, offer.reason ?? cause);
    return offer;
}

export function retireOffers(state: State, ids: string[], cause: string, now: Minute): string[] {
    return ids.map(id => discardQuote(state, deals.quoteById(state.quotes, id), cause, now).id);
}

export function expirySweep(state: State, now: Minute) {
    const expired = Object.values(state.quotes)
        .filter(offer => offer.phase === 'offered' && offer.expiresAt <= now);
    return expired.map(offer => discardQuote(state, offer, '报价届期', now).id).sort();
}

export function activate(state: State, order: deals.Order, now: Minute) {
    if (activeIncident(state, order.poolId)) {
        conflict('pool_fault', '资源池故障尚未恢复，暂不能开始租用');
    }
    deals.enter(order, now);
    const edges = funding.boundaries(order.acceptedTerms, order);
    state.meters[order.id] = usage.start(order.id, order.supplier, order.units, now, edges);
    return order;
}

export function terminate(state: State, order: deals.Order, now: Minute) {
    if (order.status === 'running') {
        deals.finish(order, now);
        usage.stop(lookup(state.meters, order.id, '计量记录'), order.effectiveEnd!);
    } else {
        deals.cancel(order, now);
    }
    inventory.release(state.inventory, order.id, now, order.outcome!);
    return order;
}

export function terminateForFault(state: State, order: deals.Order, incident: Incident, now: Minute) {
    const meter = state.meters[order.id];
    if (meter) {
        const cutoff = Math.max(meter.startedAt, Math.min(order.end, incident.observed));
        usage.stop(meter, cutoff);
        order.effectiveEnd = cutoff;
    } else {
        order.effectiveEnd = Math.min(now, order.end);
    }
    order.incidentId = incident.id;
    order.status = 'awaiting_usage';
    order.outcome = 'fault';
    inventory.release(state.inventory, order.id, now, '资源池故障');
    return order;
}

export function invoice(state: State, order: deals.Order, receipt: string, now: Minute) {
    const outcome = order.outcome;
    if (order.status !== 'awaiting_usage' || !outcome) {
        conflict('order_not_invoiceable', '订单尚未达到可结算状态');
    }
    const meter = state.meters[order.id];
    const totalUsage = meter ? usage.seal(meter, now) : 0;
    const { fee, metered, total } = tariffs.charge(order.price, totalUsage, outcome);
    if (order.acceptedTerms) {
        const readings = meter?.readings ?? [];
        const allocation = funding.allocateUsage(order.acceptedTerms, readings, order.price.unitRate);
        const walletOnly = fee + allocation.walletMetered;
        const charge = accounts.reconcilePlan(state.ledger, order.id, receipt, total,
            funding.planChargeLines(allocation.lines), walletOnly, now);
        const commitment = lookup(state.ledger.commitments, order.id, '费用承诺');
        const invoiceLines = allocation.lines.map((line, index) => {
            const stored = commitment.lines![index];
            return {
                voucherId: line.voucherId,
                region: line.region,
                start: line.start,
                end: line.end,
                unitMinutes: line.unitMinutes,
                hold: stored.hold,
                voucherPaid: stored.paid!,
                walletPaid: stored.walletPaid!,
                released: stored.released!,
            };
        });
        return deals.close(order, {
            receipt, at: now, usage: totalUsage, rate: order.price.unitRate,
            fee, metered, total, voucher: charge.voucherPaid!, wallet: charge.walletPaid!,
            funding: invoiceLines, walletMetered: allocation.walletMetered,
        });
    }
    const charge = accounts.reconcile(state.ledger, order.id, receipt, total, now);
    return deals.close(order, {
        receipt, at: now, usage: totalUsage, rate: order.price.unitRate,
        fee, metered, total, voucher: charge.voucherPaid!, wallet: charge.walletPaid!,
    });
}
