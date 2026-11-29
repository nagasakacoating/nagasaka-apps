// Usage: node scripts/test-outline-worker-isolation.cjs /path/to/babel.min.cjs
// Uses an in-memory transaction store; never connects to production Firebase.
const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const babel=require(process.argv[2]||'@babel/standalone');
const html=fs.readFileSync(require('node:path').join(__dirname,'../outline.html'),'utf8');
const source=html.match(/<script type="text\/babel">([\s\S]*?)<\/script>/)[1];
const {ast}=babel.transform(source,{presets:['react'],ast:true,code:false});
const names=['workPlanWorkerId','requirePlanWorker','requireRegisteredWorker','hasWorkOrderWorker','startWorkOrder','updateWorkRun','continueWorkOrder','changeWorkOrderWorker','reopenCompletedWorkOrder','workPlanTimeline'];
const selected=ast.program.body.filter(n=>n.type==='FunctionDeclaration'&&names.includes(n.id.name));
assert.equal(selected.length,names.length);
const records=new Map(), writes=[];
const ref=(collection,id)=>({collection,id});
const context={console,Date,WORKER_REQUIRED:'担当者を選択してください。',qrReadLocal:()=>null,
  recordWorkPatch:(_current,patch)=>patch,
  withMasterKosu:o=>o,
  pauseScheduleConflict:()=>null,
  workerHandoffTime:()=>Date.now(),
  workerHandoffPatch:(_o,w)=>({workerId:w.id,workerName:w.name}),
  reviewedResumePatch:(_c,_o,_s,at)=>({status:'running',pauses:[{type:'break',from:at-600000,to:at}]}),
  withWorkOperations:(_o,p)=>p,workOperationEvent:()=>({}),
  buildTimeline:rows=>rows,
  db:{collection:c=>({doc:id=>ref(c,id)}),runTransaction:async fn=>{
    const changes=[];
    const tx={get:async r=>{const data=records.get(r.collection+'/'+r.id);return {exists:!!data,data:()=>structuredClone(data)};},update:(r,p)=>changes.push([r,p])};
    const result=await fn(tx);
    for(const [r,p] of changes){const key=r.collection+'/'+r.id;records.set(key,{...records.get(key),...structuredClone(p)});writes.push(key);}
    return result;
  }}
};
vm.createContext(context);
vm.runInContext(selected.map(n=>source.slice(n.start,n.end)).join('\n'),context);
const get=id=>({...structuredClone(records.get('workOrders/'+id)),id});
const put=(id,patch)=>records.set('workOrders/'+id,{...records.get('workOrders/'+id),...patch});
const expectRejected=async fn=>{const before=JSON.stringify([...records]),count=writes.length;await assert.rejects(fn,/担当者/);assert.equal(writes.length,count);assert.equal(JSON.stringify([...records]),before);};
(async()=>{
  for(const [id,name] of [['musin','ムシン'],['miyajima','宮島']]){
    records.set('workers/'+id,{name});
    put(id,{date:'2026-11-30',procId:'p1',hinban:'JTEKT・000320',assignedWorkerId:id,assignedWorkerName:name,status:'pending',workerId:null,workerName:'',doneBoxes:0,targetBoxes:9,pauses:[],startAt:null,endAt:null});
  }
  const miyajimaBefore=JSON.stringify(get('miyajima'));
  const start=(order,workerId)=>context.startWorkOrder({order,hinban:order.hinban,procId:order.procId,payload:{workerId,status:'running',startAt:1000}});
  await expectRejected(()=>start(get('miyajima'),'musin'));
  await start(get('musin'),'musin');
  await context.updateWorkRun(get('musin'),async()=>({doneBoxes:1}));
  assert.equal(JSON.stringify(get('miyajima')),miyajimaBefore);
  assert.equal(get('musin').workerId,'musin');assert.equal(get('musin').doneBoxes,1);
  await start(get('miyajima'),'miyajima');
  await context.updateWorkRun(get('miyajima'),async()=>({doneBoxes:2}));
  assert.equal(get('musin').doneBoxes,1);assert.equal(get('miyajima').doneBoxes,2);
  put('musin',{status:'paused'});
  await expectRejected(()=>context.continueWorkOrder(get('musin'),'miyajima',{},{}));
  await expectRejected(()=>context.changeWorkOrderWorker(get('musin'),{id:'miyajima'},{},{}));
  await context.continueWorkOrder(get('musin'),'musin',{},{});
  assert.equal(get('musin').status,'running');assert.equal(get('miyajima').doneBoxes,2);
  await context.updateWorkRun(get('musin'),async()=>({status:'done',endAt:2000}));
  assert.equal(get('miyajima').status,'running');
  await context.reopenCompletedWorkOrder(get('musin'),{});
  assert.equal(get('musin').workerId,'musin');assert.equal(get('musin').doneBoxes,1);assert.equal(get('miyajima').doneBoxes,2);
  put('stale',{...get('miyajima'),id:undefined,status:'pending',startAt:null,endAt:null});
  const stale=get('stale');put('stale',{assignedWorkerId:'musin'});
  await expectRejected(()=>start(stale,'musin'));
  put('unassigned',{...get('musin'),id:undefined,assignedWorkerId:null,individualPlan:null,status:'pending',startAt:null,endAt:null});
  await start(get('unassigned'),'musin');
  await context.changeWorkOrderWorker(get('unassigned'),{id:'miyajima'},{},{});
  assert.equal(get('unassigned').workerId,'miyajima');
  put('individual',{...get('musin'),id:undefined,individualPlan:{hasQuantity:true},status:'pending',startAt:null,endAt:null});
  await expectRejected(()=>start(get('individual'),'miyajima'));
  await start(get('individual'),'musin');
  const rows=Object.fromEntries(['musin','miyajima'].map(id=>[id,get(id)]));
  const timeline=context.workPlanTimeline(rows,'p1','2026-11-30',{});
  assert.equal(timeline.length,2);
  for(const worker of ['musin','miyajima']){
    const personal=timeline.filter(o=>context.workPlanWorkerId(o)===worker);
    assert.equal(personal.length,1);assert.equal(personal[0].id,worker);
  }
  put('mismatch',{...get('musin'),id:undefined,workerId:'miyajima',status:'done',endAt:2000});
  await expectRejected(()=>context.reopenCompletedWorkOrder(get('mismatch'),{}));
  console.log('PASS: same-product plans, independent counts/start/finish/reopen, wrong-worker and stale-assignment rejection, individual plans, unassigned handoff, worker filtering.');
})().catch(e=>{console.error(e);process.exitCode=1;});
