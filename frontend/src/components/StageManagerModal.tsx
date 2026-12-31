import { useState } from 'react';
import { ArrowDown, ArrowUp, Check, LockKeyhole, Pencil, Plus, Trash2, X } from '../icons';
import { api } from '../lib/api';
import { usePipelineStages, type PipelineStage } from '../lib/pipeline';
import { useToast } from './Toast';

const swatches = ['#3b82f6', '#6366f1', '#8b5cf6', '#ec4899', '#f97316', '#f59e0b', '#22c55e', '#14b8a6', '#06b6d4', '#64748b'];

/** Add, rename, recolour, reorder and delete Sales Pipeline stages. */
export function StageManagerModal({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) {
  const pipeline = usePipelineStages();
  const toast = useToast();
  const open = pipeline.stages.filter(stage => stage.key !== 'WON' && stage.key !== 'LOST');
  const closed = pipeline.stages.filter(stage => stage.key === 'WON' || stage.key === 'LOST');
  const [label, setLabel] = useState('');
  const [description, setDescription] = useState('');
  const [color, setColor] = useState(swatches[1]);
  const [afterKey, setAfterKey] = useState('');
  const [editing, setEditing] = useState<{ key: string; label: string; color: string } | null>(null);
  const [removing, setRemoving] = useState<{ stage: PipelineStage; moveTo: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async (work: () => Promise<unknown>, message: string) => {
    setBusy(true);
    try {
      await work();
      await pipeline.reload();
      onChanged();
      toast.show(message);
      return true;
    } catch (error: any) {
      toast.show(error.message, 'error');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const add = async (event: React.FormEvent) => {
    event.preventDefault();
    const ok = await run(
      () => api('/pipeline-stages', { method: 'POST', body: JSON.stringify({ label, description, color, afterKey: afterKey || undefined }) }),
      `“${label}” added to the pipeline`
    );
    if (ok) { setLabel(''); setDescription(''); }
  };

  const reorder = (index: number, delta: number) => {
    const keys = open.map(stage => stage.key);
    const target = index + delta;
    if (target < 1 || target >= keys.length || index < 1) return;
    [keys[index], keys[target]] = [keys[target], keys[index]];
    void run(() => api('/pipeline-stages/order', { method: 'PATCH', body: JSON.stringify({ keys }) }), 'Stage order updated');
  };

  const saveEdit = async () => {
    if (!editing) return;
    const ok = await run(
      () => api(`/pipeline-stages/${editing.key}`, { method: 'PATCH', body: JSON.stringify({ label: editing.label, color: editing.color }) }),
      'Stage updated'
    );
    if (ok) setEditing(null);
  };

  const confirmRemove = async () => {
    if (!removing) return;
    const { stage, moveTo } = removing;
    const ok = await run(
      () => api(`/pipeline-stages/${stage.key}`, { method: 'DELETE', body: JSON.stringify({ moveTo: moveTo || undefined }) }),
      `“${stage.label}” removed${stage.lead_count ? ` — ${stage.lead_count} lead${stage.lead_count === 1 ? '' : 's'} moved` : ''}`
    );
    if (ok) setRemoving(null);
  };

  return (
    <div className="modal-layer" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="modal stage-manager">
        <div className="modal-head">
          <div>
            <span className="eyebrow">Pipeline settings</span>
            <h2>Manage stages</h2>
            <p>Add, rename, reorder or remove the stages your team uses. New Lead, Closed Won and Closed Lost are always kept.</p>
          </div>
          <button className="icon-button" aria-label="Close" onClick={onClose}><X /></button>
        </div>

        <div className="stage-manager-body">
          <ol className="stage-list">
            {open.map((stage, index) => (
              <li key={stage.key} className={removing?.stage.key === stage.key ? 'is-removing' : ''}>
                <div className="stage-row">
                  <span className="stage-index">{index + 1}</span>
                  {editing?.key === stage.key ? (
                    <div className="stage-edit">
                      <div className="swatches compact">
                        {swatches.map(swatch => (
                          <button type="button" key={swatch} aria-label={`Colour ${swatch}`} className={editing.color === swatch ? 'selected' : ''} style={{ background: swatch }} onClick={() => setEditing({ ...editing, color: swatch })} />
                        ))}
                      </div>
                      <input autoFocus value={editing.label} onChange={event => setEditing({ ...editing, label: event.target.value })} onKeyDown={event => { if (event.key === 'Enter') void saveEdit(); if (event.key === 'Escape') setEditing(null); }} aria-label="Stage name" />
                    </div>
                  ) : (
                    <div className="stage-name">
                      <i style={{ background: stage.color }} />
                      <div>
                        <strong>{stage.label}</strong>
                        <small>{stage.is_system ? 'Built-in' : 'Custom'} · {stage.lead_count} lead{stage.lead_count === 1 ? '' : 's'}</small>
                      </div>
                    </div>
                  )}
                  <div className="stage-actions">
                    {editing?.key === stage.key ? (
                      <>
                        <button className="icon-button" aria-label="Save stage" disabled={busy || editing.label.trim().length < 2} onClick={() => void saveEdit()}><Check /></button>
                        <button className="icon-button" aria-label="Cancel editing" onClick={() => setEditing(null)}><X /></button>
                      </>
                    ) : (
                      <>
                        <button className="icon-button" aria-label={`Move ${stage.label} up`} disabled={busy || index <= 1} onClick={() => reorder(index, -1)}><ArrowUp /></button>
                        <button className="icon-button" aria-label={`Move ${stage.label} down`} disabled={busy || index === 0 || index === open.length - 1} onClick={() => reorder(index, 1)}><ArrowDown /></button>
                        <button className="icon-button" aria-label={`Rename ${stage.label}`} disabled={busy} onClick={() => setEditing({ key: stage.key, label: stage.label, color: stage.color })}><Pencil /></button>
                        {stage.protected
                          ? <span className="stage-lock" title="Required stage"><LockKeyhole /></span>
                          : <button className="icon-button danger" aria-label={`Delete ${stage.label}`} disabled={busy} onClick={() => setRemoving({ stage, moveTo: stage.lead_count ? pipeline.stages.find(item => item.key !== stage.key && item.key !== 'NEW')?.key || 'NEW' : '' })}><Trash2 /></button>}
                      </>
                    )}
                  </div>
                </div>
                {removing?.stage.key === stage.key && (
                  <div className="stage-remove">
                    <p>
                      {stage.lead_count
                        ? <>Move its <strong>{stage.lead_count} lead{stage.lead_count === 1 ? '' : 's'}</strong> to</>
                        : <>Remove <strong>{stage.label}</strong> from the pipeline?</>}
                    </p>
                    {stage.lead_count > 0 && (
                      <select value={removing.moveTo} onChange={event => setRemoving({ ...removing, moveTo: event.target.value })} aria-label="Move leads to">
                        {pipeline.stages.filter(item => item.key !== stage.key).map(item => <option key={item.key} value={item.key}>{item.label}</option>)}
                      </select>
                    )}
                    <button className="secondary small" onClick={() => setRemoving(null)}>Cancel</button>
                    <button className="danger-solid small" disabled={busy} onClick={() => void confirmRemove()}>Delete stage</button>
                  </div>
                )}
              </li>
            ))}
            {closed.map(stage => (
              <li key={stage.key} className="is-locked">
                <div className="stage-row">
                  <span className="stage-index"><LockKeyhole /></span>
                  <div className="stage-name">
                    <i style={{ background: stage.color }} />
                    <div><strong>{stage.label}</strong><small>Closing outcome · {stage.lead_count} lead{stage.lead_count === 1 ? '' : 's'}</small></div>
                  </div>
                  <div className="stage-actions">
                    <button className="icon-button" aria-label={`Rename ${stage.label}`} disabled={busy} onClick={() => setEditing({ key: stage.key, label: stage.label, color: stage.color })}><Pencil /></button>
                  </div>
                </div>
                {editing?.key === stage.key && (
                  <div className="stage-remove">
                    <input autoFocus value={editing.label} onChange={event => setEditing({ ...editing, label: event.target.value })} aria-label="Stage name" />
                    <button className="secondary small" onClick={() => setEditing(null)}>Cancel</button>
                    <button className="primary small" disabled={busy} onClick={() => void saveEdit()}>Save</button>
                  </div>
                )}
              </li>
            ))}
          </ol>

          <form className="stage-add" onSubmit={add}>
            <h3>Add a stage</h3>
            <div className="stage-add-grid">
              <label>Stage name *<input value={label} onChange={event => setLabel(event.target.value)} placeholder="e.g. Loan Approval" required minLength={2} maxLength={60} /></label>
              <label>Place after
                <select value={afterKey} onChange={event => setAfterKey(event.target.value)}>
                  <option value="">End of pipeline</option>
                  {open.map(stage => <option key={stage.key} value={stage.key}>{stage.label}</option>)}
                </select>
              </label>
              <label className="wide">Description<input value={description} onChange={event => setDescription(event.target.value)} placeholder="What has to be true for a lead to be in this stage?" maxLength={200} /></label>
              <div className="wide">
                <span className="field-label">Colour</span>
                <div className="swatches">
                  {swatches.map(swatch => (
                    <button type="button" key={swatch} aria-label={`Colour ${swatch}`} className={color === swatch ? 'selected' : ''} style={{ background: swatch }} onClick={() => setColor(swatch)} />
                  ))}
                </div>
              </div>
            </div>
            <div className="modal-actions">
              <button type="button" className="secondary" onClick={onClose}>Done</button>
              <button className="primary" disabled={busy || label.trim().length < 2}><Plus />Add stage</button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
