// Run against an isolated Firestore emulator, never a production project.
// Requires firebase and @firebase/rules-unit-testing on NODE_PATH.
// FIRESTORE_EMULATOR_HOST=127.0.0.1:8087 node scripts/test-outline-work-start-rules.cjs
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const {initializeTestEnvironment, assertFails, assertSucceeds} = require('@firebase/rules-unit-testing');
const {doc, getDoc, setDoc, updateDoc, runTransaction, serverTimestamp} = require('firebase/firestore');

const root = path.join(__dirname, '..');
const rules = fs.readFileSync(path.join(root, 'firebase/firestore.rules'), 'utf8');
// The deployed predecessor differs only in the two newly allowed start fields.
const before = rules.replace(
  "'capacity', 'workerId', 'workerName',\n                               'lossAccountingVersion', 'restReviewPending'])\n              && (!keys.hasAny(['lossAccountingVersion']) || b.lossAccountingVersion == 2)\n              && (!keys.hasAny(['restReviewPending']) || b.restReviewPending == true)",
  "'capacity', 'workerId', 'workerName'])"
);
assert.notEqual(before, rules);
const source = fs.readFileSync(path.join(root, 'outline.html'), 'utf8');
function extract(from, to) {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  assert(start >= 0 && end > start);
  return source.slice(start, end);
}
const actualStart = [
  extract('async function requireRegisteredWorker(', 'function workStartErrorMessage('),
  extract('function withMasterKosu(', 'function ordersWithMasterKosu('),
  extract('async function startWorkOrder(', 'function TranslationStatus(')
].join('\n');
const [host, portText] = (process.env.FIRESTORE_EMULATOR_HOST || '').split(':');
assert(host && portText, 'An isolated FIRESTORE_EMULATOR_HOST is required');
const projectId = 'demo-outline-start-rules';
const pending = {hinban:'TEST-001', procId:'p1', status:'pending', kosu:2, capacity:20, targetBoxes:10, doneBoxes:0, operationEvents:[]};
const payload = {status:'running', startAt:1796000000000, workerId:'operator', kosu:3.3, capacity:20};

async function suite(ruleText, fixed) {
  const env = await initializeTestEnvironment({projectId, firestore:{host, port:Number(portText), rules:ruleText}});
  try {
    await env.clearFirestore();
    const db = env.authenticatedContext('signed-in-tablet').firestore();
    const ref = id => doc(db, 'workOrders', id);
    const adapter = {
      collection: name => ({doc: id => doc(db, name, id)}),
      runTransaction: fn => runTransaction(db, native => fn({
        get: async r => {const snap=await native.get(r); return {exists:snap.exists(), data:()=>snap.data()};},
        update: (r, patch) => native.update(r, structuredClone(patch))
      }))
    };
    const ctx = vm.createContext({db:adapter, WORKER_REQUIRED:'担当者を選択してください。', qrReadLocal:()=>null,
      kanbanRules: m => (m.kanbans || []).filter(k=>k.qrCheck?.enabled)});
    vm.runInContext(actualStart, ctx);
    const seed = async (id, patch={}) => env.withSecurityRulesDisabled(async c => {
      const admin=c.firestore();
      await setDoc(doc(admin,'workOrders',id), {...pending,...patch});
    });
    await env.withSecurityRulesDisabled(async c => {
      const admin=c.firestore();
      await setDoc(doc(admin,'kanbanSettings','runtime'), {enabled:true,protocol:1});
      await setDoc(doc(admin,'outlineMaster','TEST-001'), {sheets:{p1:{kosu:3.3}}, kanbans:[{code:'TEST',qrCheck:{enabled:true}}]});
      await setDoc(doc(admin,'workers','operator'), {name:'試験担当者'});
    });
    await seed('actual');
    const start = ctx.startWorkOrder({order:{id:'actual',...pending},hinban:pending.hinban,procId:'p1',payload});
    if (!fixed) {
      await assert.rejects(start, e=>e.code==='permission-denied');
      assert.equal((await getDoc(ref('actual'))).data().status,'pending');
      console.log('PASS: deployed predecessor rejects the actual application start transaction');
      return;
    }
    await assertSucceeds(start);
    const saved=(await getDoc(ref('actual'))).data();
    assert.equal(saved.status,'running');
    assert.equal(saved.kosu,3.3);
    assert.equal(saved.lossAccountingVersion,2);
    assert.equal(saved.restReviewPending,true);
    assert.equal(saved.workerName,'試験担当者');
    assert.equal(saved.qrMode,'kanban-v1');
    assert.equal(saved.doneBoxes,0);
    assert.deepEqual(saved.operationEvents,[]);

    const patch={...payload,workerName:'試験担当者',qrMode:'kanban-v1',lossAccountingVersion:2,restReviewPending:true};
    for (const [id, extras] of [['legacy',{}],['protected',{qrMode:'kanban-v1'}]]) {
      await seed(id,extras);
      const values={...patch};
      if(id==='legacy'){delete values.lossAccountingVersion;delete values.restReviewPending;}
      await assertSucceeds(updateDoc(ref(id),values));
    }
    // Starting a work order still cannot change quantity, identity, or lock data.
    for(const [name, invalid] of Object.entries({count:{doneBoxes:1}, identity:{hinban:'OTHER'},
      version:{lossAccountingVersion:3}, review:{restReviewPending:false}, unlock:{qrUnlockOf:'forged'}})) {
      await seed(name);
      await assertFails(updateDoc(ref(name),{...patch,...invalid}));
      assert.equal((await getDoc(ref(name))).data().status,'pending');
    }
    await seed('locked',{qrMode:'kanban-v1',qrBlocked:true,qrLockId:'test-lock-123456'});
    await assertFails(updateDoc(ref('locked'),patch));
    await seed('anonymous');
    await assertFails(updateDoc(doc(env.unauthenticatedContext().firestore(),'workOrders','anonymous'),patch));
    await assertFails(getDoc(doc(db,'kanbanPrivate','managerKey')));
    // Manual counting is still denied; the protected QR count protocol succeeds.
    await assertFails(updateDoc(ref('actual'),{doneBoxes:1}));
    await assertSucceeds(updateDoc(ref('actual'),{doneBoxes:1,qrMode:'kanban-v1',qrLastCheck:{doneAfter:1},
      qrCountEvents:[{code:'TEST'}],qrUsedBoxKeys:[],qrLastCountAt:serverTimestamp(),qrCooldownMs:59400}));
    await assertFails(updateDoc(ref('actual'),{doneBoxes:2,qrMode:'kanban-v1',qrLastCheck:{doneAfter:2},
      qrCountEvents:[{code:'TEST'},{code:'TEST2'}],qrLastCountAt:serverTimestamp(),qrCooldownMs:59400}));
    assert.equal((await getDoc(ref('actual'))).data().doneBoxes,1);
    console.log('PASS: actual application start, legacy start, protected start, and QR count succeed');
    console.log('PASS: unsigned access, locked start, forged fields, direct count, cooldown bypass, and private reads remain denied');
  } finally { await env.cleanup(); }
}
(async()=>{await suite(before,false); await suite(rules,true);})().catch(e=>{console.error(e);process.exitCode=1;});
