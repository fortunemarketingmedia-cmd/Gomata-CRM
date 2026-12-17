import type { Express, NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import type { Db } from './db.js';
import { transaction } from './db.js';

/**
 * Configurable sales pipeline.
 *
 * Built-in stages keep their operational rules (reminders, site visits, lost
 * reasons). Managers can add custom stages, rename or reorder any stage and
 * remove any stage except the three anchors the CRM depends on: NEW, WON and
 * LOST. Removed stages are soft-deleted so historic activity keeps its label.
 */

export type PipelineStage = {
  key: string;
  label: string;
  description: string;
  color: string;
  position: number;
  is_system: boolean;
  active: boolean;
};

export const PROTECTED_STAGES = ['NEW', 'WON', 'LOST'] as const;
export const SCHEDULED_STAGES = ['FOLLOW_UP', 'SITE_VISIT', 'OFFICE_VISIT'] as const;

const BUILTIN_STAGES: Array<Omit<PipelineStage, 'is_system' | 'active'>> = [
  { key: 'NEW', label: 'New Lead', description: 'Captured and awaiting first contact', color: '#3b82f6', position: 10 },
  { key: 'CONTACTED', label: 'Contacted', description: 'Contact outcome has been recorded', color: '#06b6d4', position: 20 },
  { key: 'QUALIFIED', label: 'Qualified', description: 'Budget and requirement are confirmed', color: '#8b5cf6', position: 30 },
  { key: 'FOLLOW_UP', label: 'Follow-up', description: 'Next conversation is scheduled', color: '#f59e0b', position: 40 },
  { key: 'SITE_VISIT', label: 'Site Visit', description: 'Project visit is scheduled', color: '#ec4899', position: 50 },
  { key: 'SITE_VISIT_COMPLETED', label: 'Visit Done', description: 'Visit feedback is recorded', color: '#f97316', position: 60 },
  { key: 'OFFICE_VISIT', label: 'Office Visit', description: 'Office meeting is scheduled', color: '#14b8a6', position: 70 },
  { key: 'NEGOTIATION', label: 'Negotiation', description: 'Commercial terms are in discussion', color: '#6366f1', position: 80 },
  { key: 'BOOKING_PENDING', label: 'Booking Pending', description: 'Token or documents are awaited', color: '#eab308', position: 90 },
  { key: 'WON', label: 'Closed Won', description: 'Deal converted', color: '#22c55e', position: 1000 },
  { key: 'LOST', label: 'Closed Lost', description: 'Deal lost', color: '#ef4444', position: 1010 }
];

/** The original guarded transitions between built-in stages. */
const BUILTIN_TRANSITIONS: Record<string, string[]> = {
  NEW: ['CONTACTED', 'LOST'],
  CONTACTED: ['QUALIFIED', 'FOLLOW_UP', 'LOST'],
  QUALIFIED: ['FOLLOW_UP', 'SITE_VISIT', 'NEGOTIATION', 'LOST'],
  FOLLOW_UP: ['FOLLOW_UP', 'QUALIFIED', 'SITE_VISIT', 'OFFICE_VISIT', 'NEGOTIATION', 'LOST'],
  SITE_VISIT: ['SITE_VISIT', 'SITE_VISIT_COMPLETED', 'FOLLOW_UP', 'LOST'],
  SITE_VISIT_COMPLETED: ['NEGOTIATION', 'FOLLOW_UP', 'LOST'],
  OFFICE_VISIT: ['FOLLOW_UP', 'NEGOTIATION', 'LOST'],
  NEGOTIATION: ['BOOKING_PENDING', 'FOLLOW_UP', 'LOST'],
  BOOKING_PENDING: ['WON', 'NEGOTIATION', 'LOST'],
  WON: ['CONTACTED'],
  LOST: ['CONTACTED']
};

export const stageKey = z.string().trim().regex(/^[A-Z][A-Z0-9_]{1,39}$/, 'Choose a valid pipeline stage');

export async function migratePipelineStages(db: Db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS pipeline_stages (
      key VARCHAR(40) PRIMARY KEY,
      label VARCHAR(60) NOT NULL,
      description VARCHAR(200) NOT NULL DEFAULT '',
      color VARCHAR(9) NOT NULL DEFAULT '#3b82f6',
      position INTEGER NOT NULL DEFAULT 500,
      is_system BOOLEAN NOT NULL DEFAULT FALSE,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  for (const stage of BUILTIN_STAGES) {
    await db.query(
      'INSERT INTO pipeline_stages(key,label,description,color,position,is_system) VALUES ($1,$2,$3,$4,$5,TRUE) ON CONFLICT(key) DO NOTHING',
      [stage.key, stage.label, stage.description, stage.color, stage.position]
    );
  }
  // Anchors can never be removed, even by direct database edits made through the API.
  await db.query("UPDATE pipeline_stages SET active=TRUE WHERE key IN ('NEW','WON','LOST')");
}

export async function loadStages(db: Db, includeInactive = false): Promise<PipelineStage[]> {
  return (await db.query<PipelineStage>(
    `SELECT key,label,description,color,position,is_system,active FROM pipeline_stages${includeInactive ? '' : ' WHERE active'} ORDER BY position,created_at`
  )).rows;
}

/** Last known labels, refreshed by stageLabels(); used for synchronous formatting. */
export const labelCache: Record<string, string> = {};

export async function stageLabels(db: Db): Promise<Record<string, string>> {
  for (const stage of await loadStages(db, true)) labelCache[stage.key] = stage.label;
  return labelCache;
}

/**
 * Allowed moves for the current set of active stages.
 *  - Built-in → built-in keeps the guarded rules (filtered to active stages).
 *  - Any open stage may move to any custom stage, and a custom stage may move to
 *    any active stage except NEW — custom stages carry no special requirements.
 *  - The next active stage by position is always allowed, so removing a
 *    built-in stage never strands leads.
 *  - Closed leads can always be reopened into the first stage after NEW.
 */
export function buildTransitions(stages: PipelineStage[]): Record<string, string[]> {
  const active = stages.filter(stage => stage.active !== false);
  const keys = new Set(active.map(stage => stage.key));
  const open = active.filter(stage => stage.key !== 'WON' && stage.key !== 'LOST');
  const custom = active.filter(stage => !stage.is_system).map(stage => stage.key);
  const result: Record<string, string[]> = {};
  for (const stage of active) {
    const targets = new Set<string>();
    for (const target of BUILTIN_TRANSITIONS[stage.key] || []) if (keys.has(target)) targets.add(target);
    if (stage.key === 'WON' || stage.key === 'LOST') {
      const reopen = open.find(item => item.key !== 'NEW');
      if (reopen) targets.add(reopen.key);
    } else {
      if (!stage.is_system) {
        for (const item of active) if (item.key !== 'NEW' && item.key !== stage.key) targets.add(item.key);
      }
      for (const key of custom) if (key !== stage.key) targets.add(key);
      const builtin = BUILTIN_TRANSITIONS[stage.key];
      const lostBuiltinTarget = builtin?.some(target => !keys.has(target));
      const index = open.findIndex(item => item.key === stage.key);
      const next = open[index + 1];
      if (!stage.is_system || !builtin || lostBuiltinTarget) {
        if (next) targets.add(next.key);
        else targets.add('WON');
      }
      targets.add('LOST');
    }
    if (stage.key !== 'NEW') targets.delete('NEW');
    result[stage.key] = [...targets].sort((a, b) => positionOf(active, a) - positionOf(active, b));
  }
  return result;
}

function positionOf(stages: PipelineStage[], key: string) {
  return stages.find(stage => stage.key === key)?.position ?? 9999;
}

const asyncRoute = (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => void fn(req, res, next).catch(next);
const isManager = (role?: string) => role === 'ADMIN' || role === 'MANAGER';
const hexColor = z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, 'Choose a valid colour');

function slugKey(label: string) {
  const base = label.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30) || 'STAGE';
  return `C_${/^[A-Z]/.test(base) ? base : `S_${base}`}`.slice(0, 34);
}

export function registerPipelineStageRoutes(app: Express, db: Db) {
  app.get('/api/pipeline-stages', asyncRoute(async (_req, res) => {
    const stages = await loadStages(db);
    const counts = (await db.query<{ workflow_status: string; count: number }>(
      'SELECT workflow_status,COUNT(*)::int count FROM leads WHERE archived_at IS NULL GROUP BY workflow_status'
    )).rows;
    const byStage = new Map(counts.map(row => [row.workflow_status, Number(row.count)]));
    res.json({
      stages: stages.map(stage => ({
        ...stage,
        protected: (PROTECTED_STAGES as readonly string[]).includes(stage.key),
        scheduled: (SCHEDULED_STAGES as readonly string[]).includes(stage.key),
        lead_count: byStage.get(stage.key) || 0
      })),
      transitions: buildTransitions(stages)
    });
  }));

  app.post('/api/pipeline-stages', asyncRoute(async (req, res) => {
    if (!isManager(req.user!.role)) return res.status(403).json({ error: 'Only administrators and managers can change the pipeline' });
    const parsed = z.object({
      label: z.string().trim().min(2, 'Stage name must have at least 2 characters').max(60),
      description: z.string().trim().max(200).default(''),
      color: hexColor.default('#6366f1'),
      afterKey: stageKey.optional()
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const input = parsed.data;
    const stages = await loadStages(db, true);
    if (stages.some(stage => stage.active && stage.label.toLowerCase() === input.label.toLowerCase())) {
      return res.status(409).json({ error: 'A stage with this name already exists' });
    }
    const active = stages.filter(stage => stage.active && stage.key !== 'WON' && stage.key !== 'LOST');
    const anchor = active.find(stage => stage.key === input.afterKey) || active[active.length - 1];
    const position = anchor.position + 5; // stages are spaced by 10, renumbered below
    let key = slugKey(input.label);
    for (let suffix = 2; stages.some(stage => stage.key === key); suffix++) key = `${slugKey(input.label).slice(0, 34)}_${suffix}`;
    const stage = await transaction(db, async client => {
      const created = (await client.query<PipelineStage>(
        'INSERT INTO pipeline_stages(key,label,description,color,position,is_system) VALUES ($1,$2,$3,$4,$5,FALSE) RETURNING *',
        [key, input.label, input.description, input.color, position]
      )).rows[0];
      await renumber(client);
      await client.query("INSERT INTO audit_logs(user_id,action,entity_type,entity_id,metadata) VALUES ($1,'PIPELINE_STAGE_CREATED','PIPELINE_STAGE',0,$2)", [req.user!.id, { key, label: input.label }]);
      return created;
    });
    res.status(201).json({ stage });
  }));

  app.patch('/api/pipeline-stages/order', asyncRoute(async (req, res) => {
    if (!isManager(req.user!.role)) return res.status(403).json({ error: 'Only administrators and managers can change the pipeline' });
    const parsed = z.object({ keys: z.array(stageKey).min(1).max(60) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const active = (await loadStages(db)).filter(stage => stage.key !== 'WON' && stage.key !== 'LOST');
    const keys = parsed.data.keys.filter(key => key !== 'WON' && key !== 'LOST');
    if (keys.length !== active.length || active.some(stage => !keys.includes(stage.key))) {
      return res.status(400).json({ error: 'Send every open stage exactly once' });
    }
    if (keys[0] !== 'NEW') return res.status(400).json({ error: 'New Lead must remain the first stage' });
    await transaction(db, async client => {
      for (const [index, key] of keys.entries()) await client.query('UPDATE pipeline_stages SET position=$1,updated_at=CURRENT_TIMESTAMP WHERE key=$2', [(index + 1) * 10, key]);
    });
    res.json({ success: true });
  }));

  app.patch('/api/pipeline-stages/:key', asyncRoute(async (req, res) => {
    if (!isManager(req.user!.role)) return res.status(403).json({ error: 'Only administrators and managers can change the pipeline' });
    const parsed = z.object({
      label: z.string().trim().min(2).max(60).optional(),
      description: z.string().trim().max(200).optional(),
      color: hexColor.optional()
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const stage = (await db.query<PipelineStage>(
      'UPDATE pipeline_stages SET label=COALESCE($1,label),description=COALESCE($2,description),color=COALESCE($3,color),updated_at=CURRENT_TIMESTAMP WHERE key=$4 AND active RETURNING *',
      [parsed.data.label ?? null, parsed.data.description ?? null, parsed.data.color ?? null, req.params.key]
    )).rows[0];
    if (!stage) return res.status(404).json({ error: 'Pipeline stage not found' });
    res.json({ stage });
  }));

  app.delete('/api/pipeline-stages/:key', asyncRoute(async (req, res) => {
    if (!isManager(req.user!.role)) return res.status(403).json({ error: 'Only administrators and managers can change the pipeline' });
    const key = String(req.params.key);
    if ((PROTECTED_STAGES as readonly string[]).includes(key)) {
      return res.status(400).json({ error: 'New Lead, Closed Won and Closed Lost are required and cannot be deleted' });
    }
    const stages = await loadStages(db);
    const stage = stages.find(item => item.key === key);
    if (!stage) return res.status(404).json({ error: 'Pipeline stage not found' });
    const moveTo = typeof req.body?.moveTo === 'string' ? req.body.moveTo : '';
    const leadCount = Number((await db.query<{ count: number }>('SELECT COUNT(*)::int count FROM leads WHERE workflow_status=$1 AND archived_at IS NULL', [key])).rows[0].count);
    if (leadCount > 0 && (!moveTo || moveTo === key || !stages.some(item => item.key === moveTo))) {
      return res.status(400).json({ error: `Choose where to move the ${leadCount} lead${leadCount === 1 ? '' : 's'} in ${stage.label}` });
    }
    const target = stages.find(item => item.key === moveTo);
    await transaction(db, async client => {
      if (leadCount > 0 && target) {
        const moved = (await client.query<{ id: number }>(
          `UPDATE leads SET workflow_status=$1,status=$2,pipeline_updated_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE workflow_status=$3 AND archived_at IS NULL RETURNING id`,
          [target.key, target.key === 'WON' ? 'CONVERTED' : target.key === 'LOST' ? 'INACTIVE' : 'ACTIVE', key]
        )).rows;
        for (const lead of moved) {
          await client.query(
            "INSERT INTO lead_activities(lead_id,user_id,type,content,metadata) VALUES ($1,$2,'STAGE_CHANGED',$3,$4)",
            [lead.id, req.user!.id, `${stage.label} → ${target.label} — stage “${stage.label}” was removed from the pipeline`, { fromStage: key, toStage: target.key, stageRemoved: true }]
          );
        }
      }
      await client.query('UPDATE pipeline_stages SET active=FALSE,updated_at=CURRENT_TIMESTAMP WHERE key=$1', [key]);
      await client.query("INSERT INTO audit_logs(user_id,action,entity_type,entity_id,metadata) VALUES ($1,'PIPELINE_STAGE_DELETED','PIPELINE_STAGE',0,$2)", [req.user!.id, { key, movedTo: target?.key || null, leads: leadCount }]);
    });
    res.json({ success: true, moved: leadCount });
  }));
}

async function renumber(db: Db) {
  const open = (await loadStages(db)).filter(stage => stage.key !== 'WON' && stage.key !== 'LOST');
  for (const [index, stage] of open.entries()) {
    await db.query('UPDATE pipeline_stages SET position=$1 WHERE key=$2', [(index + 1) * 10, stage.key]);
  }
}
