import { useState, type ReactNode } from "react";

export function usePreference<T>(name:string, fallback:T) {
  const key = "ha-ui-" + name;
  const [value,set] = useState<T>(() => {
    try { return JSON.parse(localStorage.getItem(key) ?? "null") ?? fallback; } catch { return fallback; }
  });
  return [value,(next:T) => {
    set(next);
    try { localStorage.setItem(key,JSON.stringify(next)); } catch {}
  }] as const;
}

type Column<T> = {
  label:string;
  value:(row:T)=>string|number|undefined;
  render?:(row:T)=>ReactNode;
  fixed?:boolean;
};
function csv(value:unknown) {
  const raw = String(value ?? "");
  const safe = typeof value === "string" && /^\s*[=+@-]/.test(raw) ? "'" + raw : raw;
  return '"' + safe.replaceAll('"','""') + '"';
}

export function DataGrid<T>({id,rows,columns,identify,highlight,selected,children,search=true,initial="",exclude=[]}:{
  id:string; rows:T[]; columns:Column<T>[]; identify:(row:T,i:number)=>string;
  highlight?:(row:T)=>boolean; selected?:(row:T)=>boolean; children?:ReactNode;
  search?:boolean; initial?:string; exclude?:string[];
}) {
  const [prefs,save] = usePreference("grid-"+id,{sort:initial,desc:false,hidden:exclude,query:""});
  const [query,setQuery] = useState(search ? prefs.query : "");
  const sort = columns.find(c=>c.label===prefs.sort);
  const visible = columns.filter((c,i)=>!i || c.fixed || !prefs.hidden.includes(c.label));
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const filtered = terms.length ? rows.filter(row=>{
    const text = columns.map(c=>c.value(row)).join(" ").toLowerCase();
    return terms.every(t=>text.includes(t));
  }) : [...rows];
  if(sort) filtered.sort((a,b)=>{
    const x=sort.value(a), y=sort.value(b);
    if(x==null || y==null) return Number(x==null)-Number(y==null);
    return (prefs.desc?-1:1)*(typeof x==="number" && typeof y==="number" ? x-y : String(x).localeCompare(String(y),"de",{numeric:true}));
  });
  function download(){
    const fields = visible.filter(c=>c.label!=="Aktion");
    const lines=[fields.map(c=>c.label),...filtered.map(r=>fields.map(c=>c.value(r)))];
    const url=URL.createObjectURL(new Blob(["\ufeff"+lines.map(row=>row.map(csv).join(";")).join("\r\n")],{type:"text/csv;charset=utf-8"}));
    const a=document.createElement("a");
    a.href=url; a.download=id+".csv"; a.click(); setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  return <div className="ha-grid">
    <div className="ha-tools">
      {children}
      {search && <input type="search" aria-label="Tabelle durchsuchen" placeholder="Filtern …" value={query} onChange={e=>{
        setQuery(e.target.value);
        if(id!=="logs") save({...prefs,query:e.target.value});
      }}/>}
      <small>{filtered.length} / {rows.length}</small>
      <details className="ha-columns"><summary>Spalten</summary><div>
        {columns.slice(1).filter(c=>!c.fixed).map(c=><label key={c.label}><input type="checkbox" checked={!prefs.hidden.includes(c.label)} onChange={e=>save({...prefs,hidden:e.target.checked?prefs.hidden.filter(h=>h!==c.label):[...prefs.hidden,c.label]})}/>{c.label}</label>)}
      </div></details>
      <button type="button" onClick={download}>CSV ↓</button>
    </div>
    <div className="ha-scroll"><table><thead><tr>{visible.map(c=><th key={c.label} aria-sort={sort!==c?"none":prefs.desc?"descending":"ascending"}>
      {c.label==="Aktion"?c.label:<button type="button" onClick={()=>save({...prefs,sort:c.label,desc:c===sort&&!prefs.desc})}>{c.label} {sort===c?(prefs.desc?"↓":"↑"):"↕"}</button>}
    </th>)}</tr></thead><tbody>
      {filtered.map((row,i)=><tr key={identify(row,i)} className={selected?.(row)?"selected":highlight?.(row)?"ha-attention":""}>
        {visible.map(c=><td key={c.label}>{c.render?c.render(row):c.value(row)??"–"}</td>)}
      </tr>)}
    </tbody></table>
    {!filtered.length && <p>Keine passenden Einträge.</p>}</div>
  </div>;
}
