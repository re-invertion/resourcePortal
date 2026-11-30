const assert = require('node:assert/strict');
const {PrismaClient}=require('@prisma/client');
const {OperationsRepository}=require('/work/packages/resourceportal-api/dist/src/operations/operations.repository.js');
// Run only against an empty, isolated fixture DB; no Docker socket needed.
assert.equal(process.env.RP539_SANDBOX_FIXTURE,'isolated-vm108');
const database=new URL(process.env.DATABASE_URL);
assert.equal(database.hostname,'rp539-db-live');
assert.match(database.pathname,/^\/rp539v[0-9]+$/);
const prisma=new PrismaClient();
const repo=new OperationsRepository(prisma);
const uid=n=>'90400000-0000-4000-8000-'+String(n).padStart(12,'0');
const actor=uid(90), tenant=uid(91), group=uid(92);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function fixture(n){
 const id=uid(n);
 const expiry=new Date(Date.now()+1600);
 await prisma.appGroupDeployment.create({data:{id,appGroupId:group,version:n,status:'Deploying',phase:'Validating',sourceDraftRevision:1,correlationId:uid(n+100),createdBy:actor,leaseOwner:'fixture-owner',leaseExpiresAt:expiry}});
 await prisma.operation.create({data:{id,type:'APP_GROUP_DEPLOY',tenantId:tenant,resourceType:'AppGroupDeployment',resourceId:id,status:'Running',createdBy:actor,createdByEmail:'fixture@example.test',createdByDisplayName:'Fixture',input:{},attempt:1,maxAttempts:5,leaseOwner:'fixture-owner',leaseExpiresAt:expiry}});
 return {id,expiry};
}
async function run(n,table,invoke){
 const {id,expiry}=await fixture(n);
 let ready,release;
 const locked=new Promise(r=>ready=r), unlock=new Promise(r=>release=r);
 const holder=prisma.$transaction(async tx=>{
  if(table==='Operation')await tx.$queryRaw`SELECT id FROM "Operation" WHERE id=${id}::uuid FOR UPDATE`;
  else await tx.$queryRaw`SELECT id FROM "AppGroupDeployment" WHERE id=${id}::uuid FOR UPDATE`;
  ready();await unlock;
 },{timeout:10000});
 await locked;
 assert.ok(Date.now()<expiry.getTime());
 let settled=false;
 const query=invoke(id).finally(()=>{settled=true});
 await sleep(250);
 assert.equal(settled,false,'query must actually wait on the row lock');
 await sleep(Math.max(0,expiry.getTime()-Date.now()+250));
 release();await holder;
 assert.equal(await query,null,'expired owner must not write after lock wait');
 const [o,d]=await Promise.all([prisma.operation.findUniqueOrThrow({where:{id}}),prisma.appGroupDeployment.findUniqueOrThrow({where:{id}})]);
 assert.equal(o.status,'Running');assert.equal(o.leaseOwner,'fixture-owner');assert.equal(o.leaseExpiresAt.getTime(),expiry.getTime());assert.equal(d.leaseOwner,'fixture-owner');assert.equal(d.leaseExpiresAt.getTime(),expiry.getTime());
 console.log('PASS '+n+' '+table+' expired owner unchanged');
}
(async()=>{
 await prisma.tenant.create({data:{id:tenant,name:'rp539-sec04',displayName:'Fixture',contactEmail:'fixture@example.test'}});
 await prisma.appGroup.create({data:{id:group,tenantId:tenant,name:'sec04',runtimeState:'Running',createdBy:actor,updatedBy:actor}});
 await run(1,'Operation',id=>repo.heartbeat(id,'fixture-owner',60));
 await run(2,'AppGroupDeployment',id=>repo.heartbeat(id,'fixture-owner',60));
 await run(3,'Operation',id=>repo.markSucceeded(id,'fixture-owner',{},id));
 await run(4,'Operation',id=>repo.markFailed(id,'fixture-owner','FixtureError','fixture'));
 await run(5,'Operation',id=>repo.scheduleRetry(id,'fixture-owner',new Date(),'DeploymentRuntimeBusy','fixture'));
 await run(6,'AppGroupDeployment',id=>repo.scheduleRetry(id,'fixture-owner',new Date(),'DeploymentRuntimeBusy','fixture'));
 const {id}=await fixture(7);
 const renewed=await repo.heartbeat(id,'fixture-owner',60);
 assert.ok(renewed);
 const dep=await prisma.appGroupDeployment.findUniqueOrThrow({where:{id}});
 assert.equal(dep.leaseExpiresAt.getTime(),renewed.leaseExpiresAt.getTime());
 assert.ok(renewed.leaseExpiresAt.getTime()>Date.now()+50000);
 const scheduled=await repo.scheduleRetry(id,'fixture-owner',new Date(),'DeploymentRuntimeBusy','fixture');
 assert.equal(scheduled.status,'Pending');assert.equal(scheduled.leaseOwner,null);
 assert.equal((await prisma.appGroupDeployment.findUniqueOrThrow({where:{id}})).leaseOwner,null);
 console.log('PASS live dual heartbeat and retry');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>prisma.$disconnect());
