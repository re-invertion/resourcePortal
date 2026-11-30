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
const {DeploymentRecoveryService}=require(root+'/internal/deployment-recovery.service.js');
const {DeploymentExecutionService}=require(root+'/internal/deployment-execution.service.js');
const {StackRuntimeService}=require(root+'/internal/stack-runtime.service.js');
const {CapacityPreflightService}=require(root+'/capacity/capacity-preflight.service.js');
const {AppGroupsService}=require(root+'/app-groups/app-groups.service.js');
const prisma=new PrismaClient();
const repo=new OperationsRepository(prisma);
const ops=new OperationsService(repo);
const uid=n=>'90700000-0000-4000-8000-'+String(n).padStart(12,'0');
const actorId=uid(90), tenant=uid(91), other=uid(92);
const actor={id:actorId,displayName:'Fixture',email:'fixture@example.test',status:'Active'};
const image='registry.example.test/api:stable@sha256:'+'a'.repeat(64);
let applyCalls=0, current, absent=true;
const execution=new DeploymentExecutionService(prisma,undefined,
 {applyStack:async()=>{applyCalls++;throw new Error('must never apply');}},undefined,
 {withScopedLogin:async(_targets,fn)=>({auth:{success:true},result:await fn('/tmp/fixture-unused')})},
 undefined,undefined,undefined,undefined,undefined);
const runtime={
 inspectStackServices:async()=>[{name:'rp_'+current.group.replaceAll('-','_')+'_api',image,desiredReplicas:1,runningReplicas:1}],
 verifyStackServicesAbsent:async()=>absent,
};
const recovery=new DeploymentRecoveryService(prisma,execution,{verifyStackTaskCensus:async()=>({success:true})},runtime);
const protectedExecutor=new DeploymentOperationExecutor(recovery,execution,{recordOutcome:async()=>{}});
const worker=new OperationsWorkerService(repo,{resolve:()=>protectedExecutor});
const apps=new AppGroupsService(prisma);
const state=async f=>Promise.all([prisma.operation.findUniqueOrThrow({where:{id:f.id}}),prisma.appGroupDeployment.findUniqueOrThrow({where:{id:f.id}}),prisma.appGroup.findUniqueOrThrow({where:{id:f.group}})]);
async function fixture(n,phase='ApplyingStack',prior=true,opStatus='Running'){
 const group=uid(n+100),app=uid(n+200),id=uid(n),target=uid(n+300),correlationId=uid(n+400);
 const version=prior?2:1, expiry=new Date(0);
 await prisma.appGroup.create({data:{id:group,tenantId:tenant,name:'orphan-'+n,runtimeState:'Running',currentDeploymentVersion:prior?1:null,hasPendingChanges:true,createdBy:actorId,updatedBy:actorId}});
 await prisma.singleApp.create({data:{id:app,appGroupId:group,name:'api',image,cpu:'0.1',memoryBytes:33554432n,command:[],createdBy:actorId,updatedBy:actorId}});
 const draft=await apps.getDeployableDraft(tenant,group);
 const snapshot=JSON.stringify(apps.buildStackConfigSnapshot(draft));
 if(prior)await prisma.appGroupDeployment.create({data:{id:target,appGroupId:group,version:1,status:'Succeeded',phase:'Completed',sourceDraftRevision:1,correlationId:uid(n+500),createdBy:actorId,completedAt:new Date(),stackConfig:snapshot}});
 await prisma.appGroupDeployment.create({data:{id,appGroupId:group,version,status:phase==='Validating'?'Pending':'Deploying',phase,sourceDraftRevision:2,correlationId,createdBy:actorId,stackConfig:snapshot,leaseOwner:opStatus==='Pending'?null:'old-worker',leaseExpiresAt:opStatus==='Pending'?null:expiry}});
 await prisma.operation.create({data:{id,type:'APP_GROUP_DEPLOY',tenantId:tenant,resourceType:'AppGroupDeployment',resourceId:id,status:opStatus,phase,createdBy:actorId,createdByEmail:actor.email,createdByDisplayName:actor.displayName,input:{deploymentId:id,appGroupId:group,version,correlationId},attempt:opStatus==='Pending'?0:1,maxAttempts:1,leaseOwner:opStatus==='Pending'?null:'old-worker',leaseExpiresAt:opStatus==='Pending'?null:expiry,startedAt:new Date(Date.now()-31*60000)}});
 return {id,group,version,phase,snapshot};
}
async function authorize(f,key){
 await assert.rejects(ops.reconcileRollback(other,f.id,key,actor),/not found/i);
 await assert.rejects(ops.retry(tenant,f.id),/OperationNotRetryable/);
 const [one,two]=await Promise.all([ops.reconcileRollback(tenant,f.id,key,actor),ops.reconcileRollback(tenant,f.id,key,actor)]);
 assert.equal(one.status,'RollingBack');assert.equal(two.status,'RollingBack');
 assert.equal(one.input.rollbackReconciliation.sourcePhase,f.phase);
 assert.equal(await prisma.operationEvent.count({where:{operationId:f.id,event:'RollbackReconciliationRequested',details:{path:['key'],equals:key}}}),1);
 assert.equal((await state(f))[1].status,'RollingBack');
}
(async()=>{
 await prisma.tenant.createMany({data:[{id:tenant,name:'rp539-ordinary-orphan',displayName:'Fixture',contactEmail:actor.email},{id:other,name:'rp539-other',displayName:'Other',contactEmail:actor.email}]});
 // Real worker final attempt and real execution advisory-lock error;
 // the executor wrapper selects the ordinary apply phase deterministically.
 const aged=await fixture(1,'ApplyingStack',true,'Pending');
 current=aged;
 let signal,unlock;
 const ready=new Promise(r=>signal=r),release=new Promise(r=>unlock=r);
 const holder=prisma.$transaction(async tx=>{
  const key='resourceportal:deployment-runtime:'+aged.group;
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key},0)) IS NULL`;
  signal();await release;
 },{timeout:10000});
 await ready;
 const ordinary=new OperationsWorkerService(repo,{resolve:()=>({
  execute:async op=>{
   await recovery.claimDeploymentById(op.id,{workerId:op.leaseOwner,leaseSeconds:60},op);
   return execution.applyDeploymentArtifactWithRegistryAuth(aged.snapshot,{stackName:'rp_'+aged.group.replaceAll('-','_'),renderedStack:'fixture',artifactSha256:'fixture',appGroupId:aged.group,beforeApply:()=>execution.assertLiveExecutionLease(op.id,op.leaseOwner)});
  }
 })});
 try{
  const result=await ordinary.processNext('aged-worker',60);
  assert.equal(result.status,'Failed');assert.equal(result.errorCode,'DeploymentRuntimeBusy');assert.equal(result.attempt,1);
  assert.equal((await state(aged))[1].status,'Deploying');
  await assert.rejects(ops.reconcileRollback(tenant,aged.id,'still-live',actor),/DeploymentLeaseActive/);
 }finally{unlock();await holder}
 // Expiry is injected in fixture only, not a production repair.
 await prisma.appGroupDeployment.update({where:{id:aged.id},data:{leaseExpiresAt:new Date(0)}});
 await authorize(aged,'aged-recovery');
 assert.equal((await worker.processNext('protected-worker',60)).status,'RolledBack');
 assert.equal((await state(aged))[1].status,'RolledBack');
 console.log('PASS actual aged ordinary runtime contention, lease denial, authorized recovery and atomic rollback');
 const recovered=[aged];
 for(const [index,phase] of ['Validating','PreparingArtifacts','GeneratingStack','WaitingForRollout','Cleanup'].entries()){
  const f=await fixture(index+2,phase);current=f;
  assert.equal((await repo.failExhaustedOperations())[0].id,f.id);
  await authorize(f,'ordinary-'+index);
  assert.equal((await worker.processNext('protected-worker',60)).status,'RolledBack');
  assert.equal((await state(f))[1].status,'RolledBack');
  recovered.push(f);
 }
 console.log('PASS expired ordinary operations across five other active phases recover without stack replay');
 const first=await fixture(8,'ApplyingStack',false);current=first;
 assert.equal((await repo.failExhaustedOperations())[0].id,first.id);
 await authorize(first,'first-absent');
 absent=false;
 let result=await worker.processNext('protected-worker',60);
 assert.equal(result.status,'Failed');assert.equal(result.errorCode,'OrphanRuntimeAbsenceUnverified');
 assert.equal((await state(first))[1].status,'RollingBack');
 absent=true;
 await ops.reconcileRollback(tenant,first.id,'first-absent-verified',actor);
 result=await worker.processNext('protected-worker',60);
 assert.equal(result.status,'Failed');assert.equal(result.errorCode,'OrphanRuntimeAbsentVerified');assert.equal(result.result.runtimeAbsentVerified,true);
 let [o,d,g]=await state(first);
 assert.equal(d.status,'Failed');assert.equal(g.currentDeploymentVersion,null);
 const capacity=new CapacityPreflightService();
 // Compare the actual strict occupied-capacity computation with and
 // without the exact proof. Other groups contribute identical baseline demand.
 const before=await prisma.$transaction(tx=>capacity.occupiedCapacity(tx,first.group));
 await prisma.operation.update({where:{id:first.id},data:{result:{runtimeAbsentVerified:false}}});
 const without=await prisma.$transaction(tx=>capacity.occupiedCapacity(tx,first.group));
 assert.equal(before.success,true);assert.equal(without.success,true);
 assert.equal(without.occupied.cpuNano-before.occupied.cpuNano,100000000n);
 assert.equal(without.occupied.memoryBytes-before.occupied.memoryBytes,33554432n);
 await prisma.operation.update({where:{id:first.id},data:{result:o.result}});
 console.log('PASS first deployment retains active state if runtime exists; verified absence closes Failed and exact proof credits CPU/RAM');
 // No runtime mutation: verify actual AppGroupsService can enqueue subsequent work.
 for(const f of [...recovered,first]){
  const next=await apps.deployAppGroup(tenant,f.group,{force:true},'subsequent-'+f.id,actor);
  assert.equal(next.status,'Pending');assert.equal(next.version,f.version+1);
 }
 assert.equal(applyCalls,0);
 console.log('PASS subsequent deployment accepted through real AppGroupsService for every reconciled group; zero apply calls');
 // Real PostgreSQL lease loss during simulated network inspection.
 const fence=await fixture(9,'ApplyingStack',true,'Pending');
 await prisma.operation.update({where:{id:fence.id},data:{status:'Running',leaseOwner:'fixture-owner',leaseExpiresAt:new Date(Date.now()+60000)}});
 await prisma.appGroupDeployment.update({where:{id:fence.id},data:{leaseOwner:'fixture-owner',leaseExpiresAt:new Date(Date.now()+60000)}});
 let mutations=0;
 const network=new StackRuntimeService({get:()=>undefined});
 network.runDocker=async args=>{
  if(args[1]==='inspect'){await prisma.operation.update({where:{id:fence.id},data:{leaseExpiresAt:new Date(0)}});return {exitCode:1,stdout:'',stderr:'network not found',command:'inspect'};}
  mutations++;return {exitCode:0,stdout:'',stderr:'',command:'mutation'};
 };
 await assert.rejects(network.reconcileAppGroupNetwork({networkName:'rp-appgroup-fixture',traefikRequired:true},()=>execution.assertLiveExecutionLease(fence.id,'fixture-owner')),e=>e.code==='DeploymentLeaseLost');
 assert.equal(mutations,0);
 console.log('PASS real dual lease lost during simulated network inspect denies create');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>prisma.$disconnect());
