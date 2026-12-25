/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { managedBridgeName } from "./remote-lan-managed-uplink";
import type { PrismaService } from "../prisma/prisma.service";
import type { ConfigService } from "@nestjs/config";
import { RemoteLanNodeReconcilerService } from "./remote-lan-node-reconciler.service";

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn: spawnMock }));
type ExportedPolicy = { attachments: Array<{ attachmentId: string; configurationRevision?: number }> };
function exportedPolicy(env: string[]): ExportedPolicy {
  const value = env.find(item => item.startsWith("RESOURCEPORTAL_REMOTE_LAN_NODES_B64="));
  if (!value) throw new Error("Missing exported node LAN policy");
  return JSON.parse(Buffer.from(value.split("=")[1], "base64").toString("utf8")) as ExportedPolicy;
}

const tenantId="aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const gateId="aaaaaaaa-bbbb-4ccc-8ddd-bbbbbbbbbbbb";
const appId="aaaaaaaa-bbbb-4ccc-8ddd-aaaaaaaaaaaa";
const networkId="aaaaaaaa-bbbb-4ccc-8ddd-121212121212";
const attachmentId="aaaaaaaa-bbbb-4ccc-8ddd-111111111111";
const networkName="rp-network-"+networkId;
const networkTask="f43xw3tvy8t5t1p2v1nbu049a";
const networkDocker="8k3x2q1g8hwew7vrdnzldvqw4";
const row={
  id:attachmentId, tenantId, gateId, networkId, singleAppId:appId,
  macAddress:"02:aa:bb:cc:dd:ee", lanCidr:"192.168.50.0/24",
  createdAt:new Date(), status:"Provisioning",
  gate: {id:gateId,tenantId,status:"Ready",revokedAt:null,agentVersion:"gate-l2-v3",
    serverTunnelAddress:"100.96.1.1/30",clientTunnelAddress:"100.96.1.2/30"},
  network:{id:networkId,tenantId,status:"Ready",swarmNetworkName:networkName,
    overlayCidr:"10.200.42.0/24"},
  singleApp:{id:appId,pendingDeletion:false,desiredReplicas:1,appGroup:{tenantId}},
};
class Harness extends RemoteLanNodeReconcilerService {
  calls: string[][]=[];
  servicePresent=true;
  serviceError="No such service";
  policyEnv:string[]=[];
  capabilities:string[]=[];
  grantCapabilities=true;
  taskNetwork=networkDocker;
  currentTask=true;
  taskAttempts=0;
  taskReadyAfter=0;
  taskCopies=1;
  taskDisappearsOnce=false;
  protected override pauseForGatewayTaskChange(): Promise<void> { return Promise.resolve(); }
  protected override docker(args: string[]): string {
    this.calls.push(args);
    const query=args.slice(0,2).join(" ");
    if (query==="network inspect") return this.taskNetwork;
    if (query==="service ps") {
      if (args.includes("--format")) return "Running 20 seconds ago";
      this.taskAttempts++;
      return Array.from({length:this.taskCopies}, (_,i)=>i===0 ? networkTask : "z".repeat(25)).join("\n");
    }
    if (query==="inspect --type") {
      if (this.taskDisappearsOnce) {
        this.taskDisappearsOnce=false;
        throw new Error("No such task");
      }
      return JSON.stringify({
      Status:{State:this.currentTask && this.taskAttempts>this.taskReadyAfter?"running":"failed"},
      NetworksAttachments:[{Network:{ID:networkDocker},Addresses:["10.200.42.20/24"]}],
      });
    }
    if (query==="service inspect"){
      if(!this.servicePresent) throw new Error(this.serviceError);
      return JSON.stringify(args.at(-1)?.includes("CapabilityAdd") ?
        this.capabilities : this.policyEnv);
    }
    if (query==="service update") {
      if(this.grantCapabilities) {
        for(let i=0;i<args.length;i++) {
          if(args[i]==="--cap-add") this.capabilities.push("CAP_"+args[++i]);
        }
      }
      const existing = new Map(this.policyEnv.map(value=>[value.split("=")[0],value]));
      for(let i=0;i<args.length;i++) {
        if (args[i]==="--env-rm") existing.delete(args[++i]);
        if (args[i]==="--env-add") {
          const value=args[++i];
          existing.set(value.split("=")[0],value);
        }
      }
      this.policyEnv=[...existing.values()];
      return "updated";
    }
    throw new Error("Unexpected docker command: "+args.join(" "));
  }
}
function fixture(flag="true", rows: unknown[]=[row]){
  const prisma={remoteLanAttachment:{
    findMany:vi.fn().mockResolvedValue(rows),
    updateMany:vi.fn().mockResolvedValue({count:1}),
  }};
  const config={get:vi.fn((key:string, fallback?:string)=>key==="REMOTE_LAN_L2_ENABLED"
    ? flag : fallback)};
  const service=new Harness(prisma as unknown as PrismaService,
    config as unknown as ConfigService);
  return {prisma,config,service};
}
describe("Remote LAN node policy rollout",()=>{
  it("keeps the exact active v4 snapshot during a stale managed-Gate observation and revokes on revision change",async()=>{
    const now=Date.now();
    const authorized={...row, status:"Active",uplinkMode:"ManagedSharedUplink",
      lanInterface:"eth0",addressMode:"DHCP",staticAddress:null,staticGateway:null,
      configurationRevision:2,
      gate:{...row.gate,agentVersion:"gate-l2-v4",
        observedLan:null,observedLanAt:new Date(now-100_000),
        observedL2Diagnostic:{authorizationLease:{issuedAtMs:now-1000,
          grants:[{attachmentId,tenantId,gateId,singleAppId:appId,networkId,
            macAddress:row.macAddress,configurationRevision:2}]}}}};
    const snapshot={version:1,attachments:[{
      attachmentId,tenantId,singleAppId:appId,gateId,networkName,
      overlayCidr:"10.200.42.0/24",lanCidr:"192.168.50.0/24",
      gatewayOverlayIp:"10.200.42.20",
      macAddress:row.macAddress,configurationRevision:2,
      uplinkMode:"ManagedSharedUplink",addressMode:"DHCP",
      staticAddress:null,staticGateway:null,
    }]};
    const encoded=Buffer.from(JSON.stringify(snapshot)).toString("base64");
    const {service}=fixture("true",[authorized]);
    service.policyEnv=["RESOURCEPORTAL_REMOTE_LAN_NODES_B64="+encoded,
      "RP_REMOTE_LAN_NODE_ENABLED=true"];
    service.capabilities=["CAP_NET_ADMIN","CAP_SYS_ADMIN","CAP_SYS_PTRACE"];
    expect(await service.reconcile()).toMatchObject({
      changed:false,attachments:1,disabled:false,degraded:true,
    });
    expect(service.calls.every(x=>x[0]!=="service"||x[1]!=="update")).toBe(true);
    // A revision mismatch can no longer borrow the old offline grant. The
    // row is withheld and the previously published grant is removed without
    // touching unrelated attachments; the empty policy disables the agent.
    const bad=fixture("true",[{...authorized,configurationRevision:3}]).service;
    bad.policyEnv=[...service.policyEnv];
    bad.capabilities=["CAP_NET_ADMIN","CAP_SYS_ADMIN","CAP_SYS_PTRACE"];
    expect(await bad.reconcile()).toMatchObject({
      changed:true,attachments:0,disabled:true,degraded:true,
    });
    expect(bad.policyEnv).toContain("RP_REMOTE_LAN_NODE_ENABLED=false");
    const badPolicy=JSON.parse(Buffer.from(bad.policyEnv.find(x=>
      x.startsWith("RESOURCEPORTAL_REMOTE_LAN_NODES_B64="))!.split("=")[1],"base64").toString("utf8"));
    expect(badPolicy).toEqual({version:1,attachments:[]});
  });
  it("preserves fresh legacy v3 source grants while a DIFFERENT Gate v4 is offline",async()=>{
    const now=Date.now(), legacyGateId="aaaaaaaa-bbbb-4ccc-8ddd-cccccccccccc";
    const legacyAppId="aaaaaaaa-bbbb-4ccc-8ddd-222222222222";
    const legacyAttachmentId="aaaaaaaa-bbbb-4ccc-8ddd-333333333333";
    const legacyNetworkId="aaaaaaaa-bbbb-4ccc-8ddd-444444444444";
    const cidr="192.168.50.0/24", observedAt=new Date(now).toISOString();
    const legacyObservation={
      protocol:1,gateId:legacyGateId,physicalInterface:"eth0",
      bridge:managedBridgeName(legacyGateId,"eth0"),
      networkCidr:cidr,gateway:"192.168.50.1",state:"Ready",
      observedAt,agentVersion:"gate-l2-v3",
      segmentId:createHash("sha256")
        .update(legacyGateId+":eth0:"+cidr).digest("hex").slice(0,24),
    };
    const staleV4={...row,status:"Active",uplinkMode:"ManagedSharedUplink",
      lanInterface:"eth0",addressMode:"DHCP",staticAddress:null,staticGateway:null,
      configurationRevision:2,
      gate:{...row.gate,agentVersion:"gate-l2-v4",
        observedLan:null,observedLanAt:new Date(now-100_000),
        observedL2Diagnostic:{authorizationLease:{issuedAtMs:now-2000,
          grants:[{attachmentId,tenantId,gateId,singleAppId:appId,networkId,
            macAddress:row.macAddress,configurationRevision:2}]}}}};
    const freshV3={...row,
      id:legacyAttachmentId,gateId:legacyGateId,singleAppId:legacyAppId,
      networkId:legacyNetworkId,status:"Active",uplinkMode:"ManagedSharedUplink",
      lanInterface:"eth0",addressMode:"DHCP",staticAddress:null,staticGateway:null,
      configurationRevision:1,
      gate:{...row.gate,id:legacyGateId,agentVersion:"gate-l2-v3",
        observedLan:legacyObservation,observedLanAt:new Date(now)},
      network:{...row.network,id:legacyNetworkId,
        swarmNetworkName:"rp-network-"+legacyNetworkId},
      singleApp:{...row.singleApp,id:legacyAppId},
    };
    const snapshot={version:1,attachments:[staleV4,freshV3].map(r=>({
      attachmentId:r.id,tenantId:r.tenantId,singleAppId:r.singleAppId,
      gateId:r.gateId,networkName:r.network.swarmNetworkName,
      overlayCidr:r.network.overlayCidr,lanCidr:r.lanCidr,
      gatewayOverlayIp:"10.200.42.20",macAddress:r.macAddress,
      configurationRevision:r.configurationRevision,
      uplinkMode:"ManagedSharedUplink",addressMode:"DHCP",
      staticAddress:null,staticGateway:null,
    }))};
    const {service}=fixture("true",[staleV4,freshV3]);
    service.policyEnv=[
      "RESOURCEPORTAL_REMOTE_LAN_NODES_B64="+
        Buffer.from(JSON.stringify(snapshot)).toString("base64"),
      "RP_REMOTE_LAN_NODE_ENABLED=true",
    ];
    service.capabilities=["CAP_NET_ADMIN","CAP_SYS_ADMIN","CAP_SYS_PTRACE"];
    expect(await service.reconcile()).toMatchObject({
      changed:false,attachments:2,disabled:false,degraded:true,
    });
    expect(service.calls.filter(a=>a[0]==="service"&&a[1]==="update")).toHaveLength(0);

    // Another healthy Gate may have an already installed Provisioning
    // attachment waiting for DHCP. A different Gate's stale observation
    // must NOT force that fresh row to Active or revoke the entire service.
    const provisioning={...freshV3,status:"Provisioning"};
    const pending=fixture("true",[staleV4,provisioning]).service;
    pending.policyEnv=[...service.policyEnv];
    pending.capabilities=["CAP_NET_ADMIN","CAP_SYS_ADMIN","CAP_SYS_PTRACE"];
    expect(await pending.reconcile()).toMatchObject({
      changed:false,attachments:2,disabled:false,degraded:true,
    });
    expect(pending.calls.filter(a=>a[0]==="service"&&a[1]==="update")).toHaveLength(0);
    expect(pending.policyEnv).toEqual(service.policyEnv);

    // Equally safe per-row behavior: a fresh Gate may update ONLY its own
    // attachment revision; the stale Gate keeps its exact old grant. No other
    // tenant is revoked and the new scope still requires fresh observation.
    const changedProvisioning=fixture("true",[
      staleV4,{...provisioning,configurationRevision:2},
    ]).service;
    changedProvisioning.policyEnv=[...service.policyEnv];
    changedProvisioning.capabilities=["CAP_NET_ADMIN","CAP_SYS_ADMIN","CAP_SYS_PTRACE"];
    expect(await changedProvisioning.reconcile()).toMatchObject({
      changed:true,attachments:2,disabled:false,
    });
    const changedPolicy=exportedPolicy(changedProvisioning.policyEnv);
    expect(changedPolicy.attachments.find(i =>
      i.attachmentId===legacyAttachmentId)?.configurationRevision).toBe(2);

    // Equally safe: a Provisioning row on the stale Gate cannot borrow an old
    // v4 stamp. Only that row is withheld and removed; the healthy fresh Gate
    // remains authorized.
    const staleProvisioning=fixture("true",[
      {...staleV4,status:"Provisioning"},freshV3,
    ]).service;
    staleProvisioning.policyEnv=[...service.policyEnv];
    staleProvisioning.capabilities=["CAP_NET_ADMIN","CAP_SYS_ADMIN","CAP_SYS_PTRACE"];
    expect(await staleProvisioning.reconcile()).toMatchObject({
      changed:true,attachments:1,disabled:false,
    });
    const stalePolicy=exportedPolicy(staleProvisioning.policyEnv);
    expect(stalePolicy.attachments.map(i => i.attachmentId))
      .toEqual([legacyAttachmentId]);

    // Equally safe: a third-party legacy Gate with a stale observation has no
    // v4 grant and is removed by itself; the lease-backed Gate keeps its grant.
    const legacyStale={...freshV3,gate:{...freshV3.gate,
      observedLanAt:new Date(now-100_000)}};
    const failed=fixture("true",[staleV4,legacyStale]).service;
    failed.policyEnv=[...service.policyEnv];
    failed.capabilities=["CAP_NET_ADMIN","CAP_SYS_ADMIN","CAP_SYS_PTRACE"];
    expect(await failed.reconcile()).toMatchObject({
      changed:true,attachments:1,disabled:false,
    });
    const failedPolicy=exportedPolicy(failed.policyEnv);
    expect(failedPolicy.attachments.map(i => i.attachmentId))
      .toEqual([attachmentId]);
  });
  it("binds policy to exactly one observed running Gateway task on the tenant overlay",async()=>{
    const {service,prisma}=fixture();
    const result=await service.reconcile();
    expect(result).toMatchObject({changed:true,attachments:1,disabled:false});
    expect(prisma.remoteLanAttachment.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where:{status:{in:["Provisioning","Active"]}},
    }));
    const env=service.policyEnv[0];
    expect(env).toMatch(/^RESOURCEPORTAL_REMOTE_LAN_NODES_B64=/);
    const policy=JSON.parse(Buffer.from(env.split("=")[1],"base64").toString("utf8"));
    expect(policy).toEqual({version:1,attachments:[{
      attachmentId,tenantId,singleAppId:appId,gateId,networkName,
      overlayCidr:"10.200.42.0/24",lanCidr:"192.168.50.0/24",gatewayOverlayIp:"10.200.42.20",
      macAddress:"02:aa:bb:cc:dd:ee",
    }]});
    expect(service.policyEnv).toContain("RP_REMOTE_LAN_NODE_ENABLED=true");
    expect((await service.reconcile()).changed).toBe(false);
    expect(service.capabilities.sort()).toEqual(["CAP_NET_ADMIN","CAP_SYS_ADMIN","CAP_SYS_PTRACE"].sort());
    const updates=service.calls.filter(x=>x[0]==="service"&&x[1]==="update");
    expect(updates).toHaveLength(3);
    expect(updates[0]).toContain("RP_REMOTE_LAN_NODE_ENABLED=false");
    expect(updates[1]).toContain("--cap-add");
    expect(updates[2]).toContain("RP_REMOTE_LAN_NODE_ENABLED=true");
  });
  it("re-publishes authorized policy after capability repair revokes an existing grant",async()=>{
    const {service}=fixture();
    await service.reconcile();
    const original=service.policyEnv.find(x=>x.startsWith("RESOURCEPORTAL_REMOTE_LAN_NODES_B64="));
    expect(original).toBeDefined();
    service.capabilities=[];
    const before=service.calls.filter(x=>x[0]==="service"&&x[1]==="update").length;
    const result=await service.reconcile();
    expect(result).toMatchObject({changed:true,attachments:1,disabled:false});
    expect(service.policyEnv).toContain(original);
    expect(service.policyEnv).toContain("RP_REMOTE_LAN_NODE_ENABLED=true");
    const updates=service.calls.filter(x=>x[0]==="service"&&x[1]==="update").slice(before);
    expect(updates).toHaveLength(3);
    expect(updates[0]).toContain("RP_REMOTE_LAN_NODE_ENABLED=false");
    expect(updates[1]).toContain("--cap-add");
    expect(updates[2]).toContain("RP_REMOTE_LAN_NODE_ENABLED=true");
  });
  it("disabled rollout replaces prior policy with an empty fail-closed snapshot",async()=>{
    const {service,prisma}=fixture("false");
    service.policyEnv=["RESOURCEPORTAL_REMOTE_LAN_NODES_B64=stale"];
    expect(await service.reconcile()).toMatchObject({attachments:0,disabled:true,changed:true});
    expect(prisma.remoteLanAttachment.findMany).not.toHaveBeenCalled();
    const policy=JSON.parse(Buffer.from(service.policyEnv[0].split("=")[1],"base64").toString("utf8"));
    expect(policy).toEqual({version:1,attachments:[]});
    expect(service.policyEnv).toContain("RP_REMOTE_LAN_NODE_ENABLED=false");
  });
  it("disabled rollout tolerates an older stack that lacks the new agent",async()=>{
    const {service}=fixture("false");
    service.servicePresent=false;
    expect(await service.reconcile()).toMatchObject({attachments:0,disabled:true});
  });
  it("does not misreport a Docker outage as a harmless missing legacy service",async()=>{
    const {service}=fixture("false");
    service.servicePresent=false;
    service.serviceError="Connection to Docker daemon refused";
    await expect(service.reconcile()).rejects.toThrow(/revocation was not confirmed/);
  });
  it("fails closed for an un-certified Gate, cross-tenant network, or replicated app",async()=>{
    for(const patch of [
      {gate:{...row.gate,agentVersion:"gate-shell-v3"}},
      {network:{...row.network,tenantId:gateId}},
      {singleApp:{...row.singleApp,desiredReplicas:2}},
    ]){
      const {service}=fixture("true",[{...row,...patch}]);
      // Equally safe: the unauthorized row is omitted from the published
      // policy, resulting in an empty disabled snapshot (never a grant).
      expect(await service.reconcile()).toMatchObject({
        attachments:0,disabled:true,degraded:true,
      });
      expect(service.policyEnv).toContain("RP_REMOTE_LAN_NODE_ENABLED=false");
      const published=JSON.parse(Buffer.from(service.policyEnv.find(x=>
        x.startsWith("RESOURCEPORTAL_REMOTE_LAN_NODES_B64="))!.split("=")[1],"base64").toString("utf8"));
      expect(published).toEqual({version:1,attachments:[]});
      expect(service.calls.filter(x=>x[0]==="service"&&x[1]==="update")).toHaveLength(1);
    }
  });
  it("revokes a previously distributed grant after tenant authorization fails",async()=>{
    const {service}=fixture();
    await service.reconcile();
    expect(service.policyEnv).toContain("RP_REMOTE_LAN_NODE_ENABLED=true");
    const failed=fixture("true",[{...row,network:{...row.network,tenantId:gateId}}]).service;
    failed.policyEnv=[...service.policyEnv];
    // Equally safe: withheld tenant row produces an empty disabled snapshot.
    expect(await failed.reconcile()).toMatchObject({
      changed:true,attachments:0,disabled:true,degraded:true,
    });
    expect(failed.policyEnv).toContain("RP_REMOTE_LAN_NODE_ENABLED=false");
    const policy=JSON.parse(Buffer.from(failed.policyEnv.find(x=>
      x.startsWith("RESOURCEPORTAL_REMOTE_LAN_NODES_B64="))!.split("=")[1],"base64").toString("utf8"));
    expect(policy).toEqual({version:1,attachments:[]});
  });
  it("never activates L2 when Swarm refuses required Linux capabilities",async()=>{
    const {service}=fixture();
    service.grantCapabilities=false;
    await expect(service.reconcile()).rejects.toThrow(/capabilities were not applied/);
    expect(service.policyEnv).toContain("RP_REMOTE_LAN_NODE_ENABLED=false");
  });

  it("surfaces a rollback failure instead of claiming that dangerous grants were revoked",async()=>{
    const {service}=fixture("true",[{...row,gate:{...row.gate,agentVersion:"untrusted"}}]);
    service.servicePresent=false;
    await expect(service.reconcile()).rejects.toThrow(/revocation was not confirmed/);
  });
  it("recovers a Gate overlay task that becomes running during a bounded re-observation",async()=>{
    const {service}=fixture();
    service.taskReadyAfter=1;
    const result=await service.reconcile();
    expect(result).toMatchObject({attachments:1,disabled:false});
    expect(service.taskAttempts).toBe(2);
    expect(service.policyEnv).toContain("RP_REMOTE_LAN_NODE_ENABLED=true");
  });
  it("recovers if the Gate task disappears between service ps and inspect",async()=>{
    const {service}=fixture();
    service.taskDisappearsOnce=true;
    const result=await service.reconcile();
    expect(result).toMatchObject({attachments:1});
    expect(service.taskAttempts).toBe(2);
  });
  it("withholds the row without a guessed Gateway IP when tasks stay absent or ambiguous",async()=>{
    const missing=fixture().service;
    missing.currentTask=false;
    // Equally safe: no guessed policy is published; the row is withheld,
    // recorded as a safe error and the node policy is disabled/empty.
    expect(await missing.reconcile()).toMatchObject({
      changed:true,attachments:0,disabled:true,degraded:true,
    });
    expect(missing.taskAttempts).toBe(3);
    expect(missing.policyEnv).toContain("RP_REMOTE_LAN_NODE_ENABLED=false");
    const ambiguous=fixture().service;
    ambiguous.taskCopies=2;
    expect(await ambiguous.reconcile()).toMatchObject({
      changed:true,attachments:0,disabled:true,degraded:true,
    });
    expect(ambiguous.taskAttempts).toBe(3);
    expect(ambiguous.policyEnv).toContain("RP_REMOTE_LAN_NODE_ENABLED=false");
  });
  it("withholds missing, duplicate or foreign Gate task IP without granting access",async()=>{
    const {service}=fixture();
    service.currentTask=false;
    // Equally safe: the single bad row is omitted and no policy is granted.
    expect(await service.reconcile()).toMatchObject({
      changed:true,attachments:0,disabled:true,degraded:true,
    });
    const next=fixture().service;
    next.taskNetwork="not-a-docker-id";
    expect(await next.reconcile()).toMatchObject({
      changed:true,attachments:0,disabled:true,degraded:true,
    });
    expect(next.policyEnv).toContain("RP_REMOTE_LAN_NODE_ENABLED=false");
  });
  it("withholds only an unauthorized attachment without revoking another tenant's healthy grant",async()=>{
    const otherTenant="bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const otherGate="bbbbbbbb-bbbb-4ccc-8ddd-bbbbbbbbbbbb";
    const otherApp="bbbbbbbb-bbbb-4ccc-8ddd-aaaaaaaaaaaa";
    const otherNetwork="bbbbbbbb-bbbb-4ccc-8ddd-121212121212";
    const otherAttachment="bbbbbbbb-bbbb-4ccc-8ddd-111111111111";
    const badTenantA={...row,configurationRevision:1,
      singleApp:{...row.singleApp,desiredReplicas:2}};
    const healthyTenantB={...row,id:otherAttachment,tenantId:otherTenant,
      gateId:otherGate,singleAppId:otherApp,networkId:otherNetwork,
      macAddress:"02:aa:bb:cc:dd:ff",status:"Active",
      uplinkMode:"DedicatedUnnumbered",addressMode:"DHCP",
      configurationRevision:1,
      gate:{...row.gate,id:otherGate,tenantId:otherTenant},
      network:{...row.network,id:otherNetwork,tenantId:otherTenant,
        swarmNetworkName:"rp-network-"+otherNetwork},
      singleApp:{...row.singleApp,id:otherApp,appGroup:{tenantId:otherTenant}},
    };
    const {service,prisma}=fixture("true",[badTenantA,healthyTenantB]);
    const result=await service.reconcile();
    expect(result).toMatchObject({changed:true,attachments:1,disabled:false});
    const policy=exportedPolicy(service.policyEnv);
    expect(policy.attachments.map(item => item.attachmentId))
      .toEqual([otherAttachment]);
    expect(service.policyEnv).toContain("RP_REMOTE_LAN_NODE_ENABLED=true");
    expect(prisma.remoteLanAttachment.updateMany).toHaveBeenCalledWith({
      where:{id:badTenantA.id,tenantId:badTenantA.tenantId,
        configurationRevision:1,status:{in:["Provisioning","Active"]}},
      data:{lastError:"Application is not ready for Remote LAN"},
    });
  });
  it("drops a revoked attachment from node policy while preserving an unchanged stale Gate grant",async()=>{
    const now=Date.now();
    const staleActive={...row,status:"Active",uplinkMode:"ManagedSharedUplink",
      lanInterface:"eth0",addressMode:"DHCP",staticAddress:null,staticGateway:null,
      configurationRevision:2,
      gate:{...row.gate,agentVersion:"gate-l2-v4",
        observedLan:null,observedLanAt:new Date(now-100_000),
        observedL2Diagnostic:{authorizationLease:{issuedAtMs:now-1000,
          grants:[{attachmentId,tenantId,gateId,singleAppId:appId,networkId,
            macAddress:row.macAddress,configurationRevision:2}]}}}};
    const record={attachmentId,tenantId,singleAppId:appId,gateId,networkName,
      overlayCidr:"10.200.42.0/24",lanCidr:"192.168.50.0/24",
      gatewayOverlayIp:"10.200.42.20",macAddress:row.macAddress,
      configurationRevision:2,uplinkMode:"ManagedSharedUplink",addressMode:"DHCP",
      staticAddress:null,staticGateway:null};
    const revokedRecord={...record,
      attachmentId:"aaaaaaaa-bbbb-4ccc-8ddd-444444444444",
      singleAppId:"aaaaaaaa-bbbb-4ccc-8ddd-555555555555",
      macAddress:"02:aa:bb:cc:dd:44"};
    const snapshot={version:1,attachments:[record,revokedRecord]};
    const {service}=fixture("true",[staleActive]);
    service.policyEnv=[
      "RESOURCEPORTAL_REMOTE_LAN_NODES_B64="+
        Buffer.from(JSON.stringify(snapshot)).toString("base64"),
      "RP_REMOTE_LAN_NODE_ENABLED=true",
    ];
    const result=await service.reconcile();
    expect(result).toMatchObject({changed:true,attachments:1,disabled:false});
    const published=exportedPolicy(service.policyEnv);
    expect(published.attachments.map(item => item.attachmentId))
      .toEqual([attachmentId]);
  });
  it("does not let one stale managed Gate block a fresh attachment on another Gate",async()=>{
    const now=Date.now();
    const otherTenant="cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const otherGate="cccccccc-bbbb-4ccc-8ddd-bbbbbbbbbbbb";
    const otherApp="cccccccc-bbbb-4ccc-8ddd-aaaaaaaaaaaa";
    const otherNetwork="cccccccc-bbbb-4ccc-8ddd-121212121212";
    const otherAttachment="cccccccc-bbbb-4ccc-8ddd-111111111111";
    const staleActive={...row,status:"Active",uplinkMode:"ManagedSharedUplink",
      lanInterface:"eth0",addressMode:"DHCP",staticAddress:null,staticGateway:null,
      configurationRevision:2,
      gate:{...row.gate,agentVersion:"gate-l2-v4",
        observedLan:null,observedLanAt:new Date(now-100_000),
        observedL2Diagnostic:{authorizationLease:{issuedAtMs:now-1000,
          grants:[{attachmentId,tenantId,gateId,singleAppId:appId,networkId,
            macAddress:row.macAddress,configurationRevision:2}]}}}};
    const freshOther={...row,id:otherAttachment,tenantId:otherTenant,
      gateId:otherGate,singleAppId:otherApp,networkId:otherNetwork,
      macAddress:"02:aa:bb:cc:dd:cc",status:"Provisioning",
      uplinkMode:"ManagedSharedUplink",lanInterface:"eth0",
      addressMode:"DHCP",staticAddress:null,staticGateway:null,
      configurationRevision:1,
      gate:{...row.gate,id:otherGate,tenantId:otherTenant,
        agentVersion:"gate-l2-v4",observedLanAt:new Date(now),
        observedLan:{protocol:1,gateId:otherGate,physicalInterface:"eth0",
          bridge:managedBridgeName(otherGate,"eth0"),
          networkCidr:"192.168.50.0/24",gateway:"192.168.50.1",
          state:"Ready",observedAt:new Date(now).toISOString(),
          agentVersion:"gate-l2-v4",
          segmentId:createHash("sha256")
            .update(otherGate+":eth0:192.168.50.0/24").digest("hex").slice(0,24)}},
      network:{...row.network,id:otherNetwork,tenantId:otherTenant,
        swarmNetworkName:"rp-network-"+otherNetwork},
      singleApp:{...row.singleApp,id:otherApp,appGroup:{tenantId:otherTenant}},
    };
    const record={attachmentId,tenantId,singleAppId:appId,gateId,networkName,
      overlayCidr:"10.200.42.0/24",lanCidr:"192.168.50.0/24",
      gatewayOverlayIp:"10.200.42.20",macAddress:row.macAddress,
      configurationRevision:2,uplinkMode:"ManagedSharedUplink",addressMode:"DHCP",
      staticAddress:null,staticGateway:null};
    const {service}=fixture("true",[staleActive,freshOther]);
    service.policyEnv=[
      "RESOURCEPORTAL_REMOTE_LAN_NODES_B64="+
        Buffer.from(JSON.stringify({version:1,attachments:[record]})).toString("base64"),
      "RP_REMOTE_LAN_NODE_ENABLED=true",
    ];
    const result=await service.reconcile();
    expect(result).toMatchObject({changed:true,attachments:2,disabled:false});
    const published=exportedPolicy(service.policyEnv);
    expect(published.attachments.map(item => item.attachmentId))
      .toEqual(expect.arrayContaining([attachmentId,otherAttachment]));
  });
  it("returns degraded without throwing or rewriting when observation is stale and policy is already disabled",async()=>{
    const now=Date.now();
    const staleActive={...row,status:"Active",uplinkMode:"ManagedSharedUplink",
      lanInterface:"eth0",addressMode:"DHCP",staticAddress:null,staticGateway:null,
      configurationRevision:2,
      gate:{...row.gate,agentVersion:"gate-l2-v4",
        observedLan:null,observedLanAt:new Date(now-100_000)}};
    const {service}=fixture("true",[staleActive]);
    service.policyEnv=[
      "RESOURCEPORTAL_REMOTE_LAN_NODES_B64="+
        Buffer.from(JSON.stringify({version:1,attachments:[]})).toString("base64"),
      "RP_REMOTE_LAN_NODE_ENABLED=false",
    ];
    const before=service.calls.length;
    await expect(service.reconcile()).resolves.toMatchObject({
      changed:false,attachments:0,disabled:true,degraded:true,
    });
    expect(service.calls.slice(before).filter(args=>args[0]==="service"&&args[1]==="update"))
      .toHaveLength(0);
  });
  it("globally revokes existing grants when authorization rows cannot be read",async()=>{
    const {service,prisma}=fixture("true",[row]);
    service.policyEnv=[
      "RESOURCEPORTAL_REMOTE_LAN_NODES_B64="+Buffer.from(JSON.stringify({version:1,attachments:[]})).toString("base64"),
      "RP_REMOTE_LAN_NODE_ENABLED=true",
    ];
    service.capabilities=["CAP_NET_ADMIN","CAP_SYS_ADMIN","CAP_SYS_PTRACE"];
    prisma.remoteLanAttachment.findMany.mockRejectedValue(new Error("database unavailable"));
    await expect(service.reconcile()).rejects.toThrow(/database unavailable/);
    expect(service.policyEnv).toContain("RP_REMOTE_LAN_NODE_ENABLED=false");
    const policy=JSON.parse(Buffer.from(service.policyEnv.find(x=>
      x.startsWith("RESOURCEPORTAL_REMOTE_LAN_NODES_B64="))!.split("=")[1],"base64").toString("utf8"));
    expect(policy).toEqual({version:1,attachments:[]});
  });
  it("globally revokes and rejects an unreadable or untrusted existing policy",async()=>{
    const {service}=fixture("true",[row]);
    service.policyEnv=["RESOURCEPORTAL_REMOTE_LAN_NODES_B64=not-valid-json",
      "RP_REMOTE_LAN_NODE_ENABLED=true"];
    service.capabilities=["CAP_NET_ADMIN","CAP_SYS_ADMIN","CAP_SYS_PTRACE"];
    await expect(service.reconcile()).rejects.toThrow(/Untrusted existing node LAN snapshot/);
    expect(service.policyEnv).toContain("RP_REMOTE_LAN_NODE_ENABLED=false");
    const policy=JSON.parse(Buffer.from(service.policyEnv.find(x=>
      x.startsWith("RESOURCEPORTAL_REMOTE_LAN_NODES_B64="))!.split("=")[1],"base64").toString("utf8"));
    expect(policy).toEqual({version:1,attachments:[]});
  });
  it("runs production Docker reads asynchronously without blocking timers",async()=>{
    const child=Object.assign(new EventEmitter(),{
      stdout:new EventEmitter(),stderr:new EventEmitter(),kill:vi.fn(),
    });
    spawnMock.mockReset().mockReturnValue(child);
    const config={get:vi.fn(()=>undefined)};
    const service=new RemoteLanNodeReconcilerService({} as PrismaService,
      config as unknown as ConfigService);
    const pending=(service as unknown as {docker:(args:string[])=>Promise<string>})
      .docker(["service","inspect","demo"]);
    let ticked=false;
    setTimeout(()=>{ticked=true;},0);
    await new Promise(resolve=>setTimeout(resolve,5));
    expect(ticked).toBe(true);
    expect(pending).toBeInstanceOf(Promise);
    child.stdout.emit("data",Buffer.from("ok\n"));
    child.emit("close",0,null);
    await expect(pending).resolves.toBe("ok");
    expect(spawnMock).toHaveBeenCalledWith("docker",["service","inspect","demo"],
      {stdio:["ignore","pipe","pipe"]});
  });
  it("validates each row independently so a malformed tenant A row cannot revoke tenant B",async()=>{
    const otherTenant="dddddddd-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const otherGate="dddddddd-bbbb-4ccc-8ddd-bbbbbbbbbbbb";
    const otherApp="dddddddd-bbbb-4ccc-8ddd-aaaaaaaaaaaa";
    const otherNetwork="dddddddd-bbbb-4ccc-8ddd-121212121212";
    const otherAttachment="dddddddd-bbbb-4ccc-8ddd-111111111111";
    const malformedA={...row,status:"Provisioning",uplinkMode:"DedicatedUnnumbered",
      configurationRevision:1,macAddress:"not-a-mac",
      singleApp:{...row.singleApp,id:appId}};
    const healthyB={...row,id:otherAttachment,tenantId:otherTenant,
      gateId:otherGate,singleAppId:otherApp,networkId:otherNetwork,
      macAddress:"02:aa:bb:cc:dd:bb",status:"Provisioning",
      uplinkMode:"DedicatedUnnumbered",configurationRevision:1,
      gate:{...row.gate,id:otherGate,tenantId:otherTenant},
      network:{...row.network,id:otherNetwork,tenantId:otherTenant,
        swarmNetworkName:"rp-network-"+otherNetwork},
      singleApp:{...row.singleApp,id:otherApp,appGroup:{tenantId:otherTenant}},
    };
    const {service,prisma}=fixture("true",[malformedA,healthyB]);
    const result=await service.reconcile();
    expect(result).toMatchObject({changed:true,attachments:1,disabled:false});
    expect(exportedPolicy(service.policyEnv).attachments.map(i=>i.attachmentId))
      .toEqual([otherAttachment]);
    expect(prisma.remoteLanAttachment.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where:expect.objectContaining({id:malformedA.id,tenantId:malformedA.tenantId}),
      data:{lastError:"Remote LAN attachment data is invalid"},
    }));
  });
  it("resolves duplicate application conflicts deterministically without affecting another tenant",async()=>{
    const duplicate={...row,id:"aaaaaaaa-bbbb-4ccc-8ddd-999999999999",
      macAddress:"02:aa:bb:cc:dd:22",configurationRevision:1};
    const otherTenant="eeeeeeee-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const otherGate="eeeeeeee-bbbb-4ccc-8ddd-bbbbbbbbbbbb";
    const otherApp="eeeeeeee-bbbb-4ccc-8ddd-aaaaaaaaaaaa";
    const otherNetwork="eeeeeeee-bbbb-4ccc-8ddd-121212121212";
    const otherAttachment="eeeeeeee-bbbb-4ccc-8ddd-111111111111";
    const healthyB={...row,id:otherAttachment,tenantId:otherTenant,
      gateId:otherGate,singleAppId:otherApp,networkId:otherNetwork,
      macAddress:"02:aa:bb:cc:dd:cc",status:"Provisioning",
      uplinkMode:"DedicatedUnnumbered",configurationRevision:1,
      gate:{...row.gate,id:otherGate,tenantId:otherTenant},
      network:{...row.network,id:otherNetwork,tenantId:otherTenant,
        swarmNetworkName:"rp-network-"+otherNetwork},
      singleApp:{...row.singleApp,id:otherApp,appGroup:{tenantId:otherTenant}},
    };
    const first={...row,configurationRevision:1};
    const {service,prisma}=fixture("true",[first,duplicate,healthyB]);
    const result=await service.reconcile();
    expect(result).toMatchObject({changed:true,attachments:2,disabled:false});
    expect(exportedPolicy(service.policyEnv).attachments.map(i=>i.attachmentId))
      .toEqual([first.id,otherAttachment]);
    expect(prisma.remoteLanAttachment.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where:expect.objectContaining({id:duplicate.id}),
      data:{lastError:"Multiple Remote LAN attachments exist for the application"},
    }));
  });
  it("withholds a stale active grant when the Gate status is no longer Ready",async()=>{
    const now=Date.now();
    const staleActive={...row,status:"Active",uplinkMode:"ManagedSharedUplink",
      lanInterface:"eth0",addressMode:"DHCP",staticAddress:null,staticGateway:null,
      configurationRevision:2,
      gate:{...row.gate,status:"Error",agentVersion:"gate-l2-v4",
        observedLan:null,observedLanAt:new Date(now-100_000),
        observedL2Diagnostic:{authorizationLease:{issuedAtMs:now-1000,
          grants:[{attachmentId,tenantId,gateId,singleAppId:appId,networkId,
            macAddress:row.macAddress,configurationRevision:2}]}}}};
    const record={attachmentId,tenantId,singleAppId:appId,gateId,networkName,
      overlayCidr:"10.200.42.0/24",lanCidr:"192.168.50.0/24",
      gatewayOverlayIp:"10.200.42.20",macAddress:row.macAddress,
      configurationRevision:2,uplinkMode:"ManagedSharedUplink",addressMode:"DHCP",
      staticAddress:null,staticGateway:null};
    const {service}=fixture("true",[staleActive]);
    service.policyEnv=[
      "RESOURCEPORTAL_REMOTE_LAN_NODES_B64="+
        Buffer.from(JSON.stringify({version:1,attachments:[record]})).toString("base64"),
      "RP_REMOTE_LAN_NODE_ENABLED=true",
    ];
    service.capabilities=["CAP_NET_ADMIN","CAP_SYS_ADMIN","CAP_SYS_PTRACE"];
    const result=await service.reconcile();
    expect(result).toMatchObject({changed:true,attachments:0,disabled:true,degraded:true});
    expect(exportedPolicy(service.policyEnv).attachments).toEqual([]);
  });
  it("withdraws a fresh changed managed subnet instead of preserving the old lease grant",async()=>{
    const now=Date.now();
    const freshSubnet={...row,status:"Active",uplinkMode:"ManagedSharedUplink",
      lanInterface:"eth0",addressMode:"DHCP",staticAddress:null,staticGateway:null,
      configurationRevision:2,
      gate:{...row.gate,agentVersion:"gate-l2-v4",
        observedLanAt:new Date(now),
        observedLan:{protocol:1,gateId,physicalInterface:"eth0",
          bridge:managedBridgeName(gateId,"eth0"),
          networkCidr:"192.168.60.0/24",gateway:"192.168.60.1",
          state:"Ready",observedAt:new Date(now).toISOString(),
          agentVersion:"gate-l2-v4",
          segmentId:createHash("sha256")
            .update(gateId+":eth0:192.168.60.0/24").digest("hex").slice(0,24)},
        observedL2Diagnostic:{authorizationLease:{issuedAtMs:now-1000,
          grants:[{attachmentId,tenantId,gateId,singleAppId:appId,networkId,
            macAddress:row.macAddress,configurationRevision:2}]}}}};
    const record={attachmentId,tenantId,singleAppId:appId,gateId,networkName,
      overlayCidr:"10.200.42.0/24",lanCidr:"192.168.50.0/24",
      gatewayOverlayIp:"10.200.42.20",macAddress:row.macAddress,
      configurationRevision:2,uplinkMode:"ManagedSharedUplink",addressMode:"DHCP",
      staticAddress:null,staticGateway:null};
    const {service,prisma}=fixture("true",[freshSubnet]);
    service.policyEnv=[
      "RESOURCEPORTAL_REMOTE_LAN_NODES_B64="+
        Buffer.from(JSON.stringify({version:1,attachments:[record]})).toString("base64"),
      "RP_REMOTE_LAN_NODE_ENABLED=true",
    ];
    service.capabilities=["CAP_NET_ADMIN","CAP_SYS_ADMIN","CAP_SYS_PTRACE"];
    const result=await service.reconcile();
    expect(result).toMatchObject({changed:true,attachments:0,disabled:true,degraded:true});
    expect(exportedPolicy(service.policyEnv).attachments).toEqual([]);
    expect(prisma.remoteLanAttachment.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where:expect.objectContaining({id:attachmentId}),
      data:{lastError:"Managed Gate LAN subnet changed"},
    }));
  });
  it("keeps an accepted row authorized when clearing an old lastError write fails",async()=>{
    const rowToClear={...row,status:"Provisioning",uplinkMode:"DedicatedUnnumbered",
      configurationRevision:1,lastError:"Gate is not ready"};
    const {service,prisma}=fixture("true",[rowToClear]);
    prisma.remoteLanAttachment.updateMany.mockRejectedValueOnce(new Error("temporary write failure"));
    const result=await service.reconcile();
    expect(result).toMatchObject({changed:true,attachments:1,disabled:false});
    expect(exportedPolicy(service.policyEnv).attachments.map(i=>i.attachmentId))
      .toEqual([attachmentId]);
    expect(prisma.remoteLanAttachment.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({
      data:{lastError:"Remote LAN authorization is invalid"},
    }));
  });
});
