const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
// Manual isolated VM108 fixture only. Never run against a deployment DB.
const database = new URL(process.env.DATABASE_URL || 'postgresql://invalid/invalid');
assert.equal(process.env.RP539_SANDBOX_FIXTURE, 'isolated-vm108');
assert.equal(database.hostname, 'rp539-db-live');
assert.match(database.pathname, /^\/rp539v[0-9]+$/);
assert.equal(execFileSync('docker', ['node', 'ls', '--format', '{{.Hostname}}|{{.Status}}'], {encoding:'utf8'}).trim(), 'rp-sandbox|Ready');
const root='/work/packages/resourceportal-api/dist/src';
const {PrismaService}=require(root+'/prisma/prisma.service');
const {ConfigService}=require('/work/node_modules/@nestjs/config');
const {OperationsRepository}=require(root+'/operations/operations.repository');
const {OperationsService}=require(root+'/operations/operations.service');
const {OperationsWorkerService}=require(root+'/operations/operations-worker.service');
const {DeploymentOperationExecutor}=require(root+'/operations/executors/deployment-operation.executor');
const {DeploymentRecoveryService}=require(root+'/internal/deployment-recovery.service');
const {DeploymentExecutionService}=require(root+'/internal/deployment-execution.service');
const {DeploymentAuditService}=require(root+'/internal/deployment-audit.service');
const {StackRuntimeService}=require(root+'/internal/stack-runtime.service');
const {StackRolloutService}=require(root+'/internal/stack-rollout.service');
const prisma=new PrismaService();
const config=new ConfigService({});
const repo=new OperationsRepository(prisma);
const ops=new OperationsService(repo);
const execution=new DeploymentExecutionService(prisma);
const recovery=new DeploymentRecoveryService(prisma,execution,new StackRolloutService(config),new StackRuntimeService(config));
const executor=new DeploymentOperationExecutor(recovery,execution,new DeploymentAuditService(prisma));
const worker=new OperationsWorkerService(repo,{resolve:()=>executor});
const uuid=n=>'53900000-0000-4000-8000-'+n.toString().padStart(12,'0');
const id=uuid(1),targetId=uuid(2),tenantId=uuid(3),otherTenant=uuid(4),actorId=uuid(5),groupId=uuid(10),appId=uuid(11),correlationId=uuid(12);
const actor={id:actorId,email:'fixture@example.invalid',displayName:'Fixture',status:'Active'};
const name='rp_'+groupId.replaceAll('-','_')+'_web';
const state=()=>Promise.all([prisma.operation.findUniqueOrThrow({where:{id}}),prisma.appGroupDeployment.findUniqueOrThrow({where:{id}})]);
let snapshot;
const docker=(...args)=>execFileSync('docker',args,{encoding:'utf8'}).trim();
(async()=>{
 await prisma.tenant.createMany({data:[{id:tenantId,name:'rp539-test',displayName:'RP539',contactEmail:actor.email},{id:otherTenant,name:'rp539-other',displayName:'Other',contactEmail:actor.email}]});
 await prisma.appGroup.create({data:{id:groupId,tenantId,name:'recovery-test',runtimeState:'Running',currentDeploymentVersion:145,hasPendingChanges:true,createdBy:actorId,updatedBy:actorId}});
 await prisma.singleApp.create({data:{id:appId,appGroupId:groupId,name:'web',image:'alpine:3.21',cpu:'0.1',memoryBytes:33554432n,command:[],createdBy:actorId,updatedBy:actorId}});
 const {AppGroupsService}=require(root+'/app-groups/app-groups.service');
 const {EncryptionService}=require(root+'/security/encryption.service');
 const encryption=new EncryptionService(config);
 const apps=new AppGroupsService(prisma,undefined,encryption);
 const draft=await apps.getDeployableDraft(tenantId,groupId);
 const base=apps.buildStackConfigSnapshot(draft);
 snapshot=image=>JSON.stringify({...base,singleApps:base.singleApps.map(app=>({...app,image,command:['sh','-c','sleep 3600']}))});
 // Capture the immutable image at fixture creation, before modelling the incident.
 const historicalImage=docker('service','inspect',name,'--format','{{.Spec.TaskTemplate.ContainerSpec.Image}}');
 assert.match(historicalImage,/^alpine:3\.20@sha256:[a-f0-9]{64}$/);
 await prisma.appGroupDeployment.create({data:{id:targetId,appGroupId:groupId,version:145,status:'Succeeded',phase:'Completed',stackConfig:snapshot(historicalImage),sourceDraftRevision:1,correlationId:uuid(13),createdBy:actorId,completedAt:new Date()}});
 await prisma.appGroupDeployment.create({data:{id,appGroupId:groupId,version:146,status:'RollingBack',phase:'RollingBack',stackConfig:snapshot('alpine:3.21'),sourceDraftRevision:2,correlationId,rollbackTargetVersion:145,createdBy:actorId,leaseOwner:'old-worker',leaseExpiresAt:new Date(Date.now()+60000),errorCode:'RolloutFailed'}});
 await prisma.operation.create({data:{id,type:'APP_GROUP_DEPLOY',tenantId,resourceType:'AppGroupDeployment',resourceId:id,status:'Running',phase:'RollingBack',createdBy:actorId,createdByEmail:actor.email,createdByDisplayName:actor.displayName,input:{deploymentId:id,appGroupId:groupId,version:146,rollbackTargetVersion:null,correlationId},idempotencyKey:'deployment:'+id,attempt:1,maxAttempts:1,leaseOwner:'old-worker',leaseExpiresAt:new Date(Date.now()-10000)}});
 assert.equal((await repo.failExhaustedOperations()).length,0);
 assert.deepEqual((await state()).map(x=>x.status),['Running','RollingBack']);
 await assert.rejects(ops.reconcileRollback(otherTenant,id,'foreign',actor),/not found/i);
 await assert.rejects(ops.reconcileRollback(tenantId,id,'active',actor),/DeploymentLeaseActive/);
 assert.equal(await repo.heartbeat(id,'old-worker',300),null);
 assert.equal(await repo.markSucceeded(id,'old-worker',{},id,'RolledBack'),null);
 console.log('PASS tenant isolation, active lease denied, stale heartbeat/finalization refused');
 // Fault fixture only: model time passing beyond the prior worker lease.
 await prisma.appGroupDeployment.update({where:{id},data:{leaseExpiresAt:new Date(Date.now()-10000)}});
 const exhausted=await repo.failExhaustedOperations(); assert.equal(exhausted[0].errorCode,'OperationAttemptsExhausted');
 assert.deepEqual((await state()).map(x=>x.status),['Failed','RollingBack']); console.log('PASS real repository exhaustion reproduced only after mirrored lease expiry');
 await assert.rejects(ops.retry(tenantId,id),/OperationNotRetryable/);
 const concurrent=await Promise.all([ops.reconcileRollback(tenantId,id,'attempt-one',actor),ops.reconcileRollback(tenantId,id,'attempt-one',actor)]);
 assert.equal(concurrent[0].status,'RollingBack'); assert.equal(concurrent[1].status,'RollingBack');
 assert.equal(await prisma.operationEvent.count({where:{operationId:id,event:'RollbackReconciliationRequested'}}),1);
 console.log('PASS exact-ID idempotent concurrent request; generic retry blocked');
 await worker.processNext('fixture-worker',120);
 let [o,d]=await state(); assert.equal(o.status,'Failed'); assert.equal(d.status,'RollingBack');
 assert.match(o.errorCode,/ServiceResourceMismatch/); console.log('PASS wrong RAM limit at 1/1 blocked: '+o.errorCode);
 const same=await ops.reconcileRollback(tenantId,id,'attempt-one',actor); assert.equal(same.status,'Failed');
 // Fix fixture runtime externally to model already-applied rollback with full correct spec.
 docker('service','update','--detach=false','--limit-memory','32M',name);
 const serviceBefore=docker('service','inspect',name,'--format','{{.Version.Index}}|{{.Spec.TaskTemplate.ContainerSpec.Image}}');
 // Two distinct recovery keys may not queue two concurrent attempts.
 const distinct=await Promise.allSettled([ops.reconcileRollback(tenantId,id,'busy-a',actor),ops.reconcileRollback(tenantId,id,'busy-b',actor)]);
 assert.equal(distinct.filter(x=>x.status==='fulfilled').length,1);
 assert.equal(distinct.filter(x=>x.status==='rejected').length,1);
 let signal, unlock;
 const locked=new Promise(resolve=>signal=resolve);
 const release=new Promise(resolve=>unlock=resolve);
 const holder=prisma.$transaction(async tx=>{
  const key='resourceportal:deployment-runtime:'+groupId;
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0)) IS NULL`;
  signal(); await release;
 },{timeout:60000});
 await locked;
 try {
  await worker.processNext('fixture-worker',120);
  const [busyOp,busyDeployment]=await state();
  assert.equal(busyOp.status,'RollingBack'); assert.equal(busyOp.errorCode,'DeploymentRuntimeBusy');
  assert.equal(busyOp.attempt,busyOp.maxAttempts-1); assert.equal(busyOp.leaseOwner,null);
  assert.equal(busyDeployment.status,'RollingBack');
  assert.equal(docker('service','inspect',name,'--format','{{.Version.Index}}|{{.Spec.TaskTemplate.ContainerSpec.Image}}'),serviceBefore);
  console.log('PASS distinct concurrent keys serialize; busy mutation fence fails closed without changing runtime');
 } finally { unlock(); await holder; }

 // The same protected request is reclaimable after the contention backoff.
 await prisma.operation.update({where:{id},data:{nextAttemptAt:new Date(0)}});
 await worker.processNext('fixture-worker',120);
 [o,d]=await state();
 console.log('RESULT '+JSON.stringify({operation:o.status,deployment:d.status,errorCode:o.errorCode,errorMessage:o.errorMessage}));
 assert.equal(o.status,'RolledBack'); assert.equal(d.status,'RolledBack');
 assert.equal(d.leaseOwner,null); assert.equal(o.leaseOwner,null);
 assert.equal(d.rollbackTargetVersion,145);
 const group=await prisma.appGroup.findUniqueOrThrow({where:{id:groupId}});
 assert.equal(group.currentDeploymentVersion,145); assert.equal(group.hasPendingChanges,true);
 assert.equal(docker('service','inspect',name,'--format','{{.Version.Index}}|{{.Spec.TaskTemplate.ContainerSpec.Image}}'),serviceBefore);
 assert.equal(await prisma.appGroupDeployment.count({where:{appGroupId:groupId,status:{in:['Pending','Deploying','RollingBack']}}}),0);
 assert.equal(await prisma.operationEvent.count({where:{operationId:id,event:'RollbackReconciliationCompleted'}}),1);
 assert.equal(await prisma.auditLogEntry.count({where:{correlationId,action:'appgroup.rollback.reconciliation.completed'}}),1);
 console.log('PASS actual Swarm + PostgreSQL atomic reconciliation; no service update; group unblocked; audit present');
 // Use the real deploy API service and worker after recovery, not manual status edits.
 const {CapacityDeploymentAdmissionService}=require(root+'/capacity/capacity-deployment-admission.service');
 const {CapacityPreflightService}=require(root+'/capacity/capacity-preflight.service');
 const {StackApplyService}=require(root+'/internal/stack-apply.service');
 const {StackConfigProvisionerService}=require(root+'/internal/stack-config-provisioner.service');
 const {StackRegistryAuthService}=require(root+'/internal/stack-registry-auth.service');
 const {StackSecretProvisionerService}=require(root+'/internal/stack-secret-provisioner.service');
 const {StackVolumeProvisionerService}=require(root+'/internal/stack-volume-provisioner.service');
 const nodeId=docker('node','ls','-q').split('\n')[0];
 await prisma.swarmCluster.create({data:{id:'00000000-0000-0000-0000-000000000013',dockerClusterId:'rp539-v3-fixture',health:'Healthy',managerCount:1,nodeCount:1,lastSyncedAt:new Date()}});
 await prisma.remoteLocation.create({data:{swarmNodeId:nodeId,hostname:'rp539-fixture',role:'manager',status:'Ready',availability:'Active',health:'Healthy',cpuNano:2000000000n,availableCpuNano:2000000000n,memoryBytes:1073741824n,availableMemoryBytes:1073741824n,lastSeenAt:new Date()}});
 await prisma.singleApp.update({where:{id:appId},data:{image:'alpine:3.20',command:['sh','-c','sleep 3600'],memoryBytes:50331648n}});
 const deploy=await apps.deployAppGroup(tenantId,groupId,{force:true},'after-recovery',actor);
 assert.equal(deploy.version,147); assert.equal(deploy.status,'Pending');
 const runtime=new StackRuntimeService(config);
 const run=new DeploymentExecutionService(prisma,new CapacityDeploymentAdmissionService(prisma,new CapacityPreflightService()),new StackApplyService(config,runtime),new StackConfigProvisionerService(config),new StackRegistryAuthService(config),new StackRolloutService(config),new StackSecretProvisionerService(config),new StackVolumeProvisionerService(config),encryption,undefined,config);
 const rec=new DeploymentRecoveryService(prisma,run,new StackRolloutService(config),runtime);
 const nextWorker=new OperationsWorkerService(repo,{resolve:()=>new DeploymentOperationExecutor(rec,run,new DeploymentAuditService(prisma))});
 await nextWorker.processNext('fixture-deploy-worker',120);
 const next=await prisma.appGroupDeployment.findUniqueOrThrow({where:{id:deploy.id}});
 const nextOp=await prisma.operation.findUniqueOrThrow({where:{id:deploy.id}});
 console.log('NEXT DEPLOY '+JSON.stringify({status:next.status,operation:nextOp.status,errorCode:next.errorCode,errorMessage:next.errorMessage}));
 assert.equal(next.status,'Succeeded'); assert.equal(nextOp.status,'Succeeded');
 assert.equal((await prisma.appGroup.findUniqueOrThrow({where:{id:groupId}})).currentDeploymentVersion,147);
 assert.equal(docker('service','inspect',name,'--format','{{.Spec.TaskTemplate.Resources.Limits.MemoryBytes}}'),'50331648');
 console.log('PASS subsequent real deployment v147 through ordinary API service, admission, worker and Swarm apply');

 // Additional P2 fault fixtures: real database and OperationsWorkerService,
 // with deterministic injected runtime/inspection errors, not Swarm mutations.
 const retryGroup=uuid(30), retryId=uuid(31);
 await prisma.appGroup.create({data:{id:retryGroup,tenantId,name:'retry-test',runtimeState:'Running',createdBy:actorId,updatedBy:actorId}});
 await prisma.appGroupDeployment.create({data:{id:retryId,appGroupId:retryGroup,version:1,status:'Deploying',phase:'ApplyingStack',sourceDraftRevision:1,correlationId:uuid(32),createdBy:actorId,leaseOwner:null,leaseExpiresAt:new Date(0)}});
 await prisma.operation.create({data:{id:retryId,type:'APP_GROUP_DEPLOY',tenantId,resourceType:'AppGroupDeployment',resourceId:retryId,status:'Running',phase:'ApplyingStack',createdBy:actorId,createdByEmail:actor.email,createdByDisplayName:actor.displayName,input:{},attempt:3,maxAttempts:5,leaseOwner:'recovery-owner',leaseExpiresAt:new Date(Date.now()+120000)}});
 const deferred=await repo.scheduleRetry(retryId,'recovery-owner',new Date(Date.now()+15000),'DeploymentRecoveryDeferred','inspection unavailable');
 assert.equal(deferred.status,'Pending'); assert.equal(deferred.attempt,3);
 assert.equal((await prisma.appGroupDeployment.findUniqueOrThrow({where:{id:retryId}})).leaseOwner,null);

 // A foreign lease must not be cleared or accepted as a released lease.
 await prisma.operation.update({where:{id:retryId},data:{status:'Running',leaseOwner:'recovery-owner',leaseExpiresAt:new Date(Date.now()+120000)}});
 await prisma.appGroupDeployment.update({where:{id:retryId},data:{leaseOwner:'foreign-owner',leaseExpiresAt:new Date(Date.now()+120000)}});
 assert.equal(await repo.scheduleRetry(retryId,'recovery-owner',new Date(),'DeploymentRecoveryDeferred','inspection unavailable'),null);
 assert.equal((await prisma.appGroupDeployment.findUniqueOrThrow({where:{id:retryId}})).leaseOwner,'foreign-owner');

 // Model expiry and queue the last budget slot. Inject contention AFTER claim.
 await prisma.appGroupDeployment.update({where:{id:retryId},data:{leaseOwner:null,leaseExpiresAt:new Date(0)}});
 await prisma.operation.update({where:{id:retryId},data:{status:'Pending',attempt:4,leaseOwner:null,leaseExpiresAt:null,nextAttemptAt:new Date(0)}});
 const contentionWorker=new OperationsWorkerService(repo,{resolve:()=>({execute:async operation=>{
   assert.equal(operation.id,retryId); assert.equal(operation.attempt,5);
   await prisma.appGroupDeployment.update({where:{id:retryId},data:{leaseOwner:operation.leaseOwner,leaseExpiresAt:operation.leaseExpiresAt}});
   throw Object.assign(new Error('runtime lock busy'),{code:'DeploymentRuntimeBusy',retryable:true});
 }})});
 const refunded=await contentionWorker.processNext('fixture-contention-worker',120);
 assert.equal(refunded.status,'Pending'); assert.equal(refunded.attempt,4);
 assert.equal((await prisma.appGroupDeployment.findUniqueOrThrow({where:{id:retryId}})).leaseOwner,null);
 await prisma.operation.update({where:{id:retryId},data:{nextAttemptAt:new Date(0)}});
 const reclaimed=await repo.claimNext('fixture-next-worker',120);
 assert.equal(reclaimed.id,retryId); assert.equal(reclaimed.attempt,5); assert.equal(reclaimed.status,'Running');
 console.log('PASS P2 released recovery lease accepted, foreign owner preserved, final contention attempt refunded and reclaimable');

})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>prisma.$disconnect());
