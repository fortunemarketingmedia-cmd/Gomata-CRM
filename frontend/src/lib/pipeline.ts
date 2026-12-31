import { useEffect, useState } from 'react';
import { api } from './api';

export type PipelineStage = {
  key: string;
  label: string;
  description: string;
  color: string;
  position: number;
  is_system: boolean;
  active: boolean;
  protected: boolean;
  scheduled: boolean;
  lead_count: number;
};
type StageData = { stages: PipelineStage[]; transitions: Record<string, string[]> };

const fallback: Record<string, string> = {
  NEW: 'New Lead', CONTACTED: 'Contacted', QUALIFIED: 'Qualified', FOLLOW_UP: 'Follow-up', SITE_VISIT: 'Site Visit',
  SITE_VISIT_COMPLETED: 'Visit Completed', OFFICE_VISIT: 'Office Visit', NEGOTIATION: 'Negotiation',
  BOOKING_PENDING: 'Booking Pending', WON: 'Closed Won', LOST: 'Closed Lost'
};

let cache: StageData | null = null;
let inflight: Promise<StageData> | null = null;
const listeners = new Set<(data: StageData) => void>();

export function reloadPipelineStages() {
  inflight = api<StageData>('/pipeline-stages').then(data => {
    cache = data;
    listeners.forEach(listener => listener(data));
    return data;
  }).finally(() => { inflight = null; });
  return inflight;
}

/** Shared, cached pipeline configuration (stages, colours and allowed moves). */
export function usePipelineStages() {
  const [data, setData] = useState<StageData | null>(cache);
  useEffect(() => {
    listeners.add(setData);
    if (!cache && !inflight) void reloadPipelineStages().catch(() => {});
    return () => { listeners.delete(setData); };
  }, []);
  const stages = data?.stages || [];
  const label = (key?: string | null) => (key ? stages.find(stage => stage.key === key)?.label || fallback[key] || key.replace(/^C_/, '').replace(/_/g, ' ') : '');
  const color = (key?: string | null) => stages.find(stage => stage.key === key)?.color || '#8e8e93';
  return { ready: Boolean(data), stages, transitions: data?.transitions || {}, label, color, reload: reloadPipelineStages };
}
