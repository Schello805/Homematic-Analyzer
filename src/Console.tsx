import { useEffect, useRef, useState } from "react";
import type { AppPage, AnalysisResponse, AnalysisHistoryPayload, SnifferSnapshot } from "./types";
import { usePreference, DataGrid } from "./DataGrid";
import { parseCpuUsagePercent, parseMemoryUsagePercent, parseTemperature } from "./utils/systemMetrics";

export type QuickDevice={id:string;name:string;type?:string;unreachable:boolean;lowBattery:boolean};
const paths:Record<AppPage,string>={
  analysis:"M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
  devices:"M5 3h14v18H5z M8 7h8 M10 17h4",
  dc:"M2 12h5l3-9 4 18 3-9h5",
  history:"M3 4v6h6 M3 10a9 9 0 1 1 2 8 M12 7v6l4 2",
  logs:"M4 3h16v18H4z M8 8h8 M8 12h8 M8 16h5",
  diagnostics:"M3 4h18v13H3z M12 17v4 M7 21h10 M7 10l3 3 6-6",
  settings:"M3 6h6m4 0h8M3 17h11m4 0h3 M9 4h4v4H9z M14 15h4v4h-4z",
  setup:"M12 2l9 4v6q0 6-9 10-9-4-9-10V6z M8 11l3 3 5-5"
};
export function ConsoleNav({page,labels,go,sniffer,devices,checks,ready,openDevice,refresh,busy}:{
  page:AppPage;labels:Record<AppPage,string>;go:(page:AppPage)=>void;sniffer:boolean;devices:QuickDevice[];
  checks:AnalysisResponse["checks"];ready:boolean;openDevice:(id:string)=>void;refresh:()=>void;busy:boolean;
}){
  const [collapsed,collapse]=usePreference("rail",false);
  const [theme,themeTo]=usePreference("theme","System");
  const [dense,density]=usePreference("dense",true);
  const [home,setHome]=usePreference<AppPage>("home","analysis");
  const [mobile,menu]=useState(false);
  const dialog=useRef<HTMLDialogElement>(null);
  const [query,search]=useState("");
  const [logs,load]=useState<string[]>([]);
  const [index,focus]=useState(0);
  const pages=(Object.keys(paths) as AppPage[]).filter(p=>sniffer||p!=="dc");
  function show(){search("");focus(0);dialog.current?.showModal();
    fetch("/api/logs/latest").then(r=>r.json()).then(data=>load(data.logs??[])).catch(()=>load([]));
  }
  useEffect(()=>{
    const key=(e:KeyboardEvent)=>{if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==="k"){e.preventDefault();show();}};
    window.addEventListener("keydown",key);
    return ()=>window.removeEventListener("keydown",key);
  },[]);
  useEffect(()=>{
    const root=document.documentElement;
    const scheme=window.matchMedia("(prefers-color-scheme: dark)");
    function syncTheme(){root.dataset.theme=theme==="System"?(scheme.matches?"Dunkel":"Hell"):theme;}
    syncTheme();
    scheme.addEventListener("change",syncTheme);
    root.dataset.rail=collapsed?"mini":"full"; root.dataset.density=dense?"compact":"normal";
    return ()=>scheme.removeEventListener("change",syncTheme);
  },[theme,collapsed,dense]);
  useEffect(()=>menu(false),[page]);
  const ccu=checks.find(c=>c.id==="ccu-connection");
  const term=query.trim().toLowerCase();
  const matches=(s:string)=>s.toLowerCase().includes(term);
  const results=[
    ...pages.filter(p=>matches(labels[p]+" "+p+(p==="settings"?" KI Benachrichtigungen Telegram E-Mail ntfy":"")+(p==="setup"?" XML-API USB Passwort Add-on":""))).map(p=>({text:labels[p],action:()=>go(p)})),
    ...devices.filter(d=>d.id&&matches([d.name,d.id,d.type].join(" "))).slice(0,10).map(d=>({text:d.name+" · "+d.id,action:()=>openDevice(d.id)})),
    ...logs.filter(l=>term&&matches(l)).slice(-6).map(l=>({text:l,action:()=>{sessionStorage.setItem("ha-log-search",l);go("logs");}}))
  ];
  const choose=(i:number)=>{dialog.current?.close();menu(false);results[i]?.action();};
  return <>
    <aside className={"ha-rail"+(mobile?" open":"")}>
      <button className="ha-logo" onClick={()=>{go("analysis");menu(false)}}><img src="/logo.png" alt="Homematic"/><span>Homematic<br/>Analyzer</span></button>
      <nav aria-label="Bereiche">{pages.map(p=><button key={p} title={labels[p]} aria-label={labels[p]} aria-current={p===page?"page":undefined} onClick={()=>{go(p);menu(false)}}>
        <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" strokeLinecap="round" aria-hidden><path d={paths[p]}/></svg>
        <span>{labels[p]}</span>{p==="devices"&&devices.length>0&&<b>{devices.length}</b>}{p==="setup"&&ready&&<b>✓</b>}
      </button>)}</nav>
      <button className="ha-fold" aria-label="Seitenleiste umschalten" onClick={()=>collapse(!collapsed)}>{collapsed?"»":"«"} <span>Einklappen</span></button>
    </aside>
    {mobile&&<button className="ha-shade" onClick={()=>menu(false)} aria-label="Menü schließen"/>}
    <header className="ha-top">
      <button className="ha-menu" aria-label="Menü" onClick={()=>menu(!mobile)}>☰</button>
      <strong>{labels[page]}</strong>
      <button className="ha-search" onClick={show} aria-label="Globale Suche">⌕ <span>Geräte, Logs, Bereiche</span><kbd>⌘ / Ctrl K</kbd></button>
      <button className="ha-connection" title={ccu?.summary} onClick={()=>go("diagnostics")}>CCU · {ccu?.status==="ok"?"OK":ccu?"Prüfen":"–"}</button>
      <button disabled={busy} onClick={refresh} title="Dashboard neu analysieren" aria-label="Analyse starten">↻</button>
      <details className="ha-options"><summary>Ansicht</summary><div>
        <label>Farben<select value={theme} onChange={e=>themeTo(e.target.value)}>{["System","Hell","Dunkel"].map(t=><option key={t}>{t}</option>)}</select></label>
        <label>Startseite<select value={home} onChange={e=>setHome(e.target.value as AppPage)}>{pages.map(p=><option key={p} value={p}>{labels[p]}</option>)}</select></label>
        <label><input type="checkbox" checked={dense} onChange={()=>density(!dense)}/> Kompakt</label>
      </div></details>
    </header>
    <dialog className="ha-dialog" ref={dialog} aria-label="Globale Suche">
      <input type="search" autoFocus placeholder="Gerät, Seriennummer, Log oder Bereich …" value={query} onChange={e=>{search(e.target.value);focus(0)}} onKeyDown={e=>{
        if(e.key==="Enter"&&results[index])choose(index);
        if(["ArrowDown","ArrowUp"].includes(e.key)){e.preventDefault();const next=Math.max(0,Math.min(results.length-1,index+(e.key==="ArrowDown"?1:-1)));focus(next);dialog.current?.querySelectorAll("button")[next]?.scrollIntoView({block:"nearest"});}
      }}/>
      {results.map((r,i)=><button key={i} className={index===i?"picked":""} onClick={()=>choose(i)}>{r.text}</button>)}
      {!results.length&&<p>Keine Treffer</p>}
      <button onClick={()=>dialog.current?.close()}>Schließen · Esc</button>
    </dialog>
  </>;
}

export function LogTable({lines}:{lines:string[]}){
  const [kind,change]=usePreference("log-kind","Alle");
  const [find,setFind]=useState(()=>sessionStorage.getItem("ha-log-search")||"");
  useEffect(()=>{sessionStorage.removeItem("ha-log-search")},[]);
  const rows=lines.map((text,i)=>({text,i:i+1,kind:/error|failed|fatal|exception|fehler/i.test(text)?"Fehler":/warn|timeout/i.test(text)?"Warnung":"Sonstige"}));
  return <DataGrid id="logs" rows={rows.filter(r=>find?r.text.includes(find):kind==="Alle"||r.kind===kind)} identify={r=>String(r.i)} highlight={r=>r.kind==="Fehler"} columns={[
    {label:"Nr.",value:r=>r.i},{label:"Typ",value:r=>r.kind},{label:"Logzeile",value:r=>r.text,render:r=><code>{r.text}</code>,fixed:true}
  ]}>{find?<button onClick={()=>{setFind("");change("Alle")}}>Suchtreffer ×</button>:<select aria-label="Logtyp" value={kind} onChange={e=>change(e.target.value)}>{["Alle","Fehler","Warnung","Sonstige"].map(k=><option key={k}>{k}</option>)}</select>}</DataGrid>;
}

export function History({data}:{data:AnalysisHistoryPayload|null}){
  return <section className="panel"><h2>Analyseverlauf</h2><DataGrid id="history" rows={data?.entries??[]} identify={r=>r.generatedAt} highlight={r=>!!r.summary.critical} columns={[
    {label:"Zeit",value:r=>r.generatedAt,render:r=>new Date(r.generatedAt).toLocaleString("de-DE")},
    {label:"Kritisch",value:r=>r.summary.critical},{label:"Warnungen",value:r=>r.summary.warning},
    {label:"Hinweise",value:r=>r.summary.improvement},{label:"OK",value:r=>r.summary.ok},
    {label:"Auffällige Prüfungen",value:r=>r.checks.filter(c=>["critical","warning"].includes(c.status)).map(c=>c.title).join(", ")}
  ]}/></section>;
}

export function Overview({data,devices,go,open,radio,select}:{
  data:AnalysisResponse;devices:QuickDevice[];go:(p:AppPage)=>void;open:(id:string)=>void;radio?:SnifferSnapshot|null;select:(id:string)=>void;
}){
  const sys=data.systemDashboard;
  const [hidden,hide]=usePreference<string[]>("hidden",[]);
  const [order,move]=usePreference<string[]>("order",[]);
  const [pins]=usePreference<string[]>("pins",[]);
  const [large,resize]=usePreference("charts",false);
  const history=sys?.history??[];
  const duty=data.checks.find(c=>c.id==="duty-cycle")?.evidence.find(e=>e.source.includes("CCU"))?.detail.match(/[\d.,]+\s*%/)?.[0];
  const cards:{label:string;value:string|number;action:()=>void;points?:(number|undefined)[];alert?:boolean}[]=[
    {label:"Duty Cycle",value:duty??"–",action:()=>open("duty-cycle")},
    {label:"Erreichbar",value:devices.length?devices.filter(d=>!d.unreachable).length+" / "+devices.length:"–",action:()=>devices.some(d=>d.unreachable)?open("Nicht erreichbar"):go("devices"),alert:devices.some(d=>d.unreachable)},
    {label:"Batterie schwach",value:devices.length?devices.filter(d=>d.lowBattery).length:"–",action:()=>open("Batterie"),alert:devices.some(d=>d.lowBattery)},
    {label:"Warnungen",value:data.checks.filter(c=>c.status==="warning").length,action:()=>open("warning")},
    {label:"Kritisch",value:data.checks.filter(c=>c.status==="critical").length,action:()=>open("critical"),alert:data.checks.some(c=>c.status==="critical")},
    {label:"CPU",value:sys?.cpu&&parseCpuUsagePercent(sys.cpu)!=null?parseCpuUsagePercent(sys.cpu)+" %":"–",points:history.map(p=>parseCpuUsagePercent(p.cpu)),action:()=>open("system")},
    {label:"RAM",value:parseMemoryUsagePercent(sys?.memory)!=null?parseMemoryUsagePercent(sys?.memory)+" %":"–",points:history.map(p=>parseMemoryUsagePercent(p.memory)),action:()=>open("system")},
    {label:"Temperatur",value:parseTemperature(sys?.temperature)!=null?parseTemperature(sys?.temperature)+" °C":"–",points:history.map(p=>parseTemperature(p.temperature)),action:()=>open("system")},
    {label:"Letztes Backup",value:sys?.backupLatestAt?new Date(sys.backupLatestAt).toLocaleString("de-DE",{dateStyle:"short",timeStyle:"short"}):"–",action:()=>open("system")}
  ];
  if(radio)cards.push({label:"Telegramme",value:radio.summary.telegrams,action:()=>go("dc")},{label:"Carrier Sense",value:radio.summary.carrierSense==null?"–":radio.summary.carrierSense+" dBm",action:()=>go("dc")});
  devices.filter(d=>pins.includes(d.id)).forEach(d=>cards.push({label:"★ "+d.name,value:d.unreachable?"Nicht erreichbar":d.lowBattery?"Batterie schwach":"Keine Störung",action:()=>select(d.id),alert:d.unreachable||d.lowBattery}));
  const rank=(s:string)=>order.includes(s)?order.indexOf(s):999;
  cards.sort((a,b)=>rank(a.label)-rank(b.label));
  return <section className="ha-overview">
    <details><summary>Karten anpassen</summary><div className="ha-tools">
      {cards.map((c,i)=><div key={i}><label><input type="checkbox" checked={!hidden.includes(c.label)} onChange={e=>hide(e.target.checked?hidden.filter(x=>x!==c.label):[...hidden,c.label])}/>{c.label}</label>
        <button disabled={!i} aria-label={c.label+" nach vorn"} onClick={()=>{const keys=cards.map(k=>k.label);[keys[i],keys[i-1]]=[keys[i-1],keys[i]];move(keys)}}>←</button></div>)}
      <label><input type="checkbox" checked={large} onChange={()=>resize(!large)}/> Große Kurven</label>
    </div></details>
    <div>{cards.filter(c=>!hidden.includes(c.label)).map((c,i)=>{
      const points=c.points?.filter((x):x is number=>x!=null)??[];
      const low=Math.min(...points),range=Math.max(...points)-low||1;
      return <button key={i} onClick={c.action} className={c.alert?"alert":""}><span>{c.label}</span><strong>{c.value}</strong>
        {points.length>1&&<svg viewBox="0 0 120 30" height={large?48:24} preserveAspectRatio="none"><polyline fill="none" stroke="currentColor" strokeWidth="1.6" points={points.map((v,j)=>j*120/(points.length-1)+","+(27-24*(v-low)/range)).join(" ")}/></svg>}
      </button>
    })}</div>
  </section>;
}
