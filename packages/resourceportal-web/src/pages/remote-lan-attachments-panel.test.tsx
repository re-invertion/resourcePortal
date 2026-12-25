import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RemoteLanAttachmentsPanel, availableRemoteLanApps } from "./remote-lan-attachments-panel";
import type { Topology } from "./tenant-networking-graph";
import { apiRequest } from "../api/client";

vi.mock("../api/client", () => ({ apiRequest: vi.fn() }));
const mockRequest = vi.mocked(apiRequest);
const gateId = "aaaaaaaa-bbbb-4ccc-8ddd-bbbbbbbbbbbb";
const networkId = "aaaaaaaa-bbbb-4ccc-8ddd-cccccccccccc";
const appId = "aaaaaaaa-bbbb-4ccc-8ddd-aaaaaaaaaaaa";
const attachmentId = "aaaaaaaa-bbbb-4ccc-8ddd-dddddddddddd";
const topology = {
  networks: [{id:networkId,name:"isolated",status:"Ready"}],
  gates: [{id:gateId,name:"customer-rp-gate",status:"Ready",revokedAt:null}],
  appGroups: [{id:appId,name:"sensors",hasPendingChanges:false,
    singleApps:[{id:appId,name:"sensor-app",
      networkAttachments:[{id:attachmentId,networkId,address:"10.200.42.12"}]}]}],
} as unknown as Topology;
const root="/api/tenants/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/networking/lan-attachments";
const record={
  id:attachmentId, singleAppId:appId,networkId,gateId,lanInterface:"eth1",
  lanCidr:"192.168.50.0/24",macAddress:"02:aa:bb:cc:dd:ee",status:"Pending",
  dhcpAddress:null,
};
beforeEach(()=>{
  mockRequest.mockReset();
  mockRequest.mockImplementation(async (path, init)=>{
    if (path===root && (!init?.method || init.method==="GET")) return [] as never;
    if (path===root && init?.method==="POST") return record as never;
    if (path===root+"/"+attachmentId && init?.method==="DELETE") return record as never;
    throw new Error("Unexpected route: "+path);
  });
});
describe("Remote LAN Attachments tenant UI",()=>{
  it("only offers applications with attached tenant Networks",()=>{
    const apps=availableRemoteLanApps(topology);
    expect(apps).toEqual([{id:appId,label:"sensors / sensor-app",networkIds:[networkId]}]);
    expect(availableRemoteLanApps({...topology,appGroups:[]})).toEqual([]);
  });
  it("creates Pending LAN connection for a dedicated unnumbered physical interface",async()=>{
    render(<RemoteLanAttachmentsPanel tenantId="aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" topology={topology} />);
    const app=screen.getByLabelText(/^Application\s*\*?$/);
    fireEvent.change(app,{target:{value:appId}});
    fireEvent.change(screen.getByLabelText(/^Application Network\s*\*?$/),{target:{value:networkId}});
    fireEvent.change(screen.getByLabelText(/^RP Gate\s*\*?$/),{target:{value:gateId}});
    fireEvent.change(screen.getByLabelText(/^Dedicated Gate LAN interface\s*\*?$/),{target:{value:"eth1"}});
    fireEvent.change(screen.getByLabelText(/^Expected customer DHCP subnet\s*\*?$/),{target:{value:"192.168.50.0/24"}});
    fireEvent.click(screen.getByRole("button",{name:"Create LAN Attachment"}));
    await waitFor(()=>expect(mockRequest).toHaveBeenCalledWith(root, {
      method:"POST",
      body:{singleAppId:appId,networkId,gateId,lanInterface:"eth1",lanCidr:"192.168.50.0/24"},
    }));
  });
  it("creates a managed Static attachment only from a fresh observed Gate subnet",async()=>{
    const managed:Topology={
      ...topology,
      gates:[{...topology.gates[0],agentVersion:"gate-l2-v2",
        observedLanAt:new Date().toISOString(),
        observedLan:{protocol:1,gateId,segmentId:"a".repeat(24),
          physicalInterface:"eth0",bridge:"rp-gb-1234abcd",
          networkCidr:"192.168.50.0/24",gateway:"192.168.50.1",state:"Ready",
          observedAt:new Date().toISOString(),agentVersion:"gate-l2-v2"}}
      ]
    };
    render(<RemoteLanAttachmentsPanel tenantId="aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
      topology={managed}/>);
    fireEvent.change(screen.getByLabelText("LAN uplink mode"),{target:{value:"ManagedSharedUplink"}});
    fireEvent.change(screen.getByLabelText(/^Application\s*\*?$/),{target:{value:appId}});
    fireEvent.change(screen.getByLabelText(/^Application Network\s*\*?$/),{target:{value:networkId}});
    fireEvent.change(screen.getByLabelText(/^RP Gate\s*\*?$/),{target:{value:gateId}});
    expect(screen.getByDisplayValue("192.168.50.0/24")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Address assignment"),{target:{value:"Static"}});
    fireEvent.change(screen.getByLabelText(/^Static IPv4 address\/prefix\s*\*?$/),
      {target:{value:"192.168.50.45/24"}});
    fireEvent.click(screen.getByRole("button",{name:"Create LAN Attachment"}));
    await waitFor(()=>expect(mockRequest).toHaveBeenCalledWith(root,{
      method:"POST",body:{singleAppId:appId,networkId,gateId,
        lanInterface:"eth0",lanCidr:"192.168.50.0/24",
        uplinkMode:"ManagedSharedUplink",addressMode:"Static",
        staticAddress:"192.168.50.45/24",staticGateway:"192.168.50.1"}
    }));
  });
  it("offers safe managed addressing changes with an audited PATCH request",async()=>{
    mockRequest.mockImplementation(async (path,init)=>{
      if(path===root && !init?.method) return [{...record,
        uplinkMode:"ManagedSharedUplink",addressMode:"Static",
        staticAddress:"192.168.50.45/24",staticGateway:"192.168.50.1"}] as never;
      if(path===root+"/"+attachmentId+"/addressing" && init?.method==="PATCH")
        return record as never;
      throw new Error("Unknown route "+path);
    });
    render(<RemoteLanAttachmentsPanel tenantId="aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" topology={topology}/>);
    const edit=await screen.findByRole("button",{name:"Edit IP"});
    fireEvent.click(edit);
    fireEvent.change(screen.getByLabelText("Edit address assignment"),{target:{value:"DHCP"}});
    fireEvent.click(screen.getByRole("button",{name:"Save IP settings"}));
    await waitFor(()=>expect(mockRequest).toHaveBeenCalledWith(root+"/"+attachmentId+"/addressing",{
      method:"PATCH",body:{addressMode:"DHCP"}
    }));
  });
  it("#399 §9 distinguishes desired L2 grant from unverified observed connection and preserves management warnings", async () => {
    mockRequest.mockImplementation(async(path)=> {
      if(path===root) return [{...record,lastError:"Gate heartbeat expired"}] as never;
      throw new Error("Unexpected route");
    });
    render(<RemoteLanAttachmentsPanel tenantId="aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" topology={topology}/>);
    const list = await screen.findByLabelText("Existing LAN Attachments");
    expect(within(list).getByText(/Desired L2 grant:/)).toBeTruthy();
    expect(within(list).getByText(/Observed connection:/)).toBeTruthy();
    expect(within(list).getByText(/No confirmed active grant/)).toBeTruthy();
    expect(within(list).getByText(/Authorization not verified/)).toBeTruthy();
    expect(within(list).getByText(/Latest connection error: Gate heartbeat expired/)).toBeTruthy();
    expect(screen.getByText(/Never select the Gate's management interface/)).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("Select an application first");
    expect(screen.getByRole("button", {name:"Create LAN Attachment"}).hasAttribute("disabled")).toBe(true);
    for (const name of ["Application", "Application Network", "RP Gate", "Dedicated Gate LAN interface", "Expected customer DHCP subnet"]) {
      expect(screen.getByLabelText(new RegExp("^" + name + "\\s*\\*?$")).hasAttribute("required")).toBe(true);
    }
  });

  it("refreshes Pending/Provisioning attachments without clearing the form and stops after settle",async()=>{
    vi.useFakeTimers();
    let calls=0;
    mockRequest.mockImplementation(async(path)=>{
      if(path===root){ calls++; return [{...record,status:"Provisioning"}] as never; }
      throw new Error("Unknown route");
    });
    try{
      const view=render(<RemoteLanAttachmentsPanel tenantId="aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" topology={topology} />);
      await act(async()=>{await Promise.resolve();});
      const initial=calls;
      const subnet=screen.getByLabelText(/Expected customer DHCP subnet/i);
      fireEvent.change(subnet,{target:{value:"192.168.50.0/24"}});
      await act(async()=>{await vi.advanceTimersByTimeAsync(5_000);});
      expect(calls).toBeGreaterThan(initial);
      expect((subnet as HTMLInputElement).value).toBe("192.168.50.0/24");
      mockRequest.mockImplementation(async(path)=>{
        if(path===root){ calls++; return [{...record,status:"Active"}] as never; }
        throw new Error("Unknown route");
      });
      await act(async()=>{await vi.advanceTimersByTimeAsync(5_000);});
      const settled=calls;
      await act(async()=>{await vi.advanceTimersByTimeAsync(20_000);});
      expect(calls).toBe(settled);
      view.unmount();
    }finally{vi.useRealTimers();}
  });
  it("pauses polling in a hidden tab and resumes when visible",async()=>{
    vi.useFakeTimers();
    let hidden=false;
    let calls=0;
    Object.defineProperty(document,"hidden",{configurable:true,get:()=>hidden});
    mockRequest.mockImplementation(async(path)=>{
      if(path===root){ calls++; return [{...record,status:"Provisioning"}] as never; }
      throw new Error("Unknown route");
    });
    try{
      const view=render(<RemoteLanAttachmentsPanel tenantId="aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" topology={topology} />);
      await act(async()=>{await Promise.resolve();});
      const initial=calls;
      hidden=true;
      document.dispatchEvent(new Event("visibilitychange"));
      await act(async()=>{await vi.advanceTimersByTimeAsync(20_000);});
      expect(calls).toBe(initial);
      hidden=false;
      document.dispatchEvent(new Event("visibilitychange"));
      await act(async()=>{await vi.advanceTimersByTimeAsync(1);});
      expect(calls).toBeGreaterThan(initial);
      view.unmount();
    }finally{
      Object.defineProperty(document,"hidden",{configurable:true,value:false});
      vi.useRealTimers();
    }
  });
  it("does not overlap polling requests and stops on unmount",async()=>{
    vi.useFakeTimers();
    let calls=0;
    let release: ((value:unknown)=>void) | undefined;
    mockRequest.mockImplementation((path)=>{
      if(path!==root) throw new Error("Unknown route");
      calls++;
      if(calls===1) return Promise.resolve([{...record,status:"Provisioning"}]) as never;
      return new Promise(resolve=>{release=resolve;}) as never;
    });
    try{
      const view=render(<RemoteLanAttachmentsPanel tenantId="aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" topology={topology} />);
      await act(async()=>{await Promise.resolve();});
      await act(async()=>{await vi.advanceTimersByTimeAsync(5_000);});
      expect(calls).toBe(2);
      await act(async()=>{await vi.advanceTimersByTimeAsync(20_000);});
      expect(calls).toBe(2);
      view.unmount();
      await act(async()=>{release?.([{...record,status:"Provisioning"}]); await Promise.resolve();});
      await act(async()=>{await vi.advanceTimersByTimeAsync(20_000);});
      expect(calls).toBe(2);
    }finally{vi.useRealTimers();}
  });
  it("shows the persisted Pending reason in the LAN panel",async()=>{
    mockRequest.mockImplementation(async(path)=>{
      if(path===root) return [{...record,lastError:"Gate is not ready"}] as never;
      throw new Error("Unknown route");
    });
    render(<RemoteLanAttachmentsPanel tenantId="aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" topology={topology} />);
    expect(await screen.findByText("Latest connection error: Gate is not ready")).toBeTruthy();
  });
  it("tracks MAC, DHCP and revocation without inventing an Active lease",async()=>{
    mockRequest.mockImplementation(async(path,init)=>{
      if(path===root) return [record] as never;
      if(path===root+"/"+attachmentId && init?.method==="DELETE") return record as never;
      throw new Error("Unknown route");
    });
    render(<RemoteLanAttachmentsPanel tenantId="aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" topology={topology} />);
    const list=await screen.findByLabelText("Existing LAN Attachments");
    expect(within(list).getByText(/awaiting lease/)).toBeTruthy();
    expect(within(list).getByText("Pending")).toBeTruthy();
    fireEvent.click(within(list).getByRole("button",{name:"Revoke"}));
    await waitFor(()=>expect(mockRequest).toHaveBeenCalledWith(root+"/"+attachmentId,{method:"DELETE"}));
  });
});
