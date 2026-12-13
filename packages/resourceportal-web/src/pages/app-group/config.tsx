import { useCallback, useEffect, useState } from "react";
import { apiRequest } from "../../api/client";
import { Button, Card, ConfirmActionButton, DataTable, Dialog, EmptyState, Field, FileIcon, KeyIcon, LockIcon, PlusIcon, SectionHeader, Select, Textarea, TextInput, TrashIcon } from "../../components/design-system";
import { toast } from "../../components/toast";
import { formatDate, idOf, items, text, useApi } from "../../hooks/use-api";
import { useUnsavedFormGuard } from "../../hooks/use-unsaved-form-guard";

type Kind = "variables" | "secrets" | "configs";
type Item = Record<string, unknown>;
const fileLanguage = (name: string) => {
  const ext=name.split(".").pop()?.toLowerCase();
  if(ext==="json"||ext==="jsonc") return "json";
  if(ext==="yml"||ext==="yaml") return "yaml";
  if(ext==="xml"||ext==="html") return "xml";
  if(ext==="sh"||ext==="bash") return "shell";
  if(ext==="js"||ext==="ts"||ext==="css") return ext;
  return "plain text";
};
export function ConfigCodePreview({filename,content}:{filename:string;content:string}){
  const language=fileLanguage(filename);
  const tokenPattern=language==="json" ? /(\"(?:\\.|[^"\\])*\"\s*:|\"(?:\\.|[^"\\])*\"|\b(?:true|false|null|-?\d+(?:\.\d+)?)\b)/g : /(#.*$|\b(?:true|false|null|enabled|disabled)\b|\b\d+\b)/gm;
  const parts=content.split(tokenPattern);
  return <div><p className="mb-2 text-xs text-[#5B6678]">Syntax: {language}</p><pre data-testid="config-code-preview" className="max-h-[60vh] overflow-auto rounded-lg bg-[#101827] p-4 text-sm leading-6 text-[#E7EDF7]"><code>{parts.map((part,index)=><span key={index} className={part.startsWith("#")?"text-[#89BB99]":part.startsWith('"')?(part.trimEnd().endsWith(":")?"text-[#85C2FF]":"text-[#F0BB81]"):/^(true|false|null|\d+)/.test(part)?"text-[#D0A4FF]":""}>{part}</span>)}</code></pre></div>;
}

const meta = {
  variables: { title: "Variables", description: "Reusable non-sensitive values exposed to applications by attachment.", icon: <KeyIcon size={18}/> },
  secrets: { title: "Secrets", description: "Sensitive values. Secret contents are never shown after creation.", icon: <LockIcon size={18}/> },
  configs: { title: "Configs", description: "Reusable configuration files attached to application paths.", icon: <FileIcon size={18}/> },
} as const;

function ResourcePanel({ root, kind, onDirtyChange }: { root: string; kind: Kind; onDirtyChange: (kind: Kind, dirty: boolean) => void }) {
  const query = useApi<unknown>(`${root}/${kind}`); const [open,setOpen]=useState(false);const [preview,setPreview]=useState<Item>(); const [editing,setEditing]=useState<Item>(); const [name,setName]=useState(""); const [description,setDescription]=useState(""); const [value,setValue]=useState(""); const [type,setType]=useState("Text"); const [fileName,setFileName]=useState(""); const [working,setWorking]=useState(false); const [confirmCancel,setConfirmCancel]=useState(false);
  const [initial,setInitial]=useState("");
  const snapshot=JSON.stringify({name,description,value,type,fileName});
  const modified=open && snapshot!==initial;
  useEffect(()=>{onDirtyChange(kind,modified);return ()=>onDirtyChange(kind,false);},[kind,modified,onDirtyChange]);
  function cancel(){if(working)return;if(modified){setConfirmCancel(true);return;}setOpen(false);}
  const rows=items<Item>(query.data);
  function begin(item?: Item){setEditing(item);setName(text(item?.name,""));setDescription(text(item?.description,""));setValue(kind==="variables"?text(item?.value,""):kind==="configs"?text(item?.content,""):"");setType(text(item?.type,"Text"));setFileName(text(item?.fileName,""));setInitial(JSON.stringify({name:text(item?.name,""),description:text(item?.description,""),value:kind==="variables"?text(item?.value,""):kind==="configs"?text(item?.content,""):"",type:text(item?.type,"Text"),fileName:text(item?.fileName,"")}));setOpen(true);}
  // Variables and configs may intentionally contain an empty string; only a new secret needs a value.
  const valueRequired = kind === "secrets" && !editing;
  const invalidRequired = !name.trim() || (valueRequired && !value.length);
  async function save(){if(invalidRequired)return;setWorking(true);try{let body:Record<string,unknown>;if(kind==="variables")body={name,description:description||undefined,value};else if(kind==="secrets")body={name,description:description||undefined,type,fileName:fileName||undefined,...(!editing||value?{value}: {})};else body={name,description:description||undefined,content:value};const id=editing?idOf(editing):"";await apiRequest(`${root}/${kind}${id?`/${encodeURIComponent(id)}`:""}`,{method:id?"PATCH":"POST",body});setOpen(false);await query.reload();toast.success(`${kind.slice(0,-1)} ${id?"updated":"created"}.`);}catch(cause){toast.errorFrom(cause,"The request could not be completed.");}finally{setWorking(false);}}
  async function remove(item:Item){try{await apiRequest(`${root}/${kind}/${encodeURIComponent(idOf(item))}`,{method:"DELETE"});await query.reload();toast.success(`${kind.slice(0,-1)} deleted.`);}catch(cause){toast.errorFrom(cause,"Delete failed.");}}
  const m=meta[kind];
  return <Card className="overflow-hidden"><div className="flex flex-col gap-3 border-b border-[#E1E7F0] px-5 py-4 sm:flex-row sm:items-start sm:justify-between"><div className="flex gap-3"><span className="mt-0.5 text-[#1769E0]">{m.icon}</span><div><h3 className="text-base font-semibold">{m.title}</h3><p className="mt-0.5 text-[13px] text-[#5B6678]">{m.description}</p></div></div><Button size="sm" onClick={()=>begin()}><PlusIcon size={15}/>Add</Button></div>{open?<div className="grid gap-4 border-b border-[#E1E7F0] bg-[#F8FAFD] p-5 md:grid-cols-2"><Field label="Name" required><TextInput value={name} onChange={e=>setName(e.target.value)}/></Field><Field label="Description"><TextInput value={description} onChange={e=>setDescription(e.target.value)}/></Field>{kind==="secrets"?<><Field label="Type"><Select value={type} onChange={e=>setType(e.target.value)}><option value="Text">Text</option><option value="Binary">Binary</option></Select></Field>{type==="Binary"?<Field label="File name"><TextInput value={fileName} onChange={e=>setFileName(e.target.value)}/></Field>:null}</>:null}<div className="md:col-span-2"><Field label={kind==="configs"?"Content":kind==="secrets"?(editing?"New value (optional)":"Value"):"Value"} required={valueRequired}><Textarea value={value} onChange={e=>setValue(e.target.value)} className="min-h-28"/></Field></div><div className="flex gap-2 md:col-span-2"><Button variant="primary" disabled={working||invalidRequired} onClick={()=>void save()}>{working?"Saving…":editing?"Save changes":"Create"}</Button><Button disabled={working} onClick={cancel}>Cancel</Button></div></div>:null}{query.error?<div role="alert" className="p-5 text-sm text-[#C42B1C]">{m.title} could not be loaded. Existing items may still exist. <Button size="sm" onClick={()=>void query.reload()}>Retry {m.title.toLowerCase()}</Button></div>:<DataTable embedded loading={query.loading} columns={[{key:"name",label:"Name"},{key:"description",label:"Description"},{key:"updated",label:"Updated"},{key:"actions",label:""}]} rows={rows.map(item=>({key:idOf(item),cells:{name:kind==="configs"?<button className="font-semibold text-[#0F56A7] underline" onClick={()=>setPreview(item)}>{text(item.name)}</button>:<strong>{text(item.name)}</strong>,description:text(item.description,"—"),updated:formatDate(item.updatedAt ?? item.createdAt),actions:<div className="flex justify-end gap-2"><Button size="sm" variant="ghost" onClick={()=>begin(item)}>Edit</Button><ConfirmActionButton size="sm" triggerVariant="ghost" ariaLabel={`Delete ${text(item.name)}`} confirmTitle={`Delete ${text(item.name,"this item")}?`} confirmDescription={`This permanently deletes the ${kind.slice(0,-1)} from this App Group.`} confirmLabel={`Delete ${kind.slice(0,-1)}`} onConfirm={()=>remove(item)}><TrashIcon size={15}/></ConfirmActionButton></div>}}))} empty={<EmptyState title={`No ${m.title.toLowerCase()} yet`} description={`Create the first ${m.title.slice(0,-1).toLowerCase()} for this App Group.`} action={<Button size="sm" onClick={()=>begin()}><PlusIcon size={15}/>Add {m.title.slice(0,-1).toLowerCase()}</Button>}/>}/> }<Dialog open={Boolean(preview)} onClose={()=>setPreview(undefined)} title={text(preview?.name,"Configuration file")} description="Read-only configuration preview"><ConfigCodePreview filename={text(preview?.fileName, text(preview?.name))} content={text(preview?.content,"")} /></Dialog><Dialog open={confirmCancel} onClose={()=>setConfirmCancel(false)} title="Discard unsaved changes?" description="Your edits to this item have not been saved and will be lost." danger actions={<><Button onClick={()=>setConfirmCancel(false)}>Keep editing</Button><Button variant="danger" onClick={()=>{setConfirmCancel(false);setOpen(false);}}>Discard changes</Button></>} /></Card>;
}

export function AppGroupConfig({ tenantId, appGroupId }: { tenantId:string; appGroupId:string }) {
  const root=`/api/tenants/${encodeURIComponent(tenantId)}/app-groups/${encodeURIComponent(appGroupId)}`;
  const [dirtyPanels,setDirtyPanels]=useState<Record<Kind,boolean>>({variables:false,secrets:false,configs:false});
  const anyDirty=Object.values(dirtyPanels).some(Boolean);
  const {markDirty,clearDirty,dialog:leaveDialog}=useUnsavedFormGuard();
  const onDirtyChange=useCallback((kind:Kind,dirty:boolean)=>{
    setDirtyPanels(previous=>previous[kind]===dirty?previous:{...previous,[kind]:dirty});
  },[]);
  useEffect(()=>{if(anyDirty)markDirty();else clearDirty();},[anyDirty]);
  return <section className="space-y-4"><SectionHeader hideTitle title="Configuration" description="Manage reusable variables, secrets and configs without exposing backend-oriented payloads."/><ResourcePanel root={root} kind="variables" onDirtyChange={onDirtyChange}/><ResourcePanel root={root} kind="secrets" onDirtyChange={onDirtyChange}/><ResourcePanel root={root} kind="configs" onDirtyChange={onDirtyChange}/>{leaveDialog}</section>;
}
