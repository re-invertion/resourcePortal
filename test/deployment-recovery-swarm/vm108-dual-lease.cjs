const assert = require('node:assert/strict');
assert.equal(process.env.RP539_SANDBOX_FIXTURE,'isolated-vm108');
const database=new URL(process.env.DATABASE_URL);
assert.equal(database.hostname,'rp539-db-live');
assert.match(database.pathname,/^\/rp539v[0-9]+$/);
const {PrismaClient}=require('@prisma/client');
const root='/work/packages/resourceportal-api/dist/src';
const {DeploymentExecutionService}=require(root+'/internal/deployment-execution.service.js');
const {StackConfigProvisionerService}=require(root+'/internal/stack-config-provisioner.service.js');
const {ConfigService}=require('@nestjs/config');
const prisma=new PrismaClient();
const uid=n=>'90300000-0000-4000-8000-'+String(n).padStart(12,'0');
const actor=uid(90),tenant=uid(91),owner='fixture-worker';
let observation=async()=>({success:true,message:'fixture runtime converged',details:'simulated census'});
const service=new DeploymentExecutionService(prisma,undefined,undefined,undefined,undefined,{waitForRollout:()=>observation()},undefined,undefined,undefined,undefined);
async function fixture(n,rollback=false){
 const group=uid(n+100),app=uid(n+200),id=uid(n),target=uid(n+300),correlationId=uid(n+400);
 const expiry=new Date(Date.now()+120000);
 const snapshot=JSON.stringify({appGroup:{id:group,tenantId:tenant,name:'fixture',runtimeState:'Running',runtimeDraftRevision:2},singleApps:[{id:app,name:'api',image:'alpine:3.20',desiredReplicas:1,runtimeState:'Running',resources:{gpu:0,cpu:'0.1',memoryBytes:'33554432'},healthCheck:{}}]});
 await prisma.appGroup.create({data:{id:group,tenantId:tenant,name:'fixture-'+n,runtimeState:'Running',runtimeDraftRevision:2,currentDeploymentVersion:1,hasPendingChanges:true,createdBy:actor,updatedBy:actor}});
 await prisma.singleApp.create({data:{id:app,appGroupId:group,name:'api',image:'alpine:3.20',cpu:'0.1',memoryBytes:33554432n,command:[],createdBy:actor,updatedBy:actor}});
 await prisma.appGroupDeployment.create({data:{id:target,appGroupId:group,version:1,status:'Succeeded',phase:'Completed',sourceDraftRevision:1,correlationId:uid(n+500),createdBy:actor,completedAt:new Date(),stackConfig:snapshot}});
 await prisma.appGroupDeployment.create({data:{id,appGroupId:group,version:2,status:'Deploying',phase:'WaitingForRollout',sourceDraftRevision:2,correlationId,createdBy:actor,rollbackTargetVersion:rollback?1:null,stackConfig:snapshot,leaseOwner:owner,leaseExpiresAt:expiry}});
 await prisma.operation.create({data:{id,type:rollback?'APP_GROUP_ROLLBACK':'APP_GROUP_DEPLOY',tenantId:tenant,resourceType:'AppGroupDeployment',resourceId:id,status:'Running',phase:'WaitingForRollout',createdBy:actor,createdByEmail:'fixture@example.test',createdByDisplayName:'Fixture',input:{deploymentId:id,appGroupId:group,version:2,correlationId},attempt:1,maxAttempts:5,leaseOwner:owner,leaseExpiresAt:expiry,startedAt:new Date()}});
 return {id,group,expiry};
}
const state=async f=>Promise.all([prisma.operation.findUniqueOrThrow({where:{id:f.id}}),prisma.appGroupDeployment.findUniqueOrThrow({where:{id:f.id}}),prisma.appGroup.findUniqueOrThrow({where:{id:f.group}})]);
async function expireOperation(f){await prisma.operation.update({where:{id:f.id},data:{leaseExpiresAt:new Date(0)}})}
(async()=>{
 await prisma.tenant.create({data:{id:tenant,name:'rp539-dual-lease',displayName:'Fixture',contactEmail:'fixture@example.test'}});
 const stale=await fixture(1);
 observation=async()=>{await expireOperation(stale);return {success:true,message:'fixture converged',details:'simulated'}};
 await assert.rejects(service.waitForRollout(stale.id,owner),e=>e.code==='DeploymentLeaseLost');
 let [o,d,g]=await state(stale);
 assert.equal(o.status,'Running');assert.equal(d.status,'Deploying');assert.equal(g.currentDeploymentVersion,1);
 assert.equal(await prisma.operationEvent.count({where:{operationId:stale.id}}),0);
 await assert.rejects(service.heartbeatDeployment(stale.id,{workerId:owner,leaseSeconds:60}),e=>e.code==='DeploymentLeaseLost');
 assert.equal((await state(stale))[1].leaseExpiresAt.getTime(),stale.expiry.getTime());
 console.log('PASS expired Operation with live deployment rejects terminal transition and heartbeat, no success event');
 const normal=await fixture(2);
 observation=async()=>({success:true,message:'fixture converged',details:'simulated'});
 await service.heartbeatDeployment(normal.id,{workerId:owner,leaseSeconds:60});
 [o,d]=await state(normal);assert.equal(o.leaseExpiresAt.getTime(),d.leaseExpiresAt.getTime());
 await service.waitForRollout(normal.id,owner);
 [o,d,g]=await state(normal);assert.equal(o.status,'Succeeded');assert.equal(d.status,'Succeeded');assert.equal(g.currentDeploymentVersion,2);
 assert.equal(o.leaseOwner,null);assert.equal(d.leaseOwner,null);
 assert.equal(await prisma.operationEvent.count({where:{operationId:normal.id,event:'ExecutionSucceeded'}}),1);
 console.log('PASS real ordinary completion mirrors success and group version; dual heartbeat synchronized');
 const rollback=await fixture(3,true);
 await service.waitForRollout(rollback.id,owner);
 [o,d,g]=await state(rollback);assert.equal(o.status,'RolledBack');assert.equal(d.status,'RolledBack');assert.equal(g.currentDeploymentVersion,1);
 console.log('PASS real explicit rollback completes both mirrors');
 const failed=await fixture(4);
 await service.failDeployment(failed.id,{workerId:owner,errorCode:'FixtureFailure',errorMessage:'fixture'});
 [o,d]=await state(failed);assert.equal(o.status,'Failed');assert.equal(d.status,'Failed');assert.equal(o.errorCode,'FixtureFailure');
 console.log('PASS real failure terminalizes both mirrors');
 const injected=await fixture(5);
 // Isolated fixture only: inject a failure at the final OperationEvent insert
 // after deployment and Operation updates, proving real transaction rollback.
 await prisma.$executeRawUnsafe(`CREATE FUNCTION fixture_fail_operation_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."operationId" = '${injected.id}'::uuid THEN RAISE EXCEPTION 'fixture final event failure'; END IF; RETURN NEW; END $$`);
 await prisma.$executeRawUnsafe('CREATE TRIGGER fixture_fail_operation_event BEFORE INSERT ON "OperationEvent" FOR EACH ROW EXECUTE FUNCTION fixture_fail_operation_event()');
 await assert.rejects(service.waitForRollout(injected.id,owner));
 [o,d,g]=await state(injected);assert.equal(o.status,'Running');assert.equal(d.status,'Deploying');assert.equal(g.currentDeploymentVersion,1);
 assert.equal(await prisma.operationEvent.count({where:{operationId:injected.id}}),0);
 console.log('PASS injected final event failure rolled back both terminal writes and group version');
 const provision=await fixture(6);
 const configProvisioner=new StackConfigProvisionerService(new ConfigService({}));
 let mutations=0;
 configProvisioner.runDocker=async args=>{
   if(args[1]==='inspect'){await expireOperation(provision);return {exitCode:1,stdout:'',stderr:'fixture absent',command:'inspect'};}
   mutations++;return {exitCode:0,stdout:'',stderr:'',command:'create'};
 };
 await assert.rejects(configProvisioner.provisionConfigs([{dockerConfigName:'fixture',content:'fixture'}],()=>service.assertLiveExecutionLease(provision.id,owner)),e=>e.code==='DeploymentLeaseLost');
 assert.equal(mutations,0);
 console.log('PASS real dual-lease guard rejects config create after lease loss during simulated inspect');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>prisma.$disconnect());
