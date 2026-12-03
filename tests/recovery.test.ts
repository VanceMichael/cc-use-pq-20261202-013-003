import assert from 'node:assert/strict';
import test from 'node:test';
import { appendFileSync, writeFileSync, readFileSync } from 'node:fs';
import { Store, digest } from '../src/store.js';
import { book, connect, dispatcher, finance, request, seed, supplier, tenant } from './support.js';

test('重启能重放原结果和读取预约，忽略未提交临时文件', async t => {
    const h = await connect(t);
    await seed(h);
    const submitted = await h.send('/quotes', tenant, request(), 'stable');
    await h.close();
    writeFileSync(h.file + '.crash.pending', 'incomplete');
    const restored = await connect(t,h.file,'09:02');
    const result = await restored.send('/quotes', tenant, { ...request(), units: 1 }, 'stable');
    assert.equal(result.replayed,true);
    assert.deepEqual(result.result, submitted.result);
    assert.equal(result.revision, submitted.revision);
    const conflict = await restored.post('/quotes', tenant, { ...request(), units: 2 }, 'stable');
    assert.equal(conflict.status,409);
    assert.equal(conflict.json.code,'replay_mismatch');
    await restored.send('/quotes/order/confirm', tenant, {});
    const metrics = await restored.get('/wallets/studio', tenant);
    assert.equal(metrics.wallet.held,130);
    const audit = await restored.get('/operations/audit?subject=order');
    assert.deepEqual(audit.entries.map((a: {action:string}) => a.action), ['issue_quote','confirm_quote']);
    assert.equal(audit.head,6);
    assert.deepEqual(restored.errors, []);
});

test('时钟回拨只阻止新的承诺，损坏快照仍应报错', async t => {
    const h = await connect(t);
    await seed(h);
    h.time('09:15');
    const records = await book(h);
    const earlier = readFileSync(h.file,'utf8');
    h.time('09:14');
    await h.fail('/pools/pool/capacity', supplier, { capacity: 2 }, 409, 'clock_changed');
    assert.equal(readFileSync(h.file,'utf8'),earlier);
    assert.equal((await h.get('/orders/order')).confirmedAt,records.result.order.confirmedAt);
    await h.close();
    appendFileSync(h.file,'spurious bytes');
    assert.throws(() => new Store(h.file), /办理快照不完整/);
});

test('余额退款不能侵占原承诺，冻结钱包只影响新报价和待确认报价', async t => {
    const h = await connect(t);
    await seed(h,2,200);
    await book(h,request('original'));
    await h.send('/quotes', tenant, request('small','pool','13:00','13:10'));
    await h.fail('/wallets/studio/withdraw', finance, { payment: 'withdraw-1', amount: 71 }, 409, 'balance_promised');
    const payout = await h.send('/wallets/studio/withdraw', finance, { payment: 'withdraw-1', amount: 70 });
    assert.equal(payout.result.credited,130);
    await h.send('/wallets/studio/enabled', finance, { enabled: false });
    await h.fail('/quotes/small/confirm', tenant, {}, 409, 'wallet_frozen');
    assert.equal((await h.get('/quotes/small')).phase,'offered');
    await h.send('/orders/original/close-service', tenant, {});
    await h.send('/orders/original/invoice', finance, { receipt: 'release' });
    const result = await h.get('/wallets/studio?limit=2', tenant);
    assert.equal(result.wallet.available,127);
    assert.equal(result.wallet.enabled,false);
    assert.deepEqual(result.problems,[]);
    assert.deepEqual(result.entries.map((e: {kind:string}) => e.kind), ['credit','hold']);
    assert.equal(result.next,2);
    const more = await h.get('/wallets/studio?after=2',tenant);
    assert.deepEqual(more.entries.map((e: {kind:string}) => e.kind), ['withdraw','charge','release']);
    assert.equal(more.next,null);
});

test('旧版快照里的单一算力券迁移后仍按原合同办理', async t => {
    const h = await connect(t);
    await seed(h);
    await h.send('/vouchers', finance, { id: 'grant', tenant: tenant.id, region: 'east',
        expiresAt: '2026-12-10T15:00:00Z', amount: 30 });
    await h.close();
    // 改写回 schema 1 并去掉新字段，模拟旧版本写出的快照。
    const raw = JSON.parse(readFileSync(h.file, 'utf8').split('\n').slice(1).join('\n'));
    raw.schema = 1;
    delete raw.state.ledger.vouchers.grant.startsAt;
    const body = JSON.stringify(raw);
    writeFileSync(h.file, digest(body) + '\n' + body);
    const restored = await connect(t, h.file, '09:05');
    const account = await restored.get('/wallets/studio', tenant);
    assert.equal(account.vouchers[0].startsAt, 0);
    await restored.send('/quotes', tenant, { ...request(), voucherId: 'grant' });
    const accepted = await restored.send('/quotes/order/confirm', tenant, {});
    assert.equal(accepted.result.commitment.lines, undefined);
    assert.equal(accepted.result.commitment.voucherHold, 30);
    assert.deepEqual(restored.errors, []);
});

test('输入与角色失败不提交事务或破坏快照', async t => {
    const h = await connect(t);
    assert.equal((await fetch(h.origin + '/orders')).status,401);
    const badMethod = await fetch(h.origin + '/orders',{method:'PATCH'});
    assert.equal(badMethod.status,405);
    const headers = { 'x-desk-role': dispatcher.role, 'x-desk-user': dispatcher.id,
        'idempotency-key': 'malformed', 'content-type': 'application/json' };
    const malformed = await fetch(h.origin + '/pools',{method:'POST',headers,body:'{'});
    assert.equal(malformed.status,400);
    const tooLarge = await fetch(h.origin + '/pools',{method:'POST',headers,body:JSON.stringify({padding:'x'.repeat(45 * 1024)})});
    assert.equal(tooLarge.status,413);
    await h.fail('/pools', dispatcher, { id: 'constructor', supplier: supplier.id, region:'east',profile:'render-small',capacity:2 },422,'identifier');
    await h.fail('/pools', tenant, { id: 'pool', supplier: supplier.id, region:'east',profile:'render-small',capacity:2 },403,'forbidden');
    const result = await (await fetch(h.origin + '/health')).json();
    assert.equal(result.revision,0);
    assert.deepEqual(h.errors,[]);
});
