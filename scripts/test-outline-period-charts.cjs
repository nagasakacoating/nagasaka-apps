// Actual chart calculations against synthetic records; no Firebase connection.
const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const babel=require(process.argv[2]||'@babel/standalone');
const source=fs.readFileSync(require('node:path').join(__dirname,'../outline.html'),'utf8').match(/<script type="text\/babel">([\s\S]*?)<\/script>/)[1];
const names=['evaluationMetric','evaluationActiveMs','evaluationChartPlans','evaluationUnionMinutes','evaluationPauseChart','evaluationChartStops','evaluationSupportSchedule','evaluationChangeoverChart'];
const {ast}=babel.transform(source,{presets:['react'],ast:true,code:false});
const functions=ast.program.body.filter(n=>n.type==='FunctionDeclaration'&&names.includes(n.id.name));
assert.equal(functions.length,names.length);
const day=Date.parse('2026-12-01T00:00:00+09:00'),minute=60000;
const scope={from:day,to:day+86400000};
const ctx={console,Date,qrStamp:Number,hm2min:s=>Number(s.slice(0,2))*60+Number(s.slice(3)),instructionMinute:s=>/^([01]\d|2[0-3]):[0-5]\d$/.test(s||'')?Number(s.slice(0,2))*60+Number(s.slice(3)):null,min2hm:n=>String(Math.floor(n/60)).padStart(2,'0')+':'+String(n%60).padStart(2,'0'),changeoverScopeBreakdown:r=>r.detail,adminChangeoverScopeSeconds:r=>r.lossSeconds,evaluationNumber:n=>Math.round(n*10)/10,
  evaluationMidnight:d=>Date.parse(d+'T00:00:00+09:00'),evaluationDay:at=>new Date(at+32400000).toISOString().slice(0,10),
  recordedPauseCategory:p=>p.type==='completion'?null:p.type==='break'?'rest':p.type==='support'?'support':'other'};
vm.createContext(ctx);vm.runInContext(functions.map(n=>source.slice(n.start,n.end)).join('\n'),ctx);
function entry(id,row){
  const order={id,date:'2026-12-01',procId:'p1',workerId:'a',workerName:'A',hinban:id,doneBoxes:6,capacity:10,kosu:10,startAt:day+480*minute,endAt:day+530*minute,...row};
  return {order,shiftStart:day,segments:[{order,row:order,key:order.workerId,name:order.workerName,from:order.startAt,to:order.endAt,boxes:order.doneBoxes,std:order.stdMin||0,knownStandard:!!order.kosu,active:50,cycles:[],timed:false,adjust:0}]};
}
const valid=entry('valid',{stdMin:0}),missing=entry('missing',{kosu:0}),master=entry('master',{kosu:0,doneBoxes:2});
let result=ctx.evaluationChartPlans([valid,missing,master],scope,'',{master:{sheets:{p1:{kosu:20}}}});
assert.equal(result.plans.length,2);assert.equal(result.excluded,1);assert.equal(result.rate,100);
assert.equal(result.plans.find(p=>p.id==='valid').rate,120);assert.equal(result.plans.find(p=>p.id==='master').rate,80);
assert.equal(valid.order.stdMin,0,'calculation does not change saved records');
assert.equal(ctx.evaluationChartPlans([valid],scope,'b').plans.length,0);
assert.equal(ctx.evaluationChartPlans([valid],{from:day+490*minute,to:day+520*minute},'a').plans.length,0,'no invented output for a partial interval without timestamps');
const p={kind:'break',workerId:'a',from:day+600*minute,to:day+610*minute};
const actual=minutes=>({...p,to:p.from+minutes*minute,answer:true});
assert.equal(ctx.evaluationPauseChart({planned:[p],actual:[actual(15)]},scope,'break').rate,66.7);
assert.equal(ctx.evaluationPauseChart({planned:[p],actual:[actual(5)]},scope,'break').rate,200);
assert.equal(ctx.evaluationPauseChart({planned:[p],actual:[]},scope,'break').rate,null);
result=ctx.evaluationPauseChart({planned:[p,p],actual:[actual(5),actual(5)]},scope,'break');
assert.equal(result.planned,10);assert.equal(result.actual,5);assert.equal(result.rate,200,'duplicate plans and confirmations do not inflate totals');
assert.equal(ctx.evaluationPauseChart({planned:[p,{...p,from:p.from+3600000,to:p.to+3600000}],actual:[actual(5)]},scope,'break').rate,null,'unrecorded scheduled breaks never earn a bonus');
const support={...p,kind:'support'};
assert.equal(ctx.evaluationPauseChart({planned:[support],actual:[{...support,to:support.from+20*minute,answer:true}]},scope,'support').rate,50);
const stop=entry('stop',{pauses:[{type:'pause',from:day+500*minute,to:day+510*minute},{type:'pause',from:day+505*minute,to:day+515*minute},{type:'completion',from:day+510*minute,to:day+520*minute}]});
assert.equal(ctx.evaluationChartStops([stop],scope,'a'),15);assert.equal(ctx.evaluationChartStops([stop],scope,'b'),0);
const supportSettings={lineSupportByDate:{'2026-12-01':[{from:'13:00',to:'14:00'}]}};
assert.equal(ctx.evaluationSupportSchedule({},supportSettings,'2026-12-01')[0].to,'14:00');
assert.equal(ctx.evaluationSupportSchedule({scheduleOverride:{supports:[]}},supportSettings,'2026-12-01').length,1,'an empty saved override does not hide the registered daily support plan in reports');
assert.equal(ctx.evaluationSupportSchedule({scheduleOverride:{supports:[{from:'12:00',minutes:20}]}},supportSettings,'2026-12-01')[0].to,'12:20');
assert.equal(ctx.evaluationSupportSchedule({},null,'2026-12-01').length,0,'never invent a missing plan');
const change=(id,elapsed,excluded=0)=>({key:'a',date:'2026-12-01',from:day+600*minute,to:day+(600+elapsed)*minute,prev:{id},nextOrder:{id:id+'next'},previous:id,next:id+'next',detail:{intervalSeconds:elapsed*60,excludedSeconds:excluded*60},lossSeconds:Math.max(0,elapsed-excluded-5)*60});
result=ctx.evaluationChangeoverChart([change('slow',14),change('fast',2),change('rest',20,10)],scope,'a');
assert.equal(result.items[0].planned,5);assert.equal(result.items[0].actual,14);assert.equal(result.items[0].loss,9);
assert.equal(result.items[1].planned,5);assert.equal(result.items[1].rate,250,'the baseline remains five minutes even for a short changeover');
assert.equal(result.items[2].actual,10);assert.equal(result.items[2].loss,5);assert.equal(result.planned,15);assert.equal(result.actual,26);
assert.equal(ctx.evaluationChangeoverChart([change('other',14)],scope,'b').items.length,0);
assert.equal(ctx.evaluationChangeoverChart([change('partial',14)],{from:day+601*minute,to:scope.to},'a').items.length,0,'a partial comparison does not receive a full baseline');
console.log('PASS: per-plan recovery, missing-plan exclusion, worker/scope filters, no invented partial output, break/support rates, missing records, deduplication, other-stop unions, preserved saved data.');
