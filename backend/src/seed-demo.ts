/**
 * Demo data reset.
 *
 *   npm run seed:demo --workspace backend -- --confirm
 *
 * DESTRUCTIVE: permanently deletes every lead, follow-up, visit, booking,
 * project, campaign, partner, notification and audit record in the database
 * named by DATABASE_URL, removes all non-administrator users, resets the
 * pipeline to its built-in stages and loads a realistic demo dataset.
 * Administrator accounts, their sessions and workspace settings are kept.
 * Demo team members are created without a usable password, so they cannot
 * sign in.
 */
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { migrate, openDatabase, transaction, type Db } from './db.js';
import { insertBuiltinStages } from './pipeline.js';

if (!process.argv.includes('--confirm')) {
  console.error('Refusing to run: this permanently deletes all CRM data. Re-run with --confirm to proceed.');
  process.exit(1);
}

// Deterministic pseudo-random generator so every reset produces the same dataset.
let rngState = 20261124;
const rand = () => { rngState = (rngState * 1664525 + 1013904223) % 4294967296; return rngState / 4294967296; };
const pick = <T,>(items: readonly T[]) => items[Math.floor(rand() * items.length)];
const weighted = <T,>(items: ReadonlyArray<readonly [T, number]>) => {
  const total = items.reduce((sum, [, weight]) => sum + weight, 0);
  let roll = rand() * total;
  for (const [item, weight] of items) { roll -= weight; if (roll <= 0) return item; }
  return items[items.length - 1][0];
};
const between = (min: number, max: number) => Math.floor(min + rand() * (max - min + 1));
const DAY = 86400000;

const FIRST = ['Aarav', 'Vihaan', 'Aditya', 'Arjun', 'Sai', 'Reyansh', 'Krishna', 'Ishaan', 'Rohan', 'Kabir', 'Ananya', 'Diya', 'Aadhya', 'Saanvi', 'Myra', 'Pari', 'Anika', 'Kiara', 'Riya', 'Meera', 'Nikhil', 'Pranav', 'Siddharth', 'Varun', 'Neha', 'Pooja', 'Sneha', 'Tanvi', 'Rahul', 'Amit', 'Suresh', 'Kavita', 'Deepak', 'Manish', 'Swati', 'Harsh', 'Omkar', 'Shruti', 'Yash', 'Gauri'];
const LAST = ['Patil', 'Deshmukh', 'Kulkarni', 'Joshi', 'Shinde', 'Pawar', 'Jadhav', 'Sharma', 'Mehta', 'Gupta', 'Iyer', 'Nair', 'Reddy', 'Kale', 'More', 'Gaikwad', 'Bhosale', 'Chavan', 'Agarwal', 'Shah'];
const AREAS = ['Baner', 'Wakad', 'Hinjewadi', 'Kharadi', 'Viman Nagar', 'Aundh', 'Hadapsar', 'Pimple Saudagar', 'Kothrud', 'Magarpatta', 'Undri', 'Wagholi'];
// Demo distribution of lead sources (any source the CRM supports is preserved across restarts).
const SOURCES = [['WALK_IN', 38], ['WEBSITE', 27], ['CALLING', 17], ['OTHER', 18]] as const;
const STAGES = [['NEW', 14], ['CONTACTED', 12], ['QUALIFIED', 10], ['FOLLOW_UP', 14], ['SITE_VISIT', 9], ['SITE_VISIT_COMPLETED', 7], ['OFFICE_VISIT', 3], ['NEGOTIATION', 8], ['BOOKING_PENDING', 5], ['WON', 10], ['LOST', 8]] as const;
const ORDER = ['NEW', 'CONTACTED', 'QUALIFIED', 'FOLLOW_UP', 'SITE_VISIT', 'SITE_VISIT_COMPLETED', 'OFFICE_VISIT', 'NEGOTIATION', 'BOOKING_PENDING', 'WON'];
const LABEL: Record<string, string> = { NEW: 'New Lead', CONTACTED: 'Contacted', QUALIFIED: 'Qualified', FOLLOW_UP: 'Follow-up', SITE_VISIT: 'Site Visit', SITE_VISIT_COMPLETED: 'Visit Done', OFFICE_VISIT: 'Office Visit', NEGOTIATION: 'Negotiation', BOOKING_PENDING: 'Booking Pending', WON: 'Closed Won', LOST: 'Closed Lost' };
const PROJECTS = [
  { name: 'Gomata Greens', location: 'Hinjewadi Phase 3, Pune', description: 'Gated plotted community with clubhouse and landscaped parks.', base: 3200000 },
  { name: 'Vision Heights', location: 'Kharadi, Pune', description: 'Premium NA plots close to the IT corridor.', base: 4500000 },
  { name: 'Riverfront Enclave', location: 'Wagholi, Pune', description: 'Riverside villa plots with 24×7 security.', base: 2600000 },
  { name: 'Sunrise Meadows', location: 'Undri, Pune', description: 'Affordable residential plots with ready infrastructure.', base: 1900000 }
];
const TEAM = [
  ['Priya Sharma', 'ADMIN'], ['Rohit Kulkarni', 'SALESPERSON'], ['Sneha Patil', 'SALESPERSON'], ['Amit Deshmukh', 'SALESPERSON'], ['Kavya Iyer', 'SALESPERSON']
] as const;

async function main() {
  const db = await openDatabase();
  await migrate(db);
  const target = new URL(process.env.DATABASE_URL || 'postgresql://localhost/unknown');
  console.log(`Resetting demo data in database "${target.pathname.slice(1)}" on ${target.hostname}…`);

  await transaction(db, async client => {
    await client.query(`TRUNCATE
      lead_activities, followups, notifications, calendar_events, site_visits, booking_payments, booking_documents, booking_steps,
      plot_holds, commissions, plot_bookings, lead_documents, lead_enquiries, whatsapp_messages, webhook_events, leads,
      payment_plan_milestones, payment_plans, project_sales_assignments, plots, channel_partner_projects, channel_partner_documents,
      channel_partner_sessions, commission_slabs, channel_partners, campaigns, realestate_projects, password_reset_requests, audit_logs
      RESTART IDENTITY CASCADE`);
    await client.query("DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE role<>'ADMIN' OR email LIKE '%@demo.gomatavision.local')");
    await client.query("UPDATE users SET active=FALSE WHERE active AND email LIKE '%@demo.gomatavision.local'");
    await client.query("UPDATE licence_limits SET seat_limit=GREATEST(seat_limit,allocated+10) WHERE role IN ('ADMIN','SALESPERSON')");
    await client.query('DELETE FROM pipeline_stages');
    await insertBuiltinStages(client);
    await seed(client);
  });
  console.log('Demo data loaded.');
  await (db as Db & { end?: () => Promise<void> }).end?.();
}

async function seed(db: Db) {
  const admin = (await db.query<{ id: number }>("SELECT id FROM users WHERE role='ADMIN' AND email NOT LIKE '%@demo.gomatavision.local' ORDER BY id LIMIT 1")).rows[0];
  if (!admin) throw new Error('No administrator account exists; start the app once to create it.');
  const unusable = bcrypt.hashSync(crypto.randomBytes(24).toString('hex'), 10);
  const team: number[] = [admin.id];
  for (const [name, role] of TEAM) {
    const email = `${name.toLowerCase().replace(/[^a-z]+/g, '.')}@demo.gomatavision.local`;
    team.push((await db.query<{ id: number }>('INSERT INTO users(name,email,password_hash,role) VALUES ($1,$2,$3,$4) ON CONFLICT(email) DO UPDATE SET active=TRUE,role=EXCLUDED.role RETURNING id', [name, email, unusable, role])).rows[0].id);
  }
  const sellers = team.slice(1);

  const projects: Array<{ id: number; name: string; base: number }> = [];
  for (const project of PROJECTS) {
    const id = (await db.query<{ id: number }>('INSERT INTO realestate_projects(name,location,description,created_by) VALUES ($1,$2,$3,$4) RETURNING id', [project.name, project.location, project.description, admin.id])).rows[0].id;
    projects.push({ id, name: project.name, base: project.base });
  }
  const plots: Array<{ id: number; projectId: number; price: number; used: boolean }> = [];
  for (const project of projects) {
    for (let index = 1; index <= 10; index++) {
      const area = pick([1000, 1200, 1500, 1800, 2000, 2400]);
      const price = Math.round((project.base * area) / 1500 / 10000) * 10000;
      const id = (await db.query<{ id: number }>(
        'INSERT INTO plots(project_id,plot_number,area,facing,base_price,minimum_token) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
        [project.id, `${project.name.split(' ')[0].slice(0, 3).toUpperCase()}-${String(index).padStart(3, '0')}`, area, pick(['East', 'West', 'North', 'South', 'North-East']), price, Math.round(price * 0.05)]
      )).rows[0].id;
      plots.push({ id, projectId: project.id, price, used: false });
    }
  }

  const campaigns: number[] = [];
  for (const [name, platform, budget, status] of [
    ['Diwali Plot Festival', 'META', 250000, 'COMPLETED'], ['Hinjewadi Search Ads', 'GOOGLE', 180000, 'ACTIVE'],
    ['Instagram Reels — Greens', 'INSTAGRAM', 90000, 'ACTIVE'], ['Weekend Site Tours', 'WHATSAPP', 40000, 'PAUSED']
  ] as const) {
    campaigns.push((await db.query<{ id: number }>(
      'INSERT INTO campaigns(name,platform,project_id,start_date,end_date,budget,status,description,created_by) VALUES ($1,$2,$3,CURRENT_DATE-90,CURRENT_DATE+30,$4,$5,$6,$7) RETURNING id',
      [name, platform, pick(projects).id, budget, status, `${name} lead generation campaign`, admin.id]
    )).rows[0].id);
  }

  const partners: number[] = [];
  for (const [name, company, phone, city, status] of [
    ['Sanjay Mehta', 'Mehta Realty', '9822011001', 'Pune', 'VERIFIED'], ['Farah Khan', 'Prime Estates', '9822011002', 'Mumbai', 'VERIFIED'], ['Vikram Rao', 'Rao Properties', '9822011003', 'Pune', 'PENDING']
  ] as const) {
    const id = (await db.query<{ id: number }>(
      'INSERT INTO channel_partners(name,company,phone,email,city,commission_type,commission_value,verification_status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
      [name, company, phone, `${name.split(' ')[0].toLowerCase()}@demo-partner.local`, city, 'PERCENT', 2, status]
    )).rows[0].id;
    partners.push(id);
    for (const project of projects.slice(0, 2)) await db.query('INSERT INTO channel_partner_projects(partner_id,project_id) VALUES ($1,$2)', [id, project.id]);
  }

  // Leads spread over the current year, weighted towards recent months.
  const now = new Date();
  const yearStart = new Date(now.getFullYear(), 0, 1).getTime();
  const span = now.getTime() - yearStart;
  const usedPhones = new Set<string>();
  const total = 140;
  for (let index = 0; index < total; index++) {
    const recency = Math.pow(rand(), 0.55); // skews towards today
    let created = new Date(yearStart + recency * span - between(0, 3) * 3600000);
    if (index < 8) created = new Date(now.getTime() - between(0, 6) * 3600000); // a few captured today
    const ageDays = (now.getTime() - created.getTime()) / DAY;
    let stage: string = weighted(STAGES);
    if (ageDays < 2) stage = weighted([['NEW', 6], ['CONTACTED', 3], ['FOLLOW_UP', 1]]);
    else if (ageDays < 10 && (stage === 'WON' || stage === 'LOST')) stage = 'NEGOTIATION';

    const first = pick(FIRST), last = pick(LAST);
    let phone = '';
    do phone = `${pick(['9', '8', '7'])}${String(between(100000000, 999999999))}`; while (usedPhones.has(phone));
    usedPhones.add(phone);
    const source = weighted(SOURCES);
    const type = stage === 'WON' || stage === 'BOOKING_PENDING' || stage === 'NEGOTIATION' ? weighted([['HOT', 7], ['WARM', 3]]) : weighted([['HOT', 3], ['WARM', 5], ['COLD', 3]]);
    const project = pick(projects);
    const owner = pick(sellers);
    const budget = project.base * (0.8 + rand() * 0.8);
    const contacted = stage === 'NEW' ? null : new Date(Math.min(now.getTime(), created.getTime() + between(1, 30) * 3600000));
    const progress = Math.min(ageDays, 60) * (0.4 + rand() * 0.6);
    const moved = stage === 'NEW' ? created : new Date(Math.min(now.getTime() - 3600000, created.getTime() + progress * DAY));
    const ist = new Date(created.getTime() + 5.5 * 3600000);
    const lostReason = stage === 'LOST' ? pick(['PRICE_ISSUE', 'BUDGET_ISSUE', 'LOCATION_ISSUE', 'PURCHASED_ELSEWHERE', 'NO_RESPONSE']) : null;

    const lead = (await db.query<{ id: number }>(
      `INSERT INTO leads(enquiry_date,enquiry_time,name,address,contact,reference_name,lead_type,lead_source,workflow_status,status,created_by,assigned_to,
        created_at,updated_at,pipeline_updated_at,first_contacted_at,last_contact_at,project_name,city,email,property_type,budget_min,budget_max,
        expected_deal_value,priority,lead_score,contact_outcome,lost_reason,campaign_id,channel_partner_id,response_sla_due_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$16,$17,'Pune',$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29) RETURNING id`,
      [ist.toISOString().slice(0, 10), ist.toISOString().slice(11, 16), `${first} ${last}`, `${pick(AREAS)}, Pune`, phone,
        source === 'OTHER' ? pick(['Channel partner', 'Instagram ad', 'Meta lead form', 'Referral']) : source === 'WEBSITE' ? pick(['Google search', 'Website enquiry form']) : pick(['Hoarding', 'Friend', 'Newspaper', 'Existing customer']),
        type, source, stage, stage === 'WON' ? 'CONVERTED' : stage === 'LOST' ? 'INACTIVE' : 'ACTIVE', admin.id, owner,
        created, moved, moved, contacted, stage === 'NEW' ? null : project.name,
        `${first.toLowerCase()}.${last.toLowerCase()}${between(1, 99)}@example.com`, pick(['Residential plot', 'Villa plot', 'Investment plot']),
        Math.round(budget * 0.9 / 10000) * 10000, Math.round(budget * 1.15 / 10000) * 10000, Math.round(budget / 10000) * 10000,
        type === 'HOT' ? 'HIGH' : type === 'WARM' ? 'MEDIUM' : 'LOW', type === 'HOT' ? between(70, 95) : type === 'WARM' ? between(45, 70) : between(15, 45),
        contacted ? pick(['INTERESTED', 'CALL_LATER', 'SITE_VISIT_REQUESTED']) : null, lostReason,
        source === 'WEBSITE' || (source === 'OTHER' && rand() < 0.5) ? pick(campaigns) : null,
        source === 'OTHER' && rand() < 0.4 ? pick(partners) : null, new Date(created.getTime() + 30 * 60000)]
    )).rows[0];

    await db.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata,created_at) VALUES ($1,$2,'CREATED',$3,$4,$5)",
      [lead.id, admin.id, `Lead captured as ${type} via ${source.replace('_', ' ').toLowerCase()}`, { source }, created]);
    const path = stage === 'LOST' ? ['CONTACTED', 'LOST'] : ORDER.slice(1, ORDER.indexOf(stage) + 1);
    let previous = 'NEW';
    for (const [step, next] of path.entries()) {
      const at = new Date(created.getTime() + ((moved.getTime() - created.getTime()) * (step + 1)) / path.length);
      await db.query("INSERT INTO lead_activities(lead_id,user_id,type,content,metadata,created_at) VALUES ($1,$2,'STAGE_CHANGED',$3,$4,$5)",
        [lead.id, owner, `${LABEL[previous]} → ${LABEL[next]} — ${pick(['Discussed requirements', 'Customer confirmed budget', 'Shared brochure and price sheet', 'Customer keen to proceed', 'Followed up on call'])}`, { fromStage: previous, toStage: next }, at]);
      previous = next;
    }

    // Reminders and visits.
    if (stage === 'FOLLOW_UP' || stage === 'SITE_VISIT' || stage === 'OFFICE_VISIT') {
      const due = weighted([['today', 4], ['overdue', 2], ['future', 5]]);
      const scheduled = due === 'today' ? new Date(now.getTime() + between(1, 8) * 3600000) : due === 'overdue' ? new Date(now.getTime() - between(1, 48) * 3600000) : new Date(now.getTime() + between(1, 10) * DAY);
      await db.query('INSERT INTO followups(lead_id,assigned_to,scheduled_at,remark,created_by,kind,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [lead.id, owner, scheduled, stage === 'FOLLOW_UP' ? 'Call to discuss payment plan' : stage === 'SITE_VISIT' ? `Site visit at ${project.name}` : 'Meeting at sales office', admin.id, stage, moved]);
      if (stage === 'SITE_VISIT') {
        await db.query("INSERT INTO site_visits(lead_id,project_id,scheduled_at,status,notes,created_by) VALUES ($1,$2,$3,'SCHEDULED',$4,$5)", [lead.id, project.id, scheduled, 'Pick-up arranged from Baner', owner]);
        await db.query('UPDATE leads SET site_visit_at=$1 WHERE id=$2', [scheduled, lead.id]);
      }
    }
    if (ORDER.indexOf(stage) >= ORDER.indexOf('SITE_VISIT_COMPLETED')) {
      const visited = new Date(Math.max(created.getTime() + DAY, moved.getTime() - between(2, 12) * DAY));
      await db.query("INSERT INTO site_visits(lead_id,project_id,scheduled_at,status,notes,feedback,customer_interest,created_by,created_at) VALUES ($1,$2,$3,'COMPLETED',$4,$5,$6,$7,$3)",
        [lead.id, project.id, visited, 'Visited with family', pick(['Liked the location and amenities', 'Wants a corner plot', 'Comparing with another project', 'Ready to book after loan approval']), pick(['HIGH', 'MEDIUM', 'HIGH']), owner]);
      await db.query("INSERT INTO followups(lead_id,assigned_to,scheduled_at,remark,created_by,kind,status,completed_at,completion_remark) VALUES ($1,$2,$3,'Site visit',$4,'SITE_VISIT','COMPLETED',$3,'Visit completed')", [lead.id, owner, visited, admin.id]);
    }

    if (stage === 'WON') {
      const available = plots.filter(plot => !plot.used && plot.projectId === project.id);
      const plot = available[0] || plots.find(item => !item.used);
      if (plot) {
        plot.used = true;
        const bookingDate = new Date(moved.getTime() + 5.5 * 3600000).toISOString().slice(0, 10);
        const quoted = Math.round(plot.price * (0.95 + rand() * 0.08) / 10000) * 10000;
        const token = Math.round(quoted * 0.1 / 1000) * 1000;
        const bookingStatus = rand() < 0.25 ? 'COMPLETED' : 'ACTIVE';
        const booking = (await db.query<{ id: number }>(
          'INSERT INTO plot_bookings(plot_id,lead_id,customer_name,customer_contact,quoted_price,token_amount,booking_date,status,created_by,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id',
          [plot.id, lead.id, `${first} ${last}`, phone, quoted, token, bookingDate, bookingStatus, owner, moved]
        )).rows[0];
        await db.query("INSERT INTO booking_payments(booking_id,amount,paid_at,mode,reference,received_by) VALUES ($1,$2,$3,'BANK_TRANSFER',$4,$5)", [booking.id, token, bookingDate, `TXN${100000 + booking.id}`, owner]);
        if (bookingStatus === 'COMPLETED') await db.query("INSERT INTO booking_payments(booking_id,amount,paid_at,mode,reference,received_by) VALUES ($1,$2,$3,'BANK_TRANSFER',$4,$5)", [booking.id, quoted - token, bookingDate, `TXN${200000 + booking.id}`, owner]);
        await db.query('UPDATE plots SET status=$1 WHERE id=$2', [bookingStatus === 'COMPLETED' ? 'SOLD' : 'RESERVED', plot.id]);
      }
    }
  }

  // A few standalone tasks and meetings for today's schedule.
  const today = new Date(now);
  for (const [title, type, hours] of [['Weekly sales review', 'MEETING', 2], ['Send price sheets to new enquiries', 'TASK', 4], ['Channel partner meet — Mehta Realty', 'MEETING', 26], ['Update inventory availability', 'TASK', -3]] as const) {
    await db.query('INSERT INTO calendar_events(title,description,event_type,starts_at,ends_at,assigned_to,created_by,priority) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [title, `${title} (demo)`, type, new Date(today.getTime() + hours * 3600000), new Date(today.getTime() + (hours + 1) * 3600000), pick(team), admin.id, type === 'MEETING' ? 'HIGH' : 'MEDIUM']);
  }
}

await main();
