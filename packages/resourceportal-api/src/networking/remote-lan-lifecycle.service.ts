import { remoteLanAuthorizationExpiry } from "./remote-lan-authorization-lease";
import {REMOTE_LAN_PROOF_MAX_AGE_MS} from "./remote-lan-proof-age";
import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import {spawn} from "node:child_process";
import {parseNodeLanServiceLogs,type NodeLanSnapshot} from "./remote-lan-proof-logs";
import {validateLanActivationProof,type GateLanProof} from "./remote-lan-activation-proof";
import { PrismaService } from "../prisma/prisma.service";
import {verifiedManagedLan} from "./remote-lan-addressing";

/**
 * Desired-state handoff, not DHCP proof. A Pending attachment can only enter
 * Provisioning after an explicitly certified L2 Gate is ready. DHCP lease
 * evidence from both authenticated peers is required separately for Active.
 *
 * Revoking can be acknowledged only after a newer Gate applied-state
 * checkpoint AND a successful fresh empty reconcile from every Swarm node.
 */
@Injectable()
export class RemoteLanLifecycleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  async reconcile() {
    if (this.config.get<string>("REMOTE_LAN_L2_ENABLED") !== "true")
      return { provisioned: 0, waiting: 0, disabled: true };

    const pending = await this.prisma.remoteLanAttachment.findMany({
      where: { status: "Pending" },
      include: {
        gate: true,
        network: true,
        singleApp: {
          include: { appGroup: true,
            networkAttachments: true },
        },
      },
    });
    let provisioned = 0;
    let waiting = 0;
    for (const row of pending) {
      let managedReason: string | null = null;
      if(row.uplinkMode==="ManagedSharedUplink") {
        try {
          const observed=verifiedManagedLan(row.gateId,row.lanInterface,
            row.gate.observedLan,row.gate.observedLanAt);
          if(observed.networkCidr!==row.lanCidr)
            managedReason="Managed Gate LAN subnet changed";
        } catch { managedReason="Gate LAN observation is missing or stale"; }
      }
      const reason = managedReason ??
        (row.gate.tenantId !== row.tenantId ||
         row.network.tenantId !== row.tenantId ||
         row.singleApp.appGroup.tenantId !== row.tenantId
          ? "Tenant authorization is invalid" :
        row.gate.revokedAt !== null ? "Gate is revoked" :
        row.gate.status !== "Ready" ? "Gate is not ready" :
        !["gate-l2-v3","gate-l2-v4"].includes(row.gate.agentVersion ?? "")
          ? "Gate is not certified for Remote LAN" :
        row.network.status !== "Ready" ? "Tenant Network is not ready" :
        row.singleApp.pendingDeletion || row.singleApp.desiredReplicas !== 1
          ? "Application is not ready for Remote LAN" :
        !row.singleApp.networkAttachments.some(link => link.networkId === row.networkId)
          ? "Application is not attached to the Network" :
        // Dedicated unnumbered LAN handoffs have NO routable Gate-side
        // prefix to report. The Gate enforces the physical link boundary.
        !row.gate.serverTunnelAddress || !row.gate.clientTunnelAddress
          ? "Gate LAN tunnel is not configured" : null);
      if (reason) {
        waiting += 1;
        if ((row.lastError ?? null) !== reason)
          await this.prisma.remoteLanAttachment.updateMany({
            where: {
              id: row.id, tenantId: row.tenantId, status: "Pending",
              lastError: row.lastError ?? null,
              ...(row.configurationRevision === undefined
                ? {} : { configurationRevision: row.configurationRevision }),
            },
            data: { lastError: reason },
          });
        continue;
      }
      const claimed = await this.prisma.remoteLanAttachment.updateMany({
        where: { id: row.id, tenantId: row.tenantId, status: "Pending" },
        data: {
          status: "Provisioning",
          lastError: null,
          dhcpAddress: null,
          leaseExpiresAt: null,
        },
      });
      if (claimed.count === 1) provisioned += 1;
    }
    return { provisioned, waiting, disabled: false };
  }

  private docker(args:string[]):Promise<string> {
    const context=this.config.get<string>("DOCKER_CONTEXT");
    return new Promise((resolve,reject)=>{
      const child=spawn("docker",context?["--context",context,...args]:args,
        {stdio:["ignore","pipe","pipe"]});
      let stdout="",stderr="",settled=false;
      const finish=(error?:Error)=>{
        if(settled)return;
        settled=true;
        clearTimeout(timer);
        if(error)reject(error);else resolve(stdout.trim());
      };
      const timer=setTimeout(()=>{
        stderr+=(stderr?"\n":"")+"docker command timed out";
        child.kill("SIGTERM");
      },15_000);
      let outputSize=0;
      const collect=(target:"stdout"|"stderr")=>(chunk:Buffer)=>{
        outputSize+=chunk.length;
        if(outputSize>2_000_000){
          child.kill("SIGTERM");
          stderr+=(stderr?"\n":"")+"output limit exceeded";
          return;
        }
        if(target==="stdout")stdout+=chunk.toString();
        else stderr+=chunk.toString();
      };
      child.stdout.on("data",collect("stdout"));
      child.stderr.on("data",collect("stderr"));
      child.on("error",error=>finish(new Error("Remote LAN observation Docker read failed: "+error.message)));
      child.on("close",(code,signal)=>{
        if(code!==0)finish(new Error("Remote LAN observation Docker read failed: "+
          (stderr.trim()||(signal?"signal "+signal:String(code)))));
        else finish();
      });
    });
  }

  /**
   * Only the privileged Swarm global node agent may emit these Docker
   * service logs; only the enrolled Gate bearer may populate observedL2.
   * Both must match current DB revision and the current successful task
   * cycle before any attachment becomes Active.
   */
  async reconcileActivation(nodePolicyHealthy=true){
    if(this.config.get<string>("REMOTE_LAN_L2_ENABLED")!=="true")
      return {activated:0,revoked:0,degraded:0,disabled:true};
    const rows=await this.prisma.remoteLanAttachment.findMany({
      where:{status:{in:["Provisioning","Active","Revoking"]}},
      include:{gate:true,network:true,
        singleApp:{include:{appGroup:true,networkAttachments:true}}},
    });
    if(!rows.length)return {activated:0,revoked:0,degraded:0,disabled:false};
    const stack=this.config.get<string>("RESOURCEPORTAL_CONTROL_PLANE_STACK_NAME",
      "resourceportal-control-plane");
    if(!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(stack))
      throw new Error("Invalid node agent Swarm service identity");
    const service=stack+"_remote-lan-node";
    const now=Date.now();
    let nodes:NodeLanSnapshot[]=[];
    let nodeProofsReady=false;
    if(nodePolicyHealthy){
      try{
        const taskLines=(await this.docker(["service","ps","--no-trunc",
          "--filter","desired-state=running","--format",
          "{{.ID}} {{.CurrentState}}",service])).split(/\r?\n/).filter(Boolean);
        const taskIds=taskLines.map(line=>{
          const match=line.match(/^([a-z0-9]{12,64})\s+Running(?:\s|$)/);
          if(!match)throw new Error("Node agent Swarm rollout is not converged");
          return match[1];
        });
        const logs=await this.docker(["service","logs","--timestamps","--since","45s",
          "--tail","5000",service]);
        nodes=parseNodeLanServiceLogs(logs,taskIds,now);
        nodeProofsReady=true;
      }catch{/* A missing node or Docker outage must demote Active, not keep stale evidence. */}
    }
    let activated=0,revoked=0,degraded=0;
    for(const row of rows) {
      const gate=row.gate;
      const gateFresh=gate.tenantId===row.tenantId&&
        ["gate-l2-v3","gate-l2-v4"].includes(gate.agentVersion ?? "")&&gate.status==="Ready"&&
        !gate.revokedAt&&gate.observedL2At!==null&&
        now-gate.observedL2At.getTime()<=REMOTE_LAN_PROOF_MAX_AGE_MS&&
        gate.observedL2At.getTime()<=now+5000&&
        Array.isArray(gate.observedL2);
      const gateProofs=gateFresh ? gate.observedL2 as unknown as GateLanProof[] : [];
      if(row.status==="Revoking"){
        // The Gate attests that it applied a policy AFTER the revocation,
        // and all current node agents attest to an empty kernel grant.
        // Missing node, stale heartbeat or stale Gate apply ACK keeps the
        // durable Revoking record; never infer cleanup from desired state.
        const cutoff=row.updatedAt.getTime();
        const gateRemoved=gateFresh&&gate.observedL2AppliedAt!==null&&
          gate.observedL2AppliedAt.getTime()>=cutoff&&
          gate.observedL2At!.getTime()>=gate.observedL2AppliedAt.getTime()&&
          !gateProofs.some(p=>p.attachmentId===row.id);
        const nodesRemoved=nodeProofsReady&&nodes.every(n=>n.cleanupComplete&&
          n.observedAtMs>=cutoff&&!n.attachmentIds.includes(row.id));
        if(gateRemoved&&nodesRemoved){
          const claimed=await this.prisma.remoteLanAttachment.updateMany({
            where:{id:row.id,tenantId:row.tenantId,status:"Revoking",
              configurationRevision:row.configurationRevision},
            data:{status:"Revoked",dhcpAddress:null,leaseExpiresAt:null,
              lastVerifiedAt:new Date(now),lastError:null},
          });
          revoked+=claimed.count;
        }
        continue;
      }
      let result:ReturnType<typeof validateLanActivationProof>|null=null;
      let reason="Authenticated LAN evidence not verified";
      try {
        if(!nodeProofsReady||!gateFresh||row.network.status!=="Ready"||
          row.network.tenantId!==row.tenantId||
          row.singleApp.appGroup.tenantId!==row.tenantId||
          row.singleApp.pendingDeletion||row.singleApp.desiredReplicas!==1||
          !row.singleApp.networkAttachments.some(n=>n.networkId===row.networkId))
          throw new Error("Gate, tenant app or network authorization is not ready");
        const matchingGate=gateProofs.filter(p=>p.attachmentId===row.id);
        const matchingNode=nodes.flatMap(n=>n.proofs)
          .filter(p=>p.attachmentId===row.id);
        if(matchingGate.length!==1||matchingNode.length!==1)
          throw new Error(matchingGate.length!==1
            ? "Gate L2 proof missing or ambiguous"
            : "Node L2 proof missing or ambiguous");
        const proof=matchingNode[0];
        // The node's own successful reconciliation must include the
        // attachment. A stale proof from an earlier cycle is not enough.
        if(!nodes.some(n=>n.attachmentIds.includes(row.id)&&
          n.proofs.includes(proof)))
          throw new Error("Node attachment proof is not in the current cycle");
        result=validateLanActivationProof({
          attachmentId:row.id,tenantId:row.tenantId,
          singleAppId:row.singleAppId,gateId:row.gateId,
          configurationRevision:row.configurationRevision,
          macAddress:row.macAddress,lanCidr:row.lanCidr,
          addressMode:row.addressMode as "DHCP"|"Static",
          staticAddress:row.staticAddress,staticGateway:row.staticGateway,
          status:"Provisioning",
        },proof,matchingGate[0],now);
      }catch(error){
        // Only a closed set of stable categories is persisted: never expose
        // untrusted Docker output, tenant identifiers, host paths, tokens or
        // policy JSON. Distinct reasons keep a stalled DHCP or node proof
        // diagnosable instead of collapsing into one generic message.
        const safeReasons: Record<string,string> = {
          "Gate L2 proof missing or ambiguous": "Gate L2 proof missing or ambiguous",
          "Node L2 proof missing or ambiguous": "Node L2 proof missing or ambiguous",
          "Node attachment proof is not in the current cycle":
            "Node attachment proof is not in the current cycle",
          "Stale, foreign or wrong-revision L2 observation":
            "LAN proof is stale, foreign or from a different revision",
          "L2 dataplane or independent observer is not ready":
            "LAN dataplane or independent observer is not ready",
          "Node address is not a usable host in the granted LAN":
            "LAN address is not a usable host in the granted subnet",
          "No fresh independently observed DHCP lease":
            "DHCP lease not observed or expired",
          "Static address or source-specific gateway policy not proven":
            "Static address or gateway policy not proven",
          "Attachment has no valid activation identity":
            "LAN attachment activation identity is invalid",
        };
        const message = error instanceof Error ? error.message : "";
        if (safeReasons[message]) reason = safeReasons[message];
        else if(!nodeProofsReady)reason="Node reconciliation evidence unavailable";
        else if(!gateFresh)reason="Gate L2 observation missing or stale";
      }
      if(result){
        const claimed=await this.prisma.remoteLanAttachment.updateMany({
          where:{id:row.id,tenantId:row.tenantId,
            status:{in:["Provisioning","Active"]},
            configurationRevision:row.configurationRevision},
          data:{status:"Active",dhcpAddress:result.address,
            leaseExpiresAt:result.leaseExpiresAt,
            lastVerifiedAt:new Date(now),lastError:null},
        });
        if(row.status!=="Active")activated+=claimed.count;
      }else if(row.status==="Provisioning"){
        if(row.lastError!==reason)
          await this.prisma.remoteLanAttachment.updateMany({
            where:{id:row.id,tenantId:row.tenantId,status:"Provisioning",
              configurationRevision:row.configurationRevision},
            data:{lastError:reason},
          });
      }else if(row.status==="Active"){
        // A transient API/worker outage must not turn an already authorized
        // v4 data path into Provisioning. Local Gate/Swarm enforcement carries
        // a separately bounded lease; this never promotes new attachments.
        const nodeStillOwned = !nodeProofsReady || (() => {
          // Fresh, explicit negative node evidence is a local data-plane
          // failure, NOT an API outage. It must never be hidden by a Gate
          // authorization lease.
          const peers=nodes.flatMap(n=>n.proofs).filter(p=>p.attachmentId===row.id);
          if(peers.length!==1) return false;
          const p=peers[0];
          return p.source==="node-agent" &&
            p.tenantId===row.tenantId && p.singleAppId===row.singleAppId &&
            p.gateId===row.gateId &&
            p.configurationRevision===row.configurationRevision &&
            p.macAddress.toLowerCase()===row.macAddress.toLowerCase() &&
            p.appLinkOwned && p.appLinkUp && p.overlayPeerMatched &&
            p.dockerDefaultPreserved &&
            p.observedAtMs >= now-REMOTE_LAN_PROOF_MAX_AGE_MS &&
            p.observedAtMs <= now+5_000;
        })();
        const permitted = gate.revokedAt === null &&
          gate.status === "Ready" &&
          row.network.status === "Ready" &&
          row.network.tenantId === row.tenantId &&
          row.singleApp.appGroup.tenantId === row.tenantId &&
          !row.singleApp.pendingDeletion &&
          row.singleApp.desiredReplicas === 1 &&
          row.singleApp.networkAttachments.some(n => n.networkId === row.networkId) &&
          nodeStillOwned &&
          (!nodeProofsReady || !gateFresh) &&
          remoteLanAuthorizationExpiry({ ...gate, gateId:gate.id }, {
            attachmentId:row.id,tenantId:row.tenantId,gateId:row.gateId,
            singleAppId:row.singleAppId,networkId:row.networkId,
            macAddress:row.macAddress,configurationRevision:row.configurationRevision,
          },now)!==null;
        if(permitted) {
          // Deliberately keep the previous DHCP-bound identity; do not alter
          // lastVerifiedAt and do not report a fabricated successful proof.
          continue;
        }
        const claimed=await this.prisma.remoteLanAttachment.updateMany({
          where:{id:row.id,tenantId:row.tenantId,status:"Active",
            configurationRevision:row.configurationRevision},
          data:{status:"Provisioning",dhcpAddress:null,
            leaseExpiresAt:null,lastVerifiedAt:null,
            lastError:"Authenticated LAN dataplane evidence expired"},
        });
        degraded+=claimed.count;
      }
    }
    return {activated,revoked,degraded,disabled:false};
  }
}
