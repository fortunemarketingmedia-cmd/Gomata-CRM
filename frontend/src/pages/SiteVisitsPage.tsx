import { useEffect, useState } from 'react';
import { CalendarPlus, CheckCircle2, Clock3, Edit3, MapPin, X } from '../icons';
import { api, fmtDateTime } from '../lib/api';
import { useToast } from '../components/Toast';

type Visit = { id:number; lead_name:string; contact:string; serial_no:number; project_name?:string; plot_number?:string; scheduled_at:string; status:string; notes:string; feedback:string; customer_interest?:string; next_action:string };

const localDateTime=(value:string)=>{const date=new Date(value);const offset=date.getTimezoneOffset()*60000;return new Date(date.getTime()-offset).toISOString().slice(0,16)};

export function SiteVisitsPage(){
  const[visits,setVisits]=useState<Visit[]>([]);const[status,setStatus]=useState('ALL');const[editing,setEditing]=useState<Visit|null>(null);const[busy,setBusy]=useState(false);const toast=useToast();
  const load=()=>api<{visits:Visit[]}>(`/site-visits${status==='ALL'?'':`?status=${status}`}`).then(response=>setVisits(response.visits)).catch(error=>toast.show(error.message,'error'));
  useEffect(()=>{void load()},[status]);
  const update=async(id:number,body:Record<string,unknown>,message:string)=>{setBusy(true);try{await api(`/site-visits/${id}`,{method:'PATCH',body:JSON.stringify(body)});toast.show(message);setEditing(null);await load()}catch(error:any){toast.show(error.message,'error')}finally{setBusy(false)}};
  return <>
    <div className="page-heading"><div><span className="eyebrow">FIELD SALES</span><h1>Site Visits</h1><p>One schedule for confirmed visits, attendance, feedback and the next sales action.</p></div></div>
    <div className="module-toolbar card"><label>Status<select value={status} onChange={event=>setStatus(event.target.value)}><option>ALL</option>{['SCHEDULED','CONFIRMED','RESCHEDULED','COMPLETED','CANCELLED','NO_SHOW'].map(item=><option key={item}>{item}</option>)}</select></label><span>{visits.length} visits</span></div>
    <section className="visit-list">{visits.map(visit=><article className="card visit-row" key={visit.id}>
      <div className="visit-date"><CalendarPlus/><strong>{fmtDateTime(visit.scheduled_at)}</strong></div>
      <div><h2>{visit.lead_name}</h2><p>Lead #{visit.serial_no} · {visit.contact}</p><span><MapPin/>{visit.project_name||'Project not selected'}{visit.plot_number?` · Plot ${visit.plot_number}`:''}</span></div>
      <div><b className={`inventory-status ${visit.status.toLowerCase()}`}>{visit.status.replace('_',' ')}</b>{visit.notes&&<p>{visit.notes}</p>}{visit.feedback&&<small>{visit.feedback}</small>}</div>
      <div className="visit-actions">{visit.status==='SCHEDULED'&&<button className="secondary small" disabled={busy} onClick={()=>void update(visit.id,{status:'CONFIRMED'},'Visit confirmed')}>Confirm</button>}{['SCHEDULED','CONFIRMED','RESCHEDULED'].includes(visit.status)&&<button className="secondary small" onClick={()=>setEditing(visit)}><Edit3/>Manage</button>}</div>
    </article>)}{!visits.length&&<div className="card empty-state"><CalendarPlus/><h2>No site visits</h2><p>Schedule a visit from a lead or the sales pipeline.</p></div>}</section>
    {editing&&<VisitModal visit={editing} busy={busy} onClose={()=>setEditing(null)} onUpdate={update}/>}
  </>
}

function VisitModal({visit,busy,onClose,onUpdate}:{visit:Visit;busy:boolean;onClose:()=>void;onUpdate:(id:number,body:Record<string,unknown>,message:string)=>Promise<void>}){
  const[scheduledAt,setScheduledAt]=useState(localDateTime(visit.scheduled_at));const[notes,setNotes]=useState(visit.notes||'');const[feedback,setFeedback]=useState(visit.feedback||'');const[interest,setInterest]=useState(visit.customer_interest||'');const[nextAction,setNextAction]=useState(visit.next_action||'');
  const details={scheduledAt:scheduledAt?new Date(scheduledAt).toISOString():visit.scheduled_at,notes,feedback,customerInterest:interest||null,nextAction};
  return <div className="modal-layer" onMouseDown={event=>{if(event.target===event.currentTarget)onClose()}}><div className="modal">
    <div className="modal-head"><div><span className="eyebrow">SITE VISIT</span><h2>Manage {visit.lead_name}</h2><p>Changes stay synchronized with the lead, calendar, reminders and notifications.</p></div><button className="icon-button" onClick={onClose}><X/></button></div>
    <div className="form-grid"><label>Visit date and time<input type="datetime-local" value={scheduledAt} min={localDateTime(new Date().toISOString())} onChange={event=>setScheduledAt(event.target.value)} required/></label><label>Customer interest<select value={interest} onChange={event=>setInterest(event.target.value)}><option value="">Not recorded</option><option value="HIGH">High</option><option value="MEDIUM">Medium</option><option value="LOW">Low</option><option value="NONE">None</option></select></label><label className="full">Visit notes<textarea rows={3} value={notes} onChange={event=>setNotes(event.target.value)} placeholder="Meeting point, people attending, directions…"/></label><label className="full">Visit feedback<textarea rows={3} value={feedback} onChange={event=>setFeedback(event.target.value)} placeholder="What happened during the visit?"/></label><label className="full">Next action<textarea rows={2} value={nextAction} onChange={event=>setNextAction(event.target.value)} placeholder="Commercial discussion, documents, another call…"/></label></div>
    <div className="visit-status-actions"><button className="secondary" disabled={busy||!scheduledAt} onClick={()=>void onUpdate(visit.id,{...details,status:'RESCHEDULED'},'Visit rescheduled')}><Clock3/>Save & reschedule</button><button className="secondary" disabled={busy} onClick={()=>void onUpdate(visit.id,{...details,status:'NO_SHOW'},'Visit marked no show')}>No show</button><button className="danger-text secondary" disabled={busy} onClick={()=>void onUpdate(visit.id,{...details,status:'CANCELLED'},'Visit cancelled')}>Cancel visit</button><button className="primary" disabled={busy} onClick={()=>void onUpdate(visit.id,{...details,status:'COMPLETED'},'Visit completed')}><CheckCircle2/>Complete visit</button></div>
  </div></div>
}
