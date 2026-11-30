const assert = require('node:assert/strict');
assert.equal(process.env.RP539_SANDBOX_FIXTURE,'isolated-vm108');
const database=new URL(process.env.DATABASE_URL);
assert.equal(database.hostname,'rp539-db-live');
assert.match(database.pathname,/^\/rp539v[0-9]+$/);
const {PrismaClient,Prisma}=require('@prisma/client');
const root='/work/packages/resourceportal-api/dist/src';
const {OperationsRepository}=require(root+'/operations/operations.repository.js');
const {OperationsWorkerService}=require(root+'/operations/operations-worker.service.js');
const {DeploymentOperationExecutor}=require(root+'/operations/executors/deployment-operation.executor.js');
const {DeploymentRecoveryService}=require(root+'/internal/deployment-recovery.service.js');
const prisma=new PrismaClient();
const repo=new OperationsRepository(prisma);
const uid=n=>'90100000-0000-4000-8000-'+String(n).padStart(12,'0');
const actorId=uid(90), tenant=uid(91), group=uid(92), app=uid(93), target=uid(94), id=uid(95), correlationId=uid(96);
const actor={id:actorId,displayName:'Fixture',email:'fixture@example.test',status:'Active'};
const historicalImage='registry.example.test/api:stable@sha256:'+'a'.repeat(64);
const stackConfig=image=>JSON.stringify({appGroup:{id:group,tenantId:tenant,runtimeState:'Running'},singleApps:[{id:app,name:'api',image,desiredReplicas:1,runtimeState:'Running',resources:{cpu:'0.1',memoryBytes:'33554432',gpu:0}}]});
const name='rp_'+group.replaceAll('-','_')+'_api';
let observedImage=historicalImage;
let applyCalls=0;
const execution={verifyRollbackArtifactOwnership:async()=>true,applyDeploymentArtifactWithRegistryAuth:async()=>{applyCalls++;throw new Error('must never apply');}};
const recovery=new DeploymentRecoveryService(prisma,execution,{verifyStackTaskCensus:async()=>({success:true})},{inspectStackServices:async()=>[{name,image:observedImage,desiredReplicas:1,runningReplicas:1}]});
const executor=new DeploymentOperationExecutor(recovery,execution,{recordOutcome:async()=>{}});
const worker=new OperationsWorkerService(repo,{resolve:()=>executor});
const state=()=>prisma.operation.findUniqueOrThrow({where:{id}});
// Exact legacy b575c2a claim eligibility and update, with fixed test parameters.
// Executing the legacy selection is important: testing the new predicate alone
// cannot establish downgrade isolation.
const legacyClaim=()=>prisma.$queryRaw(Prisma.sql`
 WITH candidate AS (
  SELECT "id" FROM "Operation" WHERE "attempt" < "maxAttempts"
   AND (("status" = 'Pending'::"OperationStatus" AND "nextAttemptAt" <= NOW())
    OR ("status" = 'Running'::"OperationStatus" AND "leaseExpiresAt" IS NOT NULL AND "leaseExpiresAt" <= NOW()))
   ORDER BY "nextAttemptAt" ASC, "createdAt" ASC FOR UPDATE SKIP LOCKED LIMIT 1
 )
 UPDATE "Operation" AS operation SET "status"='Running'::"OperationStatus",
 "attempt"=operation."attempt"+1,"leaseOwner"=${'legacy-worker'},
 "leaseExpiresAt"=NOW()+(${300}*INTERVAL '1 second'),"heartbeatAt"=NOW(),
 "startedAt"=COALESCE(operation."startedAt",NOW()),"completedAt"=NULL
 FROM candidate WHERE operation."id"=candidate."id" RETURNING operation.*
`);
(async()=>{
 await prisma.tenant.create({data:{id:tenant,name:'rp539-protocol',displayName:'Fixture',contactEmail:actor.email}});
 await prisma.appGroup.create({data:{id:group,tenantId:tenant,name:'protocol',runtimeState:'Running',currentDeploymentVersion:1,hasPendingChanges:true,createdBy:actorId,updatedBy:actorId}});
 await prisma.singleApp.create({data:{id:app,appGroupId:group,name:'api',image:historicalImage,cpu:'0.1',memoryBytes:33554432n,command:[],createdBy:actorId,updatedBy:actorId}});
 await prisma.appGroupDeployment.create({data:{id:target,appGroupId:group,version:1,status:'Succeeded',phase:'Completed',sourceDraftRevision:1,correlationId:uid(97),createdBy:actorId,completedAt:new Date(),stackConfig:stackConfig(historicalImage)}});
 await prisma.appGroupDeployment.create({data:{id,appGroupId:group,version:2,status:'RollingBack',phase:'RollingBack',sourceDraftRevision:2,correlationId,createdBy:actorId,rollbackTargetVersion:1,stackConfig:stackConfig(historicalImage)}});
 await prisma.operation.create({data:{id,type:'APP_GROUP_DEPLOY',tenantId:tenant,resourceType:'AppGroupDeployment',resourceId:id,status:'Failed',phase:'RollingBack',createdBy:actorId,createdByEmail:actor.email,createdByDisplayName:actor.displayName,input:{deploymentId:id,appGroupId:group,version:2,correlationId},attempt:1,maxAttempts:1,startedAt:new Date(Date.now()-86400000)}});
 const queued=await repo.requestRollbackReconciliation(tenant,id,'fixture-recovery',actor);
 assert.equal(queued.operation.status,'RollingBack');
 assert.equal(queued.operation.input.rollbackReconciliation.protocol,'inspection-v1');
 assert.equal((await legacyClaim()).length,0,'legacy worker must not claim protected queue');
 // A real claim followed by simulated expiry tests the old worker's
 // expired-Running path, not merely an unclaimed queue entry.
 const crashed=await repo.claimNext('new-crash-worker',60);
 assert.equal(crashed.status,'RollingBack');assert.equal(crashed.attempt,2);
 await prisma.operation.update({where:{id},data:{leaseExpiresAt:new Date(0)}});
 assert.equal((await legacyClaim()).length,0);
 const oldExhaustion=await prisma.$queryRaw`
  UPDATE "Operation" SET status='Failed'::"OperationStatus"
  WHERE "attempt">="maxAttempts"
   AND ((status='Pending'::"OperationStatus" AND "nextAttemptAt"<=NOW())
     OR (status='Running'::"OperationStatus" AND "leaseExpiresAt" IS NOT NULL AND "leaseExpiresAt"<=NOW()))
  RETURNING id`;
 assert.equal(oldExhaustion.length,0);
 const exhausted=await repo.failExhaustedOperations();
 assert.equal(exhausted[0].id,id);assert.equal(exhausted[0].status,'Failed');
 await repo.requestRollbackReconciliation(tenant,id,'fixture-recovery-two',actor);
 const original=await state();
 let ready,release;
 const locked=new Promise(r=>ready=r), unlock=new Promise(r=>release=r);
 const holder=prisma.$transaction(async tx=>{
  const key='resourceportal:deployment-runtime:'+group;
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key},0)) IS NULL`;
  ready();await unlock;
 },{timeout:10000});
 await locked;
 try {
  const pending=await worker.processNext('new-worker',60);
  assert.equal(pending.status,'RollingBack');assert.equal(pending.attempt,original.attempt);
  assert.equal(pending.errorCode,'DeploymentRuntimeBusy');assert.equal(pending.leaseOwner,null);
  assert.equal((await prisma.appGroupDeployment.findUniqueOrThrow({where:{id}})).leaseOwner,null);
  await prisma.operation.update({where:{id},data:{nextAttemptAt:new Date(0)}});
  assert.equal((await legacyClaim()).length,0);
 }finally{release();await holder}
 // Reclaim the exact same request after release of the actual runtime lock.
 const result=await worker.processNext('new-worker',60);
 assert.equal(result.status,'RolledBack');
 assert.equal((await state()).status,'RolledBack');
 assert.equal((await state()).input.rollbackReconciliation.key,'fixture-recovery-two');
 assert.equal((await prisma.appGroupDeployment.findUniqueOrThrow({where:{id}})).status,'RolledBack');
 assert.equal(applyCalls,0);
 assert.equal(await prisma.auditLogEntry.count({where:{correlationId,action:'appgroup.rollback.reconciliation.completed'}}),1);
 console.log('PASS legacy claim denied queued/retry/expired; actual inspection executor refunds final busy claim, new protocol completes atomically, zero apply calls');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>prisma.$disconnect());
