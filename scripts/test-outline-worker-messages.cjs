// Usage: node scripts/test-outline-worker-messages.cjs /path/to/babel.min.cjs
// Runs actual message functions against an isolated store. No production access.
const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const babel=require(process.argv[2]||'@babel/standalone');
const html=fs.readFileSync(require('node:path').join(__dirname,'../outline.html'),'utf8');
const source=html.match(/<script type="text\/babel">([\s\S]*?)<\/script>/)[1];
const {ast}=babel.transform(source,{presets:['react'],ast:true,code:false});
const names=['sendWorkerMessage','acknowledgeWorkerMessage','archiveWorkerMessage','workerMessageRows','messageMillis','sameWorkerMessageBodies','useWorkerMessages'];
const selected=ast.program.body.filter(n=>n.type==='FunctionDeclaration'&&names.includes(n.id.name));
assert.equal(selected.length,names.length);
const records=new Map(),writes=[],subscriptions=[];
let tick=1000,offline=false;
const ref=(collection,id)=>({collection,id,update:async patch=>{
  if(offline)throw new Error('offline');
  const key=collection+'/'+id;assert(records.has(key));records.set(key,{...records.get(key),...structuredClone(patch)});writes.push(key);
}});
const context={Date,console,firebase:{firestore:{FieldValue:{serverTimestamp:()=>++tick}}},db:{
  collection:c=>({doc:id=>ref(c,id),where:(_field,_op,id)=>({onSnapshot:(options,receive,fail)=>{
    assert.equal(options.includeMetadataChanges,true);const sub={id,receive,fail,closed:false};subscriptions.push(sub);return()=>{sub.closed=true;};
  }})}),
  runTransaction:async fn=>{
    if(offline)throw new Error('offline');
    const pending=[];
    const tx={get:async r=>{assert.equal(pending.length,0,'all transaction reads precede writes');const d=records.get(r.collection+'/'+r.id);return{exists:!!d,data:()=>structuredClone(d)};},
      set:(r,p)=>pending.push([r,p,false]),update:(r,p)=>pending.push([r,p,true])};
    const result=await fn(tx);
    for(const [r,p,merge]of pending){const key=r.collection+'/'+r.id;records.set(key,{...(merge?records.get(key):{}),...structuredClone(p)});writes.push(key);}
    return result;
  }
}};
const languages=ast.program.body.find(n=>n.type==='VariableDeclaration'&&n.declarations.some(d=>d.id.name==='MESSAGE_LANGUAGES'));
vm.createContext(context);vm.runInContext('let workerMessageWrites=0;\n'+source.slice(languages.start,languages.end)+'\n'+selected.map(n=>source.slice(n.start,n.end)).join('\n'),context);
const message=id=>({...structuredClone(records.get('workerMessages/'+id)),id});
async function rejectsWithoutWrite(fn){const before=JSON.stringify([...records]),count=writes.length;await assert.rejects(fn);assert.equal(JSON.stringify([...records]),before);assert.equal(writes.length,count);}
(async()=>{
  records.set('workers/musin',{name:'ムシン'});records.set('workers/miyajima',{name:'宮島'});
  const work={workerId:'musin',doneBoxes:5,status:'running',pauses:[{from:1,to:2}],qrCountEvents:[{at:10}]};
  records.set('workOrders/same-product',structuredClone(work));
  const bodies={ja:'製品の向きを確認してください',id:'Periksa arah produk','pt-BR':'Verifique a posição do produto',vi:'Kiểm tra hướng sản phẩm'};
  await context.sendWorkerMessage(ref('workerMessages','a'),'musin',bodies,{uid:'admin'});
  await context.sendWorkerMessage(ref('workerMessages','b'),'miyajima',bodies,{uid:'admin'});
  assert.equal(message('a').acknowledgedAt,null);assert.equal(message('b').acknowledgedAt,null);
  records.get('workerMessages/a').bodies=Object.fromEntries(Object.entries(bodies).sort(([a],[b])=>a.localeCompare(b)));
  const beforeRetry=writes.length;await context.sendWorkerMessage(ref('workerMessages','a'),'musin',bodies,{});assert.equal(writes.length,beforeRetry);
  await rejectsWithoutWrite(()=>context.sendWorkerMessage(ref('workerMessages','missing'),'deleted',bodies,{}));
  await rejectsWithoutWrite(()=>context.sendWorkerMessage(ref('workerMessages','empty'),'musin',{ja:'  '},{}));
  await rejectsWithoutWrite(()=>context.acknowledgeWorkerMessage(message('a'),'miyajima',{}));
  const stale=message('a');records.get('workerMessages/a').bodies.ja='新しい内容';
  await rejectsWithoutWrite(()=>context.acknowledgeWorkerMessage(stale,'musin',{}));
  records.get('workerMessages/a').bodies.ja=bodies.ja;
  offline=true;await rejectsWithoutWrite(()=>context.acknowledgeWorkerMessage(message('a'),'musin',{}));offline=false;
  assert.equal(message('a').acknowledgedAt,null);
  await context.acknowledgeWorkerMessage(message('a'),'musin',{uid:'shared-terminal'});
  const firstAck=message('a').acknowledgedAt;
  assert(firstAck);assert.equal(message('a').acknowledgedWorkerId,'musin');assert.equal(message('b').acknowledgedAt,null);
  await context.acknowledgeWorkerMessage(message('a'),'musin',{});assert.equal(message('a').acknowledgedAt,firstAck);
  await context.archiveWorkerMessage(message('a'));assert.equal(message('a').archived,true);assert.equal(message('a').acknowledgedAt,firstAck);
  await rejectsWithoutWrite(()=>context.acknowledgeWorkerMessage(message('a'),'musin',{}));
  await context.sendWorkerMessage(ref('workerMessages','c'),'musin',{...bodies,ja:'新しいコメント'},{});
  const all=['a','b','c'].map(message);
  assert.deepEqual(Array.from(context.workerMessageRows(all,'musin'),m=>m.id),['c']);
  assert.equal(context.workerMessageRows(all,'musin',true).length,2);
  assert.deepEqual(records.get('workOrders/same-product'),work);
  assert.equal(vm.runInContext('workerMessageWrites',context),0);
  // Exercise subscription cleanup and the first render after selecting another worker.
  let slot=0,states=[],deps=[],cleanup=[],effects=[];
  context.useState=initial=>{const i=slot++;if(!(i in states))states[i]=initial;return[states[i],v=>{states[i]=typeof v==='function'?v(states[i]):v;}];};
  context.useEffect=(fn,next)=>{const i=slot++;if(!deps[i]||next.some((v,j)=>v!==deps[i][j])){deps[i]=next;effects.push(()=>{cleanup[i]?.();cleanup[i]=fn();});}};
  function render(worker){slot=0;const result=context.useWorkerMessages(worker);const pending=effects;effects=[];pending.forEach(fn=>fn());return result;}
  const snapshot=rows=>({metadata:{fromCache:false,hasPendingWrites:false},forEach:fn=>rows.forEach(m=>fn({id:m.id,data:()=>m}))});
  render('musin');subscriptions.at(-1).receive(snapshot(all));
  assert.deepEqual(Array.from(render('musin').rows,m=>m.id),['c']);assert.equal(render('musin').connected,true);
  const old=subscriptions.at(-1);assert.equal(render('miyajima').rows.length,0);assert.equal(old.closed,true);
  old.receive(snapshot(all));assert.equal(render('miyajima').rows.length,0,'late callback cannot leak previous worker messages');
  const current=subscriptions.at(-1);current.receive(snapshot(all));assert.deepEqual(Array.from(render('miyajima').rows,m=>m.id),['b']);
  current.receive({...snapshot(all),metadata:{fromCache:true,hasPendingWrites:false}});assert.equal(render('miyajima').connected,false);
  current.fail(new Error('permission-denied'));assert.equal(render('miyajima').error,true);
  render('miyajima').retry();render('miyajima');assert.equal(current.closed,true);
  assert.equal(subscriptions.at(-1).id,'miyajima');
  console.log('PASS: recipient isolation, explicit confirmation, stale/archived rejection, offline failure, idempotent send/ack, preserved receipt/history, no work-record mutations, subscription errors/cache/cleanup.');
})().catch(e=>{console.error(e);process.exitCode=1;});
