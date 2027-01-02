/* Turns REST responses and MQTT messages into state values for ONE printer.
   Pure logic without an ioBroker dependency, so it can be tested on its own.
   Rules: "finished" only on state finished, pause code 10401 = user, supplies_usage is in mm,
   temperatures only on a change of at least 1 °C, job values sent during fod/auto_leveling still belong to the previous job. */

export type Value = string | number | boolean | null;
export interface Write {
    id: string;
    value: Value;
}

/* Filament used by one print per ACE slot */
export interface SlotUsage {
    slot: number; // 1..4 (index + 1)
    unit?: 'head'; // only set for the rack in the print head (Kobra X without ACE); missing = ACE
    grams: number; // extrapolated from the printed mm when aborted
    planned: number; // according to the slicer
    color: string;
    material: string;
    sku: string;
    manual: boolean;
    remainingBefore: number | null;
    remainingAfter: number | null; // consumables_percent
}
export interface Usage {
    taskId: string;
    file: string;
    result: 'finished' | 'stopped' | 'error';
    start: string | null;
    end: string;
    mm: number;
    source: 'plan' | 'mm';
    slots: SlotUsage[];
}
export interface Plan {
    taskId: string;
    grams: number[];
    material: string;
    fromProject?: boolean; // from the project list instead of PrintStart
}
/* Printed mm per slot, measured at the slot changes. slot/from = slot being fed (1..n, 0 = unknown) and the mm at
   which it was loaded, mm = closed sections by slot index. Changes only on a slot change. */
export interface Fed {
    slot: number;
    from: number;
    mm: number[];
}
export interface JobMemo {
    taskId: string;
    start: string | null;
    remaining: (number | null)[];
    fed?: Fed;
    plannedG?: number | null; // estimate_weight of PrintStart for this job
}

const STATUS: Record<string, string> = {
    downloading: 'downloading',
    checking: 'checking',
    fod: 'checking',
    auto_leveling: 'leveling',
    preheating: 'heating',
    printing: 'printing',
    pausing: 'paused',
    paused: 'paused',
    resuming: 'resuming',
    resumed: 'printing',
    finished: 'finished',
    stopping: 'stopping',
    stoped: 'stopped',
    failed: 'error',
};
/* in these states progress/remain_time/curr_layer belong to the running job */
const JOB_VALUES_VALID = new Set([
    'preheating',
    'printing',
    'pausing',
    'paused',
    'resuming',
    'resumed',
    'finished',
    'stopping',
    'stoped',
    'failed',
]);
const RESULT: Record<string, Usage['result']> = {
    finished: 'finished',
    stoped: 'stopped',
    failed: 'error',
};

/* g per mm of 1.75 mm filament: cross-section 2.405 mm² × density */
const DENSITY: Record<string, number> = {
    PLA: 1.24,
    PETG: 1.27,
    ABS: 1.04,
    ASA: 1.07,
    TPU: 1.21,
    PA: 1.14,
    PC: 1.2,
};
export const gramsPerMm = (material: string) =>
    0.0024053 * (DENSITY[material?.toUpperCase().replace(/[^A-Z]/g, '')] ?? 1.24);

const hex = (c: unknown) =>
    Array.isArray(c) && c.length >= 3
        ? `#${c
              .slice(0, 3)
              .map(x =>
                  Math.max(0, Math.min(255, Number(x) || 0))
                      .toString(16)
                      .padStart(2, '0'),
              )
              .join('')}`
        : '';
const num = (v: unknown): number | null =>
    v === null || v === undefined || v === '' || isNaN(Number(v)) ? null : Number(v);
const iso = (ms: number) => new Date(ms).toISOString();

/* Units in multi_color_box. Kobra X (machine type 20030): id -1 = the 4-channel rack in the print head (its own
   feeder), id 0 = the first ACE 2 Pro (unit_no 1). Kobra S1/3: one ACE with id 0. Without an id: ACE (previous
   behaviour). Further ACEs (id >= 1) are not mapped yet: there is no data for two units. Via REST the Kobra X reports
   only the rack. Format: anycubic-cloud-api 0.4.38, hass-anycubic #33/#34, issue #43. */
export type Unit = 'ace' | 'head';
function unitOf(b: any): Unit | null {
    if (!b || typeof b !== 'object') {
        return null;
    }
    if (b.id === undefined || b.id === null) {
        return 'ace';
    }
    const id = Number(b.id);
    return id === -1 ? 'head' : id === 0 ? 'ace' : null;
}
/* first entry per unit */
function pickBoxes(x: unknown): Partial<Record<Unit, any>> {
    const out: Partial<Record<Unit, any>> = {};
    for (const b of Array.isArray(x) ? x : x ? [x] : []) {
        const u = unitOf(b);
        if (u && !out[u]) {
            out[u] = b;
        }
    }
    return out;
}

type Slot = { color: string; material: string; sku: string; remaining: number | null; manual: boolean };
const NO_SLOT: Slot = { color: '', material: '', sku: '', remaining: null, manual: false };
/* states in which job values of a progress-only update (Kobra X: print/update/updated without task id) belong to the job */
const JOB_RUNNING = new Set(['heating', 'printing', 'paused', 'resuming']);

export class PrinterModel {
    /* last written values by relative ID, so only changes are written */
    values = new Map<string, Value>();
    plan: Plan | null = null;
    history: Usage[] = [];
    private jobStart: string | null = null;
    private remainingAtStart: (number | null)[] = [];
    private slots: Slot[] = []; // ACE
    private headSlots: Slot[] = []; // rack in the print head (Kobra X)
    private units = new Set<Unit>(); // units the printer has reported
    /* units whose RFID spools have reported a remaining amount above 0 (Kobra S1). The Kobra 3 V2 reports 0 % for
       every RFID spool, which is no measurement: until a unit has shown a real value, 0 stays empty. */
    private measures = new Set<Unit>();
    private taskId = '';
    private file = '';
    private mm = 0;
    private fed: Fed = { slot: 0, from: 0, mm: [] };
    private tracked = false; // the whole job was followed over MQTT, so the measured mm per slot are complete
    private started: { taskId: string; grams: number } | null = null; // planned total from PrintStart
    private failed: { taskId: string; progress: number } | null = null; // failed job, see lateAfterFailure()

    constructor(memo?: { plan?: Plan | null; history?: Usage[]; job?: JobMemo }) {
        this.plan = memo?.plan ?? null;
        this.history = memo?.history ?? [];
        if (memo?.job) {
            this.taskId = memo.job.taskId;
            this.jobStart = memo.job.start;
            this.remainingAtStart = memo.job.remaining;
            this.fed = memo.job.fed ?? this.fed;
            if (memo.job.plannedG) {
                this.started = { taskId: memo.job.taskId, grams: memo.job.plannedG };
            }
        }
    }

    /* State that must survive an adapter restart; main.ts stores it in job.internal */
    memo(): { plan: Plan | null; job: JobMemo } {
        return {
            plan: this.plan,
            job: {
                taskId: this.taskId,
                start: this.jobStart,
                remaining: this.remainingAtStart,
                fed: this.fed,
                plannedG: this.started?.taskId === this.taskId ? this.started.grams : null,
            },
        };
    }

    private set(out: Write[], id: string, value: Value, threshold = 0) {
        if (value === undefined) {
            return;
        }
        const old = this.values.get(id);
        if (old === value) {
            return;
        }
        if (threshold && typeof old === 'number' && typeof value === 'number' && Math.abs(old - value) < threshold) {
            return;
        }
        this.values.set(id, value);
        out.push({ id, value });
    }

    /* online plus its inverse for #48 (role indicator.maintenance.unreach, needed by typedetector) */
    private setOnline(out: Write[], online: boolean) {
        this.set(out, 'online', online);
        this.set(out, 'unreachable', !online);
    }

    /* ---------- REST ---------- */

    /* entry of getPrinters: master data and counters */
    fromList(d: any): Write[] {
        const a: Write[] = [];
        this.set(a, 'name', d.name ?? '');
        this.set(a, 'model', d.model ?? '');
        this.setOnline(a, d.device_status === 1);
        this.set(a, 'statistics.prints', num(d.print_count));
        this.set(a, 'statistics.printTime', d.print_totaltime ?? '');
        this.set(a, 'statistics.material', d.material_used ?? '');
        return a;
    }

    /* /v2/printer/info: complete current state (start and resync) */
    fromInfo(i: any): Write[] {
        const a: Write[] = [];
        this.setOnline(a, i.device_status === 1);
        this.set(a, 'firmware', i.version?.firmware_version ?? '');
        this.set(a, 'firmwareUpdate', i.version?.need_update === 1);
        if (i.parameter) {
            this.temperatures(a, i.parameter);
        }
        const boxes = pickBoxes(i.multi_color_box);
        if (boxes.ace) {
            this.box(a, 'ace', boxes.ace, true);
        }
        if (boxes.head) {
            this.box(a, 'head', boxes.head, true);
        }
        const p = i.project;
        if (p && p.print_status === 1 && !this.lateAfterFailure(String(p.task_id ?? ''), p.progress)) {
            /* a print is running: take over the job values, derive the status from pause */
            this.jobBegin(a, String(p.task_id ?? ''), p.name ?? '', Date.now() - (Number(p.print_time) || 0) * 60_000);
            this.set(a, 'status', p.pause ? 'paused' : (this.values.get('status') as string) || 'printing');
            this.jobValues(a, {
                progress: p.progress,
                remain_time: p.remain_time,
                print_time: p.print_time,
                curr_layer: p.curr_layer,
                total_layers: p.total_layers,
                supplies_usage: p.supplies_usage,
            });
            /* estimate_supplies_usage_g can hold only the first slot of a multi-color print (seen: Kobra 3 V2), so the
               total of PrintStart and the slicer plan come first */
            const plannedG =
                (this.started?.taskId === this.taskId ? this.started.grams : 0) ||
                (this.plan?.taskId === this.taskId ? this.plan.grams.reduce((x, y) => x + y, 0) : 0) ||
                Number(p.estimate_supplies_usage_g);
            if (plannedG) {
                this.set(a, 'job.filamentPlannedG', Math.round(plannedG * 100) / 100);
            }
            this.set(a, 'busy', true);
        } else if (!this.values.has('status')) {
            this.set(a, 'status', 'idle');
            this.set(a, 'busy', false);
        }
        return a;
    }

    /* Slicer plan from getProjects (slice_result "filament used [g]"), in case PrintStart was missed */
    planFromProject(p: any) {
        if (!p || (this.plan?.taskId === String(p.taskid) && this.plan.grams.some(g => g > 0))) {
            return;
        }
        try {
            const sr = typeof p.slice_result === 'string' ? JSON.parse(p.slice_result) : p.slice_result;
            const g = sr?.['filament used [g]'];
            const sp = typeof p.slice_param === 'string' ? JSON.parse(p.slice_param) : p.slice_param;
            const material =
                (sp?.paint_infos ?? [])
                    .map((x: any) => x.material_type)
                    .filter(Boolean)
                    .join(';') || String(sp?.filament_type ?? '');
            const grams = Array.isArray(g) ? g.map(Number) : [];
            if (grams.some(x => x > 0) && grams.every(x => !isNaN(x))) {
                this.plan = { taskId: String(p.taskid), grams, material, fromProject: true };
            }
        } catch {
            /* no plan */
        }
    }

    /* A remembered job that was never closed — used to decide whether to look it up in the project
       list during a resync (the status values do not survive a restart, but taskId does via the memo). */
    hasOpenJob(): boolean {
        return !!this.taskId && !this.history.some(v => v.taskId === this.taskId);
    }

    /* Catch up on a print end that was missed over MQTT (adapter offline or restarted mid-print): the
       cloud no longer reports it as running, so take the final result from the project list and close
       the job. jobEnd keeps the usage from being booked twice (history guard). */
    finishMissed(projects: any[], now = Date.now()): Write[] {
        const a: Write[] = [];
        if (!this.hasOpenJob()) {
            return a;
        }
        const p = (projects ?? []).find(x => String(x.taskid) === this.taskId);
        if (!p) {
            return a; // not in the list (yet) → try again next resync, never guess
        }
        const result: Usage['result'] | null =
            p.print_status === 2 ? 'finished' : p.print_status === 3 ? 'stopped' : null;
        if (!result) {
            return a; // still running or an unknown status → nothing to catch up
        }
        this.tracked = false; // the end was missed, so the measured mm are incomplete
        this.planFromProject(p); // plan may be needed for the usage of a finished print
        this.set(a, 'status', result);
        this.set(a, 'statusRaw', `project/print_status/${p.print_status}`);
        this.jobEnd(a, result, p.end_time ? Number(p.end_time) * 1000 : now);
        this.taskId = ''; // close the job so we do not reconsider it on every resync (an aborted print
        //                    with 0 g leaves no history entry, which would otherwise keep it "open")
        return a;
    }

    /* ---------- MQTT ---------- */

    fromMqtt(m: any, now = Date.now()): Write[] {
        const a: Write[] = [];
        if (!m || typeof m !== 'object' || !m.type) {
            return a;
        }
        const d = m.data && typeof m.data === 'object' ? m.data : {};
        const kind = `${m.type}/${m.action}/${m.state}`;
        if (m.code != null && m.code !== 200 && m.type !== 'buried') {
            this.set(a, 'message.lastCode', Number(m.code));
            this.set(a, 'message.lastText', String(m.msg ?? ''));
            this.set(a, 'message.lastRaw', kind);
            this.set(a, 'message.lastTime', iso(now));
        }
        switch (m.type) {
            case 'print':
                this.print(a, m, d, now);
                break;
            case 'status':
                if (m.action === 'workReport') {
                    if (m.state === 'free') {
                        this.failed = null;
                    }
                    this.set(a, 'busy', m.state === 'busy');
                }
                if (m.action === 'onlineReport') {
                    this.setOnline(a, m.state !== 'offline');
                }
                break;
            case 'lastWill':
                /* lastWill/onlineReport is sent with state "offline" AND "online" (e.g. printer wakes up from sleep) */
                this.setOnline(a, m.state === 'online');
                break;
            case 'tempature':
                this.temperatures(a, d);
                break;
            case 'fan':
                this.fans(a, d);
                break;
            case 'info':
                /* info/report (about once a minute): the Kobra 3 V2 sends the auxiliary and ACE fan only here, its fan
                   messages hold just the part cooling fan. The part fan stays with the fan messages (more recent). */
                if (m.action === 'report') {
                    this.fans(a, d, false);
                }
                break;
            case 'light': {
                /* lights: [{ type, status, brightness }] or one such object. Seen: Kobra S1 type 2 (the only light),
                   Kobra 3 V2 type 1 (main light) and type 3 (switches with the camera, most likely its LED).
                   So type 3 is skipped; without a type the object is the light (previous behaviour). */
                const all = Array.isArray(d.lights) ? d.lights : [d];
                const l = all.find((x: any) => x && 'status' in x && x.type !== 3);
                if (l) {
                    this.set(a, 'light', l.status === 1);
                    this.set(a, 'lightBrightness', num(l.brightness));
                }
                break;
            }
            case 'aiSettings':
                if (d.ai_settings) {
                    this.set(a, 'ai.enabled', d.ai_settings.status !== 0);
                    this.set(a, 'ai.sensitivity', JSON.stringify(d.ai_settings.sensitivity_level ?? null));
                }
                break;
            case 'multiColorBox':
                if (Array.isArray(d.multi_color_box)) {
                    const boxes = pickBoxes(d.multi_color_box);
                    for (const u of ['ace', 'head'] as const) {
                        if (boxes[u]) {
                            this.box(a, u, boxes[u]);
                        }
                    }
                }
                if ('loaded_slot' in d && !Array.isArray(d.multi_color_box)) {
                    /* autoUpdateInfo: { id, loaded_slot } of one unit */
                    const u = unitOf(d);
                    if (u) {
                        this.setSlot(a, u, Number(d.loaded_slot) + 1);
                    }
                }
                break;
            case 'extfilbox':
                /* Kobra X, at the end of a filament change: current_filament "<box>-<slot>", both from 0 ("0-3" = slot 4
                   on the screen); empty = retracted, the slot stays. Which unit the box number means next to an ACE is
                   not confirmed, so only used while the printer has reported a single unit. */
                if (m.action === 'auto' && typeof d.current_filament === 'string' && this.units.size === 1) {
                    const [b, s] = d.current_filament.split('-').map(x => Number(x));
                    if (b === 0 && s >= 0 && s < 16) {
                        this.setSlot(a, [...this.units][0], s + 1);
                    }
                }
                break;
            case 'buried':
                if (m.action === 'PrintStart' && d.taskid) {
                    const g = String(d.print_filaments_weight ?? '')
                        .replace(/g\s*$/i, '')
                        .split(',')
                        .map(x => Number(x.trim()));
                    /* the field can be empty (Kobra 3 V2, reprints on the S1): that is no plan, not a plan of 0 g */
                    if (g.some(x => x > 0) && g.every(x => !isNaN(x))) {
                        this.plan = {
                            taskId: String(d.taskid),
                            grams: g,
                            material: String(d.print_filaments ?? ''),
                        };
                    }
                    const total = num(d.estimate_weight);
                    this.started = total ? { taskId: String(d.taskid), grams: total } : null;
                    this.set(a, 'job.filamentPlannedG', total);
                    if (d.storage_total) {
                        this.set(
                            a,
                            'storage.usedPercent',
                            Math.round((Number(d.storage_used) / Number(d.storage_total)) * 100),
                        );
                    }
                }
                break;
        }
        return a;
    }

    /* only the fields the message holds: a message without a fan must not empty its value */
    private fans(a: Write[], d: any, part = true) {
        if (part && 'fan_speed_pct' in d) {
            this.set(a, 'fan.part', num(d.fan_speed_pct));
        }
        if ('aux_fan_speed_pct' in d) {
            this.set(a, 'fan.auxiliary', num(d.aux_fan_speed_pct));
        }
        if ('box_fan_level' in d) {
            this.set(a, 'fan.ace', num(d.box_fan_level));
        }
    }

    /* The Kobra S1 reports "printing" once more right after "failed" (seen with code 10409, same task id, same progress).
       Taken over, the print would count as running again and switching the printer off as a lost connection. So
       "printing" of the failed job is skipped until the progress rises above the value at the failure; anything else
       (another task, a preparation phase, resume, printer free) ends this at once. */
    private lateAfterFailure(taskId: string, progress: unknown): boolean {
        if (this.failed && (taskId !== this.failed.taskId || Number(progress) > this.failed.progress)) {
            this.failed = null;
        }
        return !!this.failed;
    }

    private print(a: Write[], m: any, d: any, now: number) {
        const state = String(m.state);
        const tid = d.taskid ? String(d.taskid) : this.taskId;
        if (state === 'printing') {
            if (this.lateAfterFailure(tid, d.progress)) {
                return;
            }
        } else if (STATUS[state] && state !== 'failed') {
            this.failed = null;
        }
        if (tid && tid !== this.taskId && state !== 'finished' && state !== 'stoped') {
            this.jobBegin(a, tid, d.display_filename ?? d.filename ?? '', now);
            this.tracked = true;
        }
        if (d.display_filename || d.filename) {
            this.file = String(d.display_filename ?? d.filename).replace(/\.gcode$/i, '');
            this.set(a, 'job.file', this.file);
        }
        if (d.source_info?.models) {
            this.set(a, 'job.models', d.source_info.models.map((x: any) => x.name).join(', '));
        }
        if (d.source_info?.plate_index != null) {
            this.set(a, 'job.plate', Number(d.source_info.plate_index));
        }
        this.set(a, 'statusRaw', `print/${m.action}/${state}`);
        if (STATUS[state]) {
            this.set(a, 'status', STATUS[state]);
        }
        if (state === 'downloading') {
            this.set(a, 'job.downloadProgress', num(d.progress));
        }
        if (JOB_VALUES_VALID.has(state)) {
            /* "failed" comes without values: the progress reached stays */
            this.jobValues(a, d, state === 'failed');
        } else if (state === 'updated' && this.taskId && JOB_RUNNING.has(String(this.values.get('status')))) {
            /* Kobra X: progress between the reports, without task id and often only some of the fields */
            this.jobValues(a, d, true);
        }
        if ('channel_no' in d) {
            this.channel(a, d, state);
        }
        if (m.action === 'pause' && m.code != null) {
            this.set(a, 'job.pauseCode', Number(m.code));
            this.set(a, 'job.pauseReason', m.code === 10401 ? 'user' : String(m.msg ?? 'error'));
        }
        if (state === 'resumed') {
            this.set(a, 'job.pauseCode', 0);
            this.set(a, 'job.pauseReason', '');
        }
        if (state === 'failed') {
            this.failed = { taskId: this.taskId, progress: Number(this.values.get('job.progress')) || 0 };
        }
        if (RESULT[state]) {
            this.jobEnd(a, RESULT[state], now);
        }
    }

    private jobBegin(a: Write[], taskId: string, file: string, now = Date.now()) {
        if (taskId === this.taskId) {
            return;
        }
        this.taskId = taskId;
        this.jobStart = iso(now);
        this.mm = 0;
        this.tracked = false;
        this.fed = { slot: Math.max(0, this.feed().active + 1), from: 0, mm: [] };
        this.remainingAtStart = this.feed().slots.map(s => s.remaining);
        this.set(a, 'job.taskId', taskId);
        this.set(a, 'job.start', this.jobStart);
        this.set(a, 'job.end', '');
        this.set(a, 'job.pauseCode', 0);
        this.set(a, 'job.pauseReason', '');
        this.set(a, 'job.models', '');
        this.set(a, 'job.filamentMm', 0);
        this.set(a, 'job.filamentG', 0);
        /* the printer sends these only from the first layer on, until then they would show the previous print */
        this.set(a, 'job.progress', 0);
        this.set(a, 'job.layer', 0);
        this.set(a, 'job.layerTotal', 0);
        this.set(a, 'job.elapsedTime', 0);
        this.set(a, 'job.remainingTime', 0);
        if (file) {
            this.set(a, 'job.file', file.replace(/\.gcode$/i, ''));
        }
        this.set(a, 'event.finished', false);
    }

    /* Kobra X: the channel being fed, counted from 1 within its unit. print/start with state *_filament_feeding names the
       unit (extfilbox_ = the rack in the print head, ace_ = ACE with unit_no); print/update carries channel_no alone,
       which is only unambiguous while a single unit is known. The ACE's own loaded_slot freezes after the first
       changes of a print (hass-anycubic #34), so this is the reliable source. */
    private channel(a: Write[], d: any, state: string) {
        const ch = Number(d.channel_no);
        if (!(ch >= 1 && ch <= 16) || state.endsWith('_unfeeding') || state === 'nozzle_purging') {
            return; // steps of a change that do not say what is loaded
        }
        let unit: Unit | undefined;
        if (state === 'extfilbox_filament_feeding') {
            unit = 'head';
        } else if (d.unit_no != null) {
            unit = Number(d.unit_no) === 1 ? 'ace' : undefined; // unit_no 1 = first ACE (id 0); more are not mapped
        } else if (state === 'ace_filament_feeding') {
            unit = 'ace';
        } else if (this.units.size === 1) {
            unit = [...this.units][0];
        }
        if (unit) {
            this.setSlot(a, unit, ch);
        }
    }

    private jobValues(a: Write[], d: any, onlyPresent = false) {
        const take = (id: string, key: string) => {
            if (!onlyPresent || key in d) {
                this.set(a, id, num(d[key]));
            }
        };
        take('job.progress', 'progress');
        take('job.remainingTime', 'remain_time');
        take('job.elapsedTime', 'print_time');
        take('job.layer', 'curr_layer');
        take('job.layerTotal', 'total_layers');
        if (num(d.supplies_usage) !== null) {
            this.mm = Number(d.supplies_usage);
            this.set(a, 'job.filamentMm', this.mm);
            this.set(a, 'job.filamentG', Math.round(this.mm * gramsPerMm(this.mainMaterial()) * 10) / 10);
        }
    }

    /* the unit the slicer's filament list refers to: the ACE, or the rack in the print head on a Kobra X without ACE.
       With rack and ACE the mapping of the slicer list to the two units is unknown, so the ACE stays the reference
       (as in 0.3.8). active = index of the loaded slot, -1 = none. */
    private feed(): { unit: Unit; slots: Slot[]; active: number } {
        const unit: Unit = !this.units.has('ace') && this.units.has('head') ? 'head' : 'ace';
        return {
            unit,
            slots: unit === 'head' ? this.headSlots : this.slots,
            active: Number(this.values.get(`${unit}.activeSlot`) ?? 0) - 1,
        };
    }

    /* loaded slot reported by the printer over MQTT (0 = none) */
    private setSlot(a: Write[], unit: Unit, slot: number) {
        this.set(a, `${unit}.activeSlot`, slot);
        /* 0 only occurs between two slots or after the print, the filament used so far stays with the last slot.
           mm printed before the first known slot belong to that slot. */
        if (unit !== this.feed().unit || !(slot > 0) || slot === this.fed.slot) {
            return;
        }
        const f = this.fed;
        this.fed = f.slot ? { slot, from: this.mm, mm: this.fedMm() } : { ...f, slot };
    }

    /* printed mm by slot index, including the section still running */
    private fedMm(): number[] {
        const { slot, from, mm } = this.fed;
        const out = Array.from({ length: Math.max(mm.length, slot) }, (_, i) => mm[i] ?? 0);
        if (slot) {
            out[slot - 1] += Math.max(0, this.mm - from);
        }
        return out;
    }

    private mainMaterial(): string {
        if (this.plan?.taskId === this.taskId && this.plan.grams.length > 1) {
            const i = this.plan.grams.indexOf(Math.max(...this.plan.grams));
            return this.feed().slots[i]?.material || this.plan.material.split(';')[0] || 'PLA';
        }
        const plan = this.plan?.taskId === this.taskId ? this.plan.material.split(';')[0] : '';
        return this.feed().slots[this.fed.slot - 1]?.material || plan || 'PLA';
    }

    private jobEnd(a: Write[], result: Usage['result'], now: number) {
        const end = iso(now);
        this.set(a, 'job.end', end);
        this.set(a, 'busy', false);
        if (result === 'finished') {
            this.set(a, 'event.finished', true);
            this.set(a, 'job.remainingTime', 0);
        }
        if (!this.taskId || this.history.some(v => v.taskId === this.taskId)) {
            return;
        }
        const u = this.usage(result, end);
        if (u) {
            this.history = [u, ...this.history].slice(0, 30);
            this.set(a, 'usage.last', JSON.stringify(u));
            this.set(a, 'usage.history', JSON.stringify(this.history));
        }
    }

    /* Usage per slot: finished → slicer plan; aborted → printed mm × g/mm, by the mm measured per slot if the plan uses
       several slots and the whole job was followed, otherwise split by the planned shares.
       A plan with a single value does not name the slot: it is split by the mm measured per slot.
       Without a plan the measured mm × g/mm count. They also go before a plan from the project list, as long as the
       whole job was followed. */
    private usage(result: Usage['result'], end: string): Usage | null {
        const byMm = this.fedMm();
        /* after a restart without a new mm value the running section is unknown */
        const measured = this.mm >= this.fed.from ? byMm.reduce((s, x) => s + x, 0) : 0;
        let plan = this.plan?.taskId === this.taskId ? this.plan.grams : null;
        if (plan && this.plan?.fromProject && this.tracked && measured > 0) {
            plan = null;
        }
        if (plan?.length === 1 && (this.units.size || this.fed.slot)) {
            const total = plan[0];
            if (measured > 0) {
                plan = byMm.map(x => (total * x) / measured);
            } else if (this.fed.slot) {
                plan = Array.from({ length: this.fed.slot }, (_, i) => (i === this.fed.slot - 1 ? total : 0));
            } else {
                return null; // slot unknown: better no entry than a wrong one
            }
        }
        const actual = this.mm * gramsPerMm(this.mainMaterial());
        let grams: number[];
        let planned: number[];
        let source: Usage['source'];
        /* the colors of an aborted print are not used up evenly, so what was really fed counts. With ACE and rack
           (Kobra X) the changes of the second unit are not measured, there the planned shares stay. */
        const fed =
            result !== 'finished' && this.tracked && this.units.size < 2 && plan && plan.filter(g => g > 0).length > 1
                ? byMm.map((x, i) => x * gramsPerMm(this.feed().slots[i]?.material || this.mainMaterial()))
                : [];
        if (plan && fed.some(g => g > 0)) {
            grams = fed;
            planned = plan;
            source = 'mm';
        } else if (plan && plan.some(g => g > 0)) {
            const sum = plan.reduce((s, g) => s + g, 0);
            const factor = result === 'finished' ? 1 : Math.min(1, actual / sum);
            grams = plan.map(g => g * factor);
            planned = plan;
            source = result === 'finished' ? 'plan' : 'mm';
        } else {
            if (!measured) {
                return null;
            }
            grams = byMm.map((x, i) => x * gramsPerMm(this.feed().slots[i]?.material || 'PLA'));
            planned = grams.map(() => 0);
            source = 'mm';
        }
        const slots: SlotUsage[] = [];
        grams.forEach((g, i) => {
            if (g < 0.5) {
                return;
            }
            const s = this.feed().slots[i] ?? NO_SLOT;
            slots.push({
                slot: i + 1,
                ...(this.feed().unit === 'head' ? { unit: 'head' as const } : {}),
                grams: Math.round(g * 10) / 10,
                planned: Math.round((planned[i] ?? 0) * 10) / 10,
                color: s.color,
                material: s.material,
                sku: s.sku,
                manual: s.manual,
                remainingBefore: this.remainingAtStart[i] ?? null,
                remainingAfter: s.remaining,
            });
        });
        if (!slots.length) {
            return null;
        }
        return {
            taskId: this.taskId,
            file: this.file,
            result,
            start: this.jobStart,
            end,
            mm: this.mm,
            source,
            slots,
        };
    }

    /* only the fields contained in the message: some printers (e.g. Kobra 3) send messages without the targets,
       which must not clear the last known values */
    private temperatures(a: Write[], d: any) {
        const take = (id: string, key: string, threshold = 0) => {
            if (key in d) {
                this.set(a, id, num(d[key]), threshold);
            }
        };
        take('temperature.nozzle', 'curr_nozzle_temp', 1);
        take('temperature.nozzleTarget', 'target_nozzle_temp');
        take('temperature.bed', 'curr_hotbed_temp', 1);
        take('temperature.bedTarget', 'target_hotbed_temp');
    }

    /* fromRest: /v2/printer/info reports multi_color_box.temp and .humidity as fixed values (seen: 30–34 °C and 22 %
       while the ACE dried at 65 °C with 15–17 %, unchanged while the printer cooled down) — only MQTT reports the real
       values. Take the REST values only as long as there is no value at all yet.
       The same goes for loaded_slot: it is the cloud's copy, which goes stale during a print (seen: Kobra S1 0 instead
       of 3 for a whole print, Kobra 3 V2 the previous slot). After a restart during a print the slot last seen counts.
       head (rack in the print head of a Kobra X): only slots and the loaded slot; it reports temp/humidity 0 (no
       sensors) and does not dry. */
    private box(a: Write[], unit: Unit, b: any, fromRest = false) {
        const restOnlyIfEmpty = (id: string) => !fromRest || !this.values.has(id);
        this.units.add(unit);
        if ('loaded_slot' in b) {
            const slot = Number(b.loaded_slot) + 1; // 0 = none
            if (!fromRest) {
                this.setSlot(a, unit, slot);
            } else if (!this.values.has(`${unit}.activeSlot`)) {
                const last = this.hasOpenJob() && unit === this.feed().unit ? this.fed.slot : 0;
                this.set(a, `${unit}.activeSlot`, last || slot);
            }
        }
        if (unit === 'head') {
            this.slotsOf(a, unit, b);
            return;
        }
        if ('temp' in b && restOnlyIfEmpty('ace.temperature')) {
            this.set(a, 'ace.temperature', num(b.temp));
        }
        if ('humidity' in b && restOnlyIfEmpty('ace.humidity')) {
            this.set(a, 'ace.humidity', num(b.humidity));
        }
        if ('auto_feed' in b) {
            this.set(a, 'ace.autoFeed', b.auto_feed === 1);
        }
        const t = b.drying_status;
        if (t) {
            this.set(a, 'ace.drying.active', t.status === 1);
            this.set(a, 'ace.drying.targetTemperature', num(t.target_temp));
            this.set(a, 'ace.drying.duration', num(t.duration));
            this.set(a, 'ace.drying.remainingTime', num(t.remain_time));
            if (t.humidity != null && restOnlyIfEmpty('ace.humidity')) {
                this.set(a, 'ace.humidity', num(t.humidity));
            }
        }
        this.slotsOf(a, unit, b);
    }

    private slotsOf(a: Write[], unit: Unit, b: any) {
        const list = unit === 'head' ? this.headSlots : this.slots;
        for (const s of Array.isArray(b.slots) ? b.slots : []) {
            if (s?.edit_status !== 1 && Number(s?.consumables_percent) > 0) {
                this.measures.add(unit);
            }
        }
        for (const s of Array.isArray(b.slots) ? b.slots : []) {
            const i = Number(s.index);
            if (!(i >= 0 && i < 16)) {
                continue;
            }
            const old = list[i] ?? NO_SLOT;
            /* edit_status 1 = entered by hand at the printer (spool without RFID): the SKU is a leftover and
               consumables_percent (0 or a flat 100) is no measurement, so the remaining amount stays empty */
            const manual = 'edit_status' in s ? s.edit_status === 1 : old.manual;
            const percent = 'consumables_percent' in s ? num(s.consumables_percent) : old.remaining;
            const slot = {
                color: 'color' in s ? hex(s.color) : old.color,
                material: s.type ?? old.material,
                sku: manual ? '' : (s.sku ?? old.sku),
                remaining: manual || (!percent && !this.measures.has(unit)) ? null : percent,
                manual,
            };
            list[i] = slot;
            const p = `${unit}.slot${i + 1}`;
            this.set(a, `${p}.color`, slot.color);
            this.set(a, `${p}.material`, slot.material);
            this.set(a, `${p}.sku`, slot.sku);
            this.set(a, `${p}.remaining`, slot.remaining);
            this.set(a, `${p}.manual`, slot.manual);
            if ('status' in s) {
                this.set(a, `${p}.status`, num(s.status));
            }
        }
        if (Array.isArray(b.slots) && b.slots.length) {
            this.set(a, `${unit}.slots`, JSON.stringify(list.map((s, i) => ({ slot: i + 1, ...s }))));
        }
    }
}
