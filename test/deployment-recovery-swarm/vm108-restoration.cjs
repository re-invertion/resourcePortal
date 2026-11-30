const assert = require('node:assert/strict');
assert.equal(process.env.RP539_SANDBOX_FIXTURE,'isolated-vm108');
const database=new URL(process.env.DATABASE_URL);
assert.equal(database.hostname,'rp539-db-live');
assert.match(database.pathname,/^\/rp539v[0-9]+$/);
const {PrismaClient}=require('@prisma/client');
const root='/work/packages/resourceportal-api/dist/src';
const {OperationsRepository}=require(root+'/operations/operations.repository.js');
const {OperationsService}=require(root+'/operations/operations.service.js');
const {OperationsWorkerService}=require(root+'/operations/operations-worker.service.js');
const {DeploymentOperationExecutor}=require(root+'/operations/executors/deployment-operation.executor.js');
const {RuntimeOperationExecutor}=require(root+'/operations/executors/runtime-operation.executor.js');
const {DeploymentRecoveryService}=require(root+'/internal/deployment-recovery.service.js');
const {DeploymentExecutionService}=require(root+'/internal/deployment-execution.service.js');
const {StackRuntimeService}=require(root+'/internal/stack-runtime.service.js');
const {deploymentArtifactSha256}=require(root+'/internal/deployment-artifact.js');
const {AppGroupsService}=require(root+'/app-groups/app-groups.service.js');
const {AppGroupRuntimeOperationsService}=require(root+'/app-groups/app-group-runtime-operations.service.js');
const {CapacityPreflightService}=require(root+'/capacity/capacity-preflight.service.js');
const prisma=new PrismaClient();
const repo=new OperationsRepository(prisma);
const ops=new OperationsService(repo);
const uid=n=>'90800000-0000-4000-8000-'+String(n).padStart(12,'0');
const actorId=uid(90),tenant=uid(91),other=uid(92);
const actor={id:actorId,displayName:'Fixture',email:'fixture@example.test',status:'Active'};
const historical='registry.example.test/api@sha256:'+'a'.repeat(64);
const failedImage='registry.example.test/api@sha256:'+'b'.repeat(64);
const serviceId='abcde12345abcde12345abcde';
let live=[], current, applyCalls=0, removeCalls=0, runtimeCalls=0, censusHook=null, afterApply=null;
const result=(stdout='',exitCode=0)=>({stdout,stderr:'',exitCode,command:'simulated docker'});
const runtime=new StackRuntimeService({get:()=>undefined});
runtime.runDocker=async args=>{
 if(args[0]==='service'&&args[1]==='ls'){
  assert.ok(!args.includes('--no-trunc'),'Docker service ls rejects --no-trunc');
  const format=args[args.indexOf('--format')+1];
  const rows=args.includes('--filter')?live.filter(r=>r.namespace===current.stackName):live;
  return result(rows.map(row=>format==='{{.ID}}|{{.Name}}'?row.id.slice(0,12)+'|'+row.name:format==='{{.ID}}'?row.id:row.name).join('\n'));
 }
 if(args[0]==='service'&&args[1]==='inspect'){
  const row=live.find(x=>x.id===args[2]||x.id.slice(0,12)===args[2]||x.name===args[2]);
  return row?result(JSON.stringify({ID:row.id,Spec:{Name:row.name,Labels:{'com.docker.stack.namespace':row.namespace},Mode:{Replicated:{Replicas:1}},TaskTemplate:{ContainerSpec:{Image:row.image}}}})):result('',1);
 }
 if(args[0]==='service'&&args[1]==='rm'){
  removeCalls++;
  assert.equal(args[2],serviceId);
  live=live.filter(x=>x.id!==args[2]);return result();
 }
 if(args[0]==='service'&&(args[1]==='scale'||args[1]==='update')){runtimeCalls++;return result()}
 if(args[0]==='stack'&&args[1]==='services')return result(live.filter(x=>x.namespace===current.stackName).map(row=>JSON.stringify({Name:row.name,Image:row.image.split('@')[0],Replicas:'1/1'})).join('\n'));
 throw new Error('unexpected Docker simulation '+args.join(' '));
};
const execution=new DeploymentExecutionService(prisma,undefined,
 {applyStack:async params=>{
  await params.beforeMutation();
  assert.equal(params.stackName,current.stackName);assert.equal(params.renderedStack,current.renderedStack);
  applyCalls++;
  live=[{id:serviceId,name:current.stackName+'_api',namespace:current.stackName,image:historical}];
  return {exitCode:0};
 }},undefined,{withScopedLogin:async(_targets,fn)=>{const applied=await fn('/tmp/fixture-unused');if(afterApply)await afterApply();return {auth:{success:true},result:applied}}},
 undefined,undefined,undefined,undefined,undefined);
const rollout={verifyStackTaskCensus:async (_stack,expected)=>{
 if(censusHook){const observation=await censusHook();if(observation)return observation;}
 return live.length===expected.length&&expected.every(e=>live.some(row=>row.name===e.name&&row.image===e.image))?{success:true}:{success:false,reason:'SimulatedTaskMismatch'};
}};
const recovery=new DeploymentRecoveryService(prisma,execution,rollout,runtime);
const deploymentExecutor=new DeploymentOperationExecutor(recovery,execution,{recordOutcome:async()=>{}});
const runtimeExecutor=new RuntimeOperationExecutor(prisma,runtime);
const worker=new OperationsWorkerService(repo,{resolve:type=>type==='APP_GROUP_DEPLOY'?deploymentExecutor:runtimeExecutor});
const apps=new AppGroupsService(prisma);
const runtimeApi=new AppGroupRuntimeOperationsService(prisma,new CapacityPreflightService(),repo,{getState:async()=>({enabled:false})});
const state=async f=>Promise.all([prisma.operation.findUniqueOrThrow({where:{id:f.id}}),prisma.appGroupDeployment.findUniqueOrThrow({where:{id:f.id}}),prisma.appGroup.findUniqueOrThrow({where:{id:f.group}})]);
async function fixture(n,prior){
 const group=uid(n+100),app=uid(n+200),id=uid(n),target=uid(n+300),correlationId=uid(n+400);
 const version=prior?2:1, stackName='rp_'+group.replaceAll('-','_');
 await prisma.appGroup.create({data:{id:group,tenantId:tenant,name:'restore-'+n,runtimeState:'Running',currentDeploymentVersion:prior?1:null,hasPendingChanges:true,createdBy:actorId,updatedBy:actorId}});
 await prisma.singleApp.create({data:{id:app,appGroupId:group,name:'api',image:historical,cpu:'0.1',memoryBytes:33554432n,command:[],createdBy:actorId,updatedBy:actorId}});
 const draft=await apps.getDeployableDraft(tenant,group);
 const snapshot=apps.buildStackConfigSnapshot(draft);
 const renderedStack='services:\n  api:\n    image: '+historical+'\n';
 if(prior)await prisma.appGroupDeployment.create({data:{id:target,appGroupId:group,version:1,status:'Succeeded',phase:'Completed',sourceDraftRevision:1,correlationId:uid(n+500),createdBy:actorId,completedAt:new Date(),stackConfig:JSON.stringify(snapshot),renderedStack,renderedStackSha256:deploymentArtifactSha256(renderedStack)}});
 snapshot.singleApps[0].image=failedImage;
 await prisma.appGroupDeployment.create({data:{id,appGroupId:group,version,status:'Deploying',phase:'ApplyingStack',sourceDraftRevision:2,correlationId,createdBy:actorId,stackConfig:JSON.stringify(snapshot)}});
 await prisma.operation.create({data:{id,type:'APP_GROUP_DEPLOY',tenantId:tenant,resourceType:'AppGroupDeployment',resourceId:id,status:'Failed',phase:'ApplyingStack',createdBy:actorId,createdByEmail:actor.email,createdByDisplayName:actor.displayName,input:{deploymentId:id,appGroupId:group,version,correlationId},attempt:1,maxAttempts:1,startedAt:new Date()}});
 const f={id,group,app,version,stackName,renderedStack,correlationId};current=f;
 live=[{id:serviceId,name:stackName+'_api',namespace:stackName,image:failedImage}];
 return f;
}
async function requestRestore(f,key,intent){
 await assert.rejects(ops.restoreOrphanRuntime(other,f.id,key,actor),/not found/i);
 const queued=await ops.restoreOrphanRuntime(tenant,f.id,key,actor,intent);
 assert.equal(queued.status,'RollingBack');
 assert.equal(queued.input.rollbackReconciliation.protocol,'restore-v2');
 await assert.rejects(ops.reconcileRollback(tenant,f.id,key,actor),/ReconciliationIdempotencyModeMismatch/);
 // Exact former worker protocol predicate does not select restore-v2.
 const legacy=await prisma.$queryRaw`SELECT id FROM "Operation" WHERE id=${f.id}::uuid AND
   (status IN ('Pending','Running') OR (status='RollingBack' AND input->'rollbackReconciliation'->>'protocol' IN ('inspection-v1','restore-v1')))`;
 assert.equal(legacy.length,0);
}
(async()=>{
 await prisma.tenant.createMany({data:[{id:tenant,name:'rp539-restore',displayName:'Fixture',contactEmail:actor.email},{id:other,name:'rp539-other',displayName:'Other',contactEmail:actor.email}]});
 const first=await fixture(1,false);
 await ops.reconcileRollback(tenant,first.id,'inspection-only',actor);
 assert.equal((await worker.processNext('worker',60)).errorCode,'OrphanRuntimeAbsenceUnverified');
 assert.equal(removeCalls,0);
 await requestRestore(first,'restore-first');
 const unknown={id:'fffff12345fffff12345fffff',name:first.stackName+'_unknown',namespace:first.stackName,image:failedImage};
 live.push(unknown);
 assert.equal((await worker.processNext('worker',60)).errorCode,'OrphanRestorationServiceOwnershipUnverified');
 assert.equal(removeCalls,0);assert.equal((await state(first))[1].status,'RollingBack');
 live=live.filter(x=>x!==unknown);
 await requestRestore(first,'restore-first-verified');
 const empty=await worker.processNext('worker',60);
 assert.equal(empty.status,'Failed');assert.equal(empty.errorCode,'OrphanRuntimeAbsentVerified');assert.equal(empty.result.restorationAuthorized,true);
 assert.equal(live.length,0);assert.equal(removeCalls,1);
 assert.equal((await state(first))[1].status,'Failed');
 console.log('PASS first partial apply: inspect-only no deletion; unknown ownership denied; authorized exact service-ID cleanup and absence terminalization');
 const later=await fixture(2,true);
 await ops.reconcileRollback(tenant,later.id,'inspect-partial',actor);
 assert.match((await worker.processNext('worker',60)).errorCode,/RollbackRuntime/);
 assert.equal(applyCalls,0);
 await requestRestore(later,'restore-prior');
 let convergenceChecks=0;
 censusHook=async()=>++convergenceChecks<=2?{success:false,reason:'PreviousOrNonRunningTask:old-task'}:undefined;
 let restored;
 try{restored=await worker.processNext('worker',60)}finally{censusHook=null}
 assert.equal(convergenceChecks,5);
 console.log('PASS F02 guarded convergence: two transient old-task censuses, three strict successful censuses, one apply');
 assert.equal(restored.status,'RolledBack');assert.equal(restored.result.restorationAuthorized,true);
 assert.equal(applyCalls,1);assert.equal(live[0].image,historical);
 assert.equal((await state(later))[2].currentDeploymentVersion,1);
 console.log('PASS replacement partial apply: authorized immutable historical artifact restore and exact proof');
 const race=await fixture(3,true);live[0].image=historical;
 await ops.reconcileRollback(tenant,race.id,'race-inspect',actor);
 let ready,release;
 const barrier=new Promise(r=>ready=r),unblock=new Promise(r=>release=r);
 let seen=false;
 censusHook=async()=>{if(!seen){seen=true;ready();await unblock}};
 const reconciling=worker.processNext('recovery-worker',120);
 await barrier;
 await assert.rejects(runtimeApi.stopAppGroup(tenant,race.group,actor),/runtime fence is busy/);
 // Inject a late legacy queued operation after the first census, modelling an
 // old API transaction that did not take the new enqueue fence.
 const runtimeId=uid(999);
 const late=await prisma.operation.create({data:{id:runtimeId,type:'APP_GROUP_STOP',tenantId:tenant,resourceType:'AppGroup',resourceId:race.group,status:'Running',createdBy:actorId,createdByEmail:actor.email,createdByDisplayName:actor.displayName,input:{appGroupId:race.group},attempt:1,maxAttempts:5,leaseOwner:'late-worker:unique',leaseExpiresAt:new Date(Date.now()+120000)}});
 try{
  await assert.rejects(runtimeExecutor.execute(late),e=>e.code==='RuntimeGroupBusy');
 }finally{release();censusHook=null}
 const rejected=await reconciling;
 assert.equal(rejected.errorCode,'OrphanRuntimeOperationsNotDrained');assert.equal((await state(race))[1].status,'RollingBack');
 await assert.rejects(runtimeExecutor.execute(late),e=>e.code==='RuntimeDeploymentActive');
 assert.equal(runtimeCalls,0);
 await repo.markFailed(runtimeId,'late-worker:unique','RuntimeDeploymentActive','superseded by active deployment');
 await ops.reconcileRollback(tenant,race.id,'race-drained',actor);
 assert.equal((await worker.processNext('worker',60)).status,'RolledBack');
 console.log('PASS real PostgreSQL barrier after census: API enqueue denied, runtime worker cannot mutate, late legacy queue prevents terminal proof until drained');
 const capacity=new CapacityPreflightService();
 const allRecovered=[first,later,race];
 for(const [index,which] of ['group','app'].entries()){
  const f=await fixture(4+index,true);
  if(which==='group')await prisma.appGroup.update({where:{id:f.group},data:{runtimeState:'Stopped'}});
  else await prisma.singleApp.update({where:{id:f.app},data:{runtimeState:'Stopped',actualReplicas:0}});
  const failed=await prisma.appGroupDeployment.findUniqueOrThrow({where:{id:f.id}});
  const snapshot=JSON.parse(failed.stackConfig);
  if(which==='group')snapshot.appGroup.runtimeState='Stopped';else snapshot.singleApps[0].runtimeState='Stopped';
  await prisma.appGroupDeployment.update({where:{id:f.id},data:{stackConfig:JSON.stringify(snapshot)}});
  const before=applyCalls;
  await requestRestore(f,'implicit-'+which);
  assert.equal((await worker.processNext('worker',60)).errorCode,'OrphanRuntimeIntentMismatch');
  assert.equal(applyCalls,before);
  await assert.rejects(ops.restoreOrphanRuntime(tenant,f.id,'implicit-'+which,actor,'true'),/ReconciliationIdempotencyModeMismatch/);
  const otherDemand=await prisma.$transaction(tx=>capacity.occupiedCapacity(tx,f.group));
  assert.equal(otherDemand.success,true);
  const supplyCpu=otherDemand.occupied.cpuNano+100000000n;
  const supplyMemory=otherDemand.occupied.memoryBytes+33554432n;
  await prisma.swarmCluster.upsert({where:{id:'00000000-0000-0000-0000-000000000013'},create:{id:'00000000-0000-0000-0000-000000000013',dockerClusterId:'fixture',health:'Healthy'},update:{}});
  await prisma.remoteLocation.upsert({where:{swarmNodeId:'fixture-node'},create:{swarmNodeId:'fixture-node',hostname:'fixture',role:'manager',status:'Ready',availability:'Active',health:'Healthy',availableCpuNano:supplyCpu,availableMemoryBytes:supplyMemory},update:{availableCpuNano:supplyCpu,availableMemoryBytes:supplyMemory}});
  const competing={appGroup:{id:uid(800+index),tenantId:other,runtimeState:'Running'},singleApps:[{runtimeState:'Running',desiredReplicas:1,resources:{cpu:'0.1',memoryBytes:'33554432',gpu:0},volumes:[]}]};
  await requestRestore(f,'explicit-'+which,'true');
  let signal,unblock,checks=0;
  const atFinal=new Promise(r=>signal=r),resume=new Promise(r=>unblock=r);
  censusHook=async()=>{if(++checks===3){signal();await resume}};
  const restoring=worker.processNext('worker',120);
  await atFinal;
  let admitted=false;
  const contender=prisma.$transaction(tx=>capacity.admitDeployment(tx,competing),{timeout:10000}).then(value=>{admitted=true;return value});
  try{
   await new Promise(r=>setTimeout(r,150));
   assert.equal(admitted,false,'capacity admission must wait for finalization lock');
  }finally{unblock();censusHook=null}
  const terminal=await restoring;
  assert.equal(terminal.status,'RolledBack');assert.equal(terminal.result.historicalRuntimeIntentRestored,true);
  const admission=await contender;
  assert.equal(admission.success,false);assert.equal(admission.errorCode,'InsufficientCapacity');
  assert.equal((await state(f))[2].runtimeState,'Running');
  const app=await prisma.singleApp.findUniqueOrThrow({where:{id:f.app}});
  assert.equal(app.runtimeState,'Running');assert.equal(app.actualReplicas,0);
  assert.equal(applyCalls,before+1);
  console.log('PASS SEC-10 stopped '+which+': implicit restore refused, explicit state restored atomically, concurrent competing tenant denied despite actualReplicas=0');
  allRecovered.push(f);
 }
 const uncertain=await fixture(6,true);
 const initialApplies=applyCalls;
 await requestRestore(uncertain,'post-mutation-busy');
 let releaseHolder,holder;
 afterApply=async()=>{
  let ready;const locked=new Promise(r=>ready=r),release=new Promise(r=>releaseHolder=r);
  holder=prisma.$transaction(async tx=>{
   const key='resourceportal:deployment-runtime:'+uncertain.group;
   await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key},0)) IS NULL`;
   ready();await release;
  },{timeout:10000});
  await locked;
  const liveOperation=(await state(uncertain))[0];
  assert.equal(await repo.scheduleRetry(uncertain.id,liveOperation.leaseOwner,new Date(),'DeploymentRuntimeBusy','must not refund'),null);
 };
 let postMutation;
 try{postMutation=await worker.processNext('worker',60)}
 finally{afterApply=null;if(releaseHolder)releaseHolder();if(holder)await holder}
 assert.equal(postMutation.status,'Failed');assert.equal(postMutation.errorCode,'OrphanRestorationOutcomeUnknown');
 assert.equal(postMutation.attempt,2);assert.equal(applyCalls,initialApplies+1);
 assert.equal((await state(uncertain))[1].status,'RollingBack');
 assert.equal(await prisma.operationEvent.count({where:{operationId:uncertain.id,event:'OrphanRestorationMutationBoundary'}}),1);
 assert.equal((await ops.restoreOrphanRuntime(tenant,uncertain.id,'post-mutation-busy',actor)).status,'Failed');
 await ops.reconcileRollback(tenant,uncertain.id,'post-mutation-inspection',actor);
 assert.equal((await worker.processNext('worker',60)).status,'RolledBack');
 assert.equal(applyCalls,initialApplies+1);
 console.log('PASS SEC-11 actual post-apply advisory contention: durable boundary prevents SQL refund, no replay, fresh inspection-only completes');
 allRecovered.push(uncertain);
 // Real runtime restart contention on its sole claim, before any Docker mutation.
 current=later;
 const restart=await repo.createOperation({type:'SINGLE_APP_RESTART',tenantId:tenant,resourceType:'SingleApp',resourceId:later.app,createdBy:actorId,createdByEmail:actor.email,createdByDisplayName:actor.displayName,input:{appGroupId:later.group,singleAppId:later.app},maxAttempts:1});
 let restartReady,released;
 const locked=new Promise(r=>restartReady=r),unlock=new Promise(r=>released=r);
 const runtimeHolder=prisma.$transaction(async tx=>{
  const key='resourceportal:deployment-runtime:'+later.group;
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key},0)) IS NULL`;restartReady();await unlock;
 },{timeout:10000});
 await locked;
 let refunded;
 try{refunded=await worker.processNext('worker',60)}
 finally{released();await runtimeHolder}
 assert.equal(refunded.id,restart.id);assert.equal(refunded.status,'Pending');assert.equal(refunded.attempt,0);
 assert.equal(runtimeCalls,0);
 await prisma.operation.update({where:{id:restart.id},data:{nextAttemptAt:new Date(Date.now()-100)}});
 const restarted=await worker.processNext('worker',60);
 assert.equal(restarted.status,'Succeeded');assert.equal(restarted.attempt,1);assert.equal(runtimeCalls,1);
 console.log('PASS Codex P2: actual single-attempt restart fence contention refunded, one mutation after unlock');
 for(const f of allRecovered){
  const next=await apps.deployAppGroup(tenant,f.group,{force:true},'subsequent-'+f.id,actor);
  assert.equal(next.status,'Pending');assert.equal(next.version,f.version+1);
 }
 console.log('PASS actual subsequent deployment accepted after cleanup, prior restore and drained recovery');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>prisma.$disconnect());
