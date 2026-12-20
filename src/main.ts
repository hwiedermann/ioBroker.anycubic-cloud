/* ioBroker adapter anycubic-cloud: reads printer status, print job and ACE via the Anycubic cloud.
   REST at start and as periodic resync, MQTT for live updates. The adapter is read-only: there is
   deliberately no publish and no sendOrder, so it never sends commands to the printer. */
import * as utils from '@iobroker/adapter-core';
import mqtt, { type MqttClient } from 'mqtt';
import { appendFileSync, realpathSync } from 'node:fs';
import { appendFile, mkdir, readdir, readFile, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENDPOINT, MQTT_HOST, MQTT_PORT } from './lib/constants.ts';
import { credentialsFrom, loadPackage } from './lib/credentials.ts';
import { migrate, type Migrated } from './lib/migration.ts';
import { certificatesFrom, mqttLogin, subscriptions } from './lib/mqtt-login.ts';
import { PrinterModel, type Write } from './lib/printer-model.ts';
import { slotChannel, tr } from './lib/i18n.ts';
import {
    dateText,
    detect,
    expiryStage,
    message,
    printerValues,
    problemText,
    toLang,
    type Lang,
    type NotifyMemory,
} from './lib/notify.ts';
import { AnycubicRest } from './lib/rest.ts';
import {
    anonymize,
    dayFile,
    RAW_AUTO_OFF,
    RAW_DAY_LIMIT,
    RAW_FLUSH,
    RAW_FLUSH_SIZE,
    isOldZip,
    rawLine,
    rawStatus,
    toDelete,
    zip,
    zipName,
} from './lib/raw.ts';
import { jwtHeader, jwtPayload } from './lib/signature.ts';
import { CHANNELS, definition, isKnown } from './lib/states.ts';

declare global {
    namespace ioBroker {
        interface AdapterConfig {
            token: string;
            resyncMinutes: number;
            tokenWarnDays: number;
            /* Telegram notifications: instance ('' = off) and one switch per event */
            telegramInstance: string;
            notifyFinished: boolean;
            notifyStopped: boolean;
            notifyError: boolean;
            notifyPaused: boolean;
            notifyProblem: boolean;
            notifyExpiring: boolean;
            notifyLost: boolean;
            /* raw recording (tab "Raw data") */
            rawEnabled: boolean;
            rawContinuous: boolean;
        }
    }
}

interface Printer {
    id: string;
    key: string;
    machine_type: number;
    model: PrinterModel;
    memo: string;
    name: string; // for the Telegram messages
    notify: NotifyMemory; // so every Telegram event is sent only once
}

/* info.status of a lasting problem → the problem code of setProblem(); read at start, so a problem that
   was reported before a restart is neither reported again nor left without its all-clear */
const PROBLEM_STATUS: Record<string, string> = {
    'no token': 'no token configured',
    'token invalid': 'token invalid',
    'token expired': 'token expired',
    'token rejected': 'token rejected',
};

/* reconnect delays (ms), back to the first value after a successful connect */
const BACKOFF = [5_000, 10_000, 30_000, 60_000, 300_000];
/* states in which MQTT messages keep coming, used by the watchdog */
const ACTIVE = new Set(['downloading', 'checking', 'leveling', 'heating', 'printing', 'paused', 'resuming']);
const QUIET_RESYNC = 5 * 60_000; // silent during a print for this long → REST resync
const QUIET_RECONNECT = 12 * 60_000; // silent during a print for this long → force MQTT reconnect
const OFFLINE_CHECK = 15 * 60_000; // MQTT disconnected for this long → check whether the cloud still accepts the token
const REMIND_EVERY = 60 * 60_000; // while a lasting problem holds, repeat the warning at most this often
const REMIND_CHECK = 5 * 60_000; // how often the reminder timer looks whether a reminder is due
const EXPIRY_CHECK = 60 * 60_000; // token expiry check (local, only the exp of the JWT, no cloud request)

const isTokenRejected = (e: any): boolean => String(e?.message ?? '').startsWith('token exchange rejected');

class AnycubicCloud extends utils.Adapter {
    private api?: AnycubicRest;
    private client?: MqttClient;
    private printers = new Map<string, Printer>(); // key = cloud key (part of the topic)
    private created = new Set<string>();
    private resyncTimer?: ioBroker.Interval;
    private tickTimer?: ioBroker.Interval;
    private reminderTimer?: ioBroker.Interval;
    private expiryTimer?: ioBroker.Interval;
    private tokenExp = 0; // expiry of the slicer token (ms)
    private warnDays = 14;
    private expiryStage = 0; // expiry warning stage already reported (see expiryStage() in notify.ts)
    private problemText = ''; // non-empty while a lasting token/connection problem holds
    private problemSince = 0;
    private lastReminder = 0;
    private lang: Lang = 'en'; // system language for the Telegram messages
    private notifiedProblem = ''; // problem code reported via Telegram, its all-clear is still due
    private stopped = false;
    private backoffLevel = 0;
    private lastMessageTs = 0;
    private resyncRunning = false; // REST requests never overlap
    private disconnectedSince = 0; // MQTT lost at (ms), 0 = connected
    private loginChecked = false; // token check done for the current disconnect
    private userEmail = '';
    private mqttCa?: Buffer;
    /* diagnostics: received message kinds since start (info.messageCounts) */
    private counts: Record<string, number> = {};
    /* raw recording: lines are buffered and appended once a minute to the file of the day */
    private rawOn = false;
    private rawBuf: string[] = [];
    private rawBufSize = 0;
    private rawDay = '';
    private rawDayBytes = 0;
    private rawLimitNoted = false;
    private rawFlushTimer?: ioBroker.Interval;
    private rawOffTimer?: ioBroker.Timeout;

    constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({ ...options, name: 'anycubic-cloud' });
        this.on('ready', () => this.onReady().catch(e => this.startFailed(e)));
        this.on('unload', cb => this.onUnload(cb));
        this.on('message', obj => void this.onCommand(obj));
    }

    private async startFailed(e: any) {
        if (isTokenRejected(e)) {
            await this.tokenRejected(e.message);
            return;
        }
        this.log.error(`Start failed: ${e?.message ?? e}`);
        await this.setStatus('start failed').catch(() => {});
    }

    /* the cloud refuses the token although it has not expired (December 2026: get-token.ps1 before 12.12.2026 could pick
       a copy of the token with stray characters appended, which the cloud rejects) */
    private async tokenRejected(message: string) {
        this.log.error(
            `${message}. The Anycubic cloud no longer accepts the slicer token, although it has not expired. ` +
                'Get a fresh token with the current tools/get-token.ps1 from GitHub (older versions could pick a damaged copy, see README) and enter it in the instance settings.',
        );
        await this.setStatus('token rejected');
        await this.setState('info.tokenExpiring', true, true).catch(() => {});
        this.setProblem('token rejected');
    }

    /* A lasting token/connection problem: remember it so remind() repeats the hint hourly. The first
       reminder comes one interval after the problem started; the triggering error was just logged. */
    private setProblem(text: string) {
        if (text && text !== this.problemText) {
            this.problemText = text;
            this.problemSince = Date.now();
            this.lastReminder = Date.now();
            /* Telegram once per problem, also across restarts (notifiedProblem is restored in onReady) */
            if (this.config.notifyProblem !== false && text !== this.notifiedProblem) {
                this.notifiedProblem = text;
                this.telegram(message('problem', this.lang, { problem: problemText(text, this.lang) }));
            }
        }
    }

    private clearProblem() {
        this.problemText = '';
        this.lastReminder = 0;
        if (this.notifiedProblem) {
            this.notifiedProblem = '';
            if (this.config.notifyProblem !== false) {
                this.telegram(message('problemCleared', this.lang, {}));
            }
        }
    }

    /* Send a text via the selected Telegram instance (BackItUp pattern: sendTo(instance, 'send', { text })).
       Without a selected instance nothing happens. Fire-and-forget: a missing or stopped Telegram adapter
       must never disturb the printer connection. */
    private telegram(text: string) {
        const instance = String(this.config.telegramInstance ?? '').trim();
        if (!instance || !text) {
            return;
        }
        this.log.debug(`Telegram (${instance}): ${text.replace(/\n/g, ' | ')}`);
        try {
            this.sendTo(instance, 'send', { text });
        } catch (e: any) {
            this.log.warn(`Telegram message could not be sent via ${instance}: ${e?.message ?? e}`);
        }
    }

    /* Printer events of one batch of writes → Telegram, each switch decides about its event */
    private notifyPrinter(p: Printer, list: Write[], catchUp: boolean) {
        const c = this.config;
        const on: Record<string, boolean> = {
            finished: c.notifyFinished !== false,
            stopped: c.notifyStopped !== false,
            error: c.notifyError !== false,
            paused: c.notifyPaused === true,
            lost: c.notifyLost === true,
            lostCleared: c.notifyLost === true,
        };
        /* detect() always runs, so its memory stays right while a switch or the instance is off */
        for (const e of detect(list, p.model.values, p.notify, catchUp)) {
            if (on[e]) {
                this.telegram(message(e, this.lang, printerValues(e, p.name, list, p.model.values)));
            }
        }
    }

    /* every REMIND_CHECK: if a token problem or a long MQTT outage still holds, warn again every REMIND_EVERY */
    private remind() {
        let text = this.problemText;
        let since = this.problemSince;
        if (!text && this.disconnectedSince && Date.now() - this.disconnectedSince > OFFLINE_CHECK) {
            text = 'MQTT disconnected';
            since = this.disconnectedSince;
            if (!this.lastReminder) {
                this.lastReminder = since;
            }
        }
        if (!text) {
            this.lastReminder = 0;
            return;
        }
        if (Date.now() - this.lastReminder >= REMIND_EVERY) {
            const min = Math.round((Date.now() - since) / 60_000);
            this.log.warn(
                `Anycubic cloud still unavailable for ${min} min (${text}). ` +
                    'Get a fresh slicer token (tools/get-token.ps1, see README) and enter it in the instance settings.',
            );
            this.lastReminder = Date.now();
        }
    }

    /* Token expiry, at start and every EXPIRY_CHECK: keeps info.tokenDaysLeft/tokenExpiring current and warns
       on entering the warning window and FINAL_DAYS before (log + Telegram, once per stage). Returns false
       when the token has expired; while running, the adapter then stops like a start with an expired token. */
    private async checkExpiry(start: boolean): Promise<boolean> {
        const now = Date.now();
        const days = Math.floor((this.tokenExp - now) / 864e5);
        await this.setState('info.tokenDaysLeft', days, true);
        if (this.tokenExp < now) {
            if (start || this.problemText !== 'token expired') {
                this.log.error('Slicer token has expired, please renew it in the instance settings');
                await this.setState('info.tokenExpiring', true, true);
                if (!start) {
                    this.halt();
                }
                await this.setStatus('token expired');
                this.setProblem('token expired');
            }
            return false;
        }
        const stage = expiryStage(days, this.warnDays);
        /* a rejected token keeps the flag set by tokenRejected() */
        await this.setState('info.tokenExpiring', stage > 0 || this.problemText === 'token rejected', true);
        const until = new Date(this.tokenExp).toISOString().slice(0, 10);
        if (stage > this.expiryStage || (start && stage > 0)) {
            this.log.warn(`Slicer token expires in ${days} days (${until})`);
        } else if (start) {
            /* outside the warning window only an info at start, so the remaining time is visible in the log */
            this.log.info(`Slicer token valid for ${days} more days (until ${until})`);
        }
        if (stage > this.expiryStage) {
            this.expiryStage = stage;
            if (this.config.notifyExpiring !== false) {
                this.telegram(message('expiring', this.lang, { date: dateText(this.tokenExp, this.lang) }));
            }
        }
        return true;
    }

    /* the token expired while running: stop MQTT and the REST resync for good (no attempts with a dead
       token); the reminder and expiry timers keep running. A new token restarts the instance anyway. */
    private halt() {
        this.stopped = true; // the close handler of MQTT leaves info.status alone
        if (this.resyncTimer) {
            this.clearInterval(this.resyncTimer);
            this.resyncTimer = undefined;
        }
        if (this.tickTimer) {
            this.clearInterval(this.tickTimer);
            this.tickTimer = undefined;
        }
        try {
            this.client?.end(true);
        } catch {
            /* ignore */
        }
        void this.setState('info.connection', false, true);
    }

    private async setStatus(text: string) {
        await this.setState('info.status', text, true).catch(() => {});
    }

    private async onReady() {
        /* Telegram: system language, and a problem already reported before the restart (info.status is
           overwritten with "starting" below, so read it first) */
        const sys = await this.getForeignObjectAsync('system.config').catch(() => null);
        this.lang = toLang(sys?.common?.language);
        const prevStatus = await this.getStateAsync('info.status').catch(() => null);
        this.notifiedProblem = PROBLEM_STATUS[String(prevStatus?.val ?? '')] ?? '';
        await migrate(this, (device, m) => this.saveMigrated(device, m));
        await this.syncDefinitions();
        await this.stateWithValue('info.status', 'starting', {
            name: tr('Status', 'Status'),
            type: 'string',
            role: 'text',
        });
        await this.stateWithValue('info.lastMessage', '', {
            name: tr('Time of the last MQTT message', 'Zeitpunkt der letzten MQTT-Meldung'),
            type: 'string',
            role: 'date',
        });
        await this.stateWithValue('info.tokenExpiring', false, {
            name: tr('Token expires soon', 'Token läuft bald ab'),
            type: 'boolean',
            role: 'indicator',
        });
        await this.setState('info.connection', false, true);
        /* started early so the reminder also runs when the start aborts below (no/expired/rejected token) */
        this.reminderTimer = this.setInterval(() => this.remind(), REMIND_CHECK);
        await this.startRaw().catch(e => this.log.warn(`Raw recording: ${e.message}`));

        const token = String(this.config.token ?? '').trim();
        if (!token) {
            this.log.warn('No slicer token configured');
            await this.setStatus('no token');
            this.setProblem('no token configured');
            return;
        }

        let exp = 0;
        let kid = '';
        try {
            exp = Number(jwtPayload(token).exp) * 1000;
            const rawKid = jwtHeader(token).kid;
            kid = typeof rawKid === 'string' ? rawKid : '';
        } catch {
            this.log.error('Token is not a valid JWT');
            await this.setStatus('token invalid');
            this.setProblem('token invalid');
            return;
        }
        /* 0.2.x stored these under German keys */
        const old = this.config as any;
        const resyncMinutes = Math.max(5, Number(this.config.resyncMinutes ?? old.restMinuten) || 10);
        this.warnDays = Math.max(1, Number(this.config.tokenWarnDays ?? old.tokenWarnTage) || 14);
        this.tokenExp = exp;
        /* expiry warnings already given for this token before the restart: the previous values of
           info.tokenExpiry/tokenDaysLeft/tokenExpiring tell the stage reached (read before they are
           overwritten). tokenExpiring false = the old run was outside its warning window and sent nothing,
           so raising the warning days above the days left warns at once. */
        const prevExpiry = await this.getStateAsync('info.tokenExpiry').catch(() => null);
        const prevDays = await this.getStateAsync('info.tokenDaysLeft').catch(() => null);
        const prevExpiring = await this.getStateAsync('info.tokenExpiring').catch(() => null);
        if (
            prevExpiry?.val === new Date(exp).toISOString() &&
            typeof prevDays?.val === 'number' &&
            prevExpiring?.val === true
        ) {
            this.expiryStage = expiryStage(prevDays.val, this.warnDays);
        }
        await this.stateWithValue('info.tokenExpiry', new Date(exp).toISOString(), {
            name: tr('Token expiry', 'Token läuft ab'),
            type: 'string',
            role: 'date',
        });
        await this.stateWithValue('info.tokenDaysLeft', Math.floor((exp - Date.now()) / 864e5), {
            name: tr('Token days left', 'Token-Resttage'),
            type: 'number',
            role: 'value',
            unit: 'd',
        });
        await this.stateWithValue('info.tokenCertificate', kid, {
            name: tr('Token certificate (kid)', 'Token-Zertifikat (kid)'),
            type: 'string',
            role: 'text',
        });
        /* hourly from now on, so days left, warning and expiry also follow while the adapter runs for weeks */
        this.expiryTimer = this.setInterval(() => {
            this.checkExpiry(false).catch(e => this.log.warn(`Token expiry check: ${e.message}`));
        }, EXPIRY_CHECK);
        if (!(await this.checkExpiry(true))) {
            return; // no reconnect attempts with a dead token
        }

        await this.setStatus('connecting');
        const files = await loadPackage(utils.getAbsoluteInstanceDataDir(this));
        this.api = new AnycubicRest(credentialsFrom(files), token);
        await this.api.login();
        const user = (await this.api.request(ENDPOINT.user)).data;
        if (!user?.user_email) {
            throw new Error('account data without email, login incomplete');
        }

        await this.resync(true);
        if (!this.printers.size) {
            this.log.warn('No printers found in the account');
            await this.setStatus('no printer in account');
            return;
        }

        const certs = certificatesFrom(files);
        this.userEmail = user.user_email;
        this.mqttCa = certs.ca;
        const login = mqttLogin(this.api.userToken!, user.user_email, certs.ca);
        const list = [...this.printers.values()].map(p => ({ machine_type: p.machine_type, key: p.key }));
        this.client = mqtt.connect({
            host: MQTT_HOST,
            port: MQTT_PORT,
            protocol: 'mqtts',
            protocolVersion: 4,
            clean: true,
            keepalive: 60,
            clientId: login.clientId,
            username: login.username,
            password: login.password,
            ca: certs.ca,
            cert: certs.cert,
            key: certs.key,
            servername: MQTT_HOST,
            ciphers: 'DEFAULT:@SECLEVEL=0',
            minVersion: 'TLSv1.2',
            rejectUnauthorized: true,
            reconnectPeriod: BACKOFF[0],
            connectTimeout: 30_000,
        } as mqtt.IClientOptions);

        let firstConnect = true;
        this.client.on('connect', () => {
            this.backoffLevel = 0;
            if (this.client) {
                (this.client.options as any).reconnectPeriod = BACKOFF[0];
            }
            this.lastMessageTs = Date.now();
            this.disconnectedSince = 0;
            this.loginChecked = false;
            this.clearProblem();
            this.log.info('MQTT connected');
            void this.setState('info.connection', true, true);
            void this.setStatus('connected');
            for (const t of subscriptions(list, user.id)) {
                this.client!.subscribe(t, e => e && this.log.warn(`Subscribe failed: ${e.message}`));
            }
            if (!firstConnect) {
                this.resync().catch(e => this.log.warn(`REST resync: ${e.message}`));
            }
            firstConnect = false;
        });
        this.client.on('reconnect', () => {
            this.backoffLevel = Math.min(this.backoffLevel + 1, BACKOFF.length - 1);
            if (this.client) {
                (this.client.options as any).reconnectPeriod = BACKOFF[this.backoffLevel];
            }
            void this.setStatus(`waiting (${Math.round(BACKOFF[this.backoffLevel] / 1000)} s)`);
        });
        this.client.on('close', () => {
            if (!this.stopped) {
                if (!this.disconnectedSince) {
                    this.disconnectedSince = Date.now();
                }
                void this.setState('info.connection', false, true);
                void this.setStatus('disconnected');
            }
        });
        this.client.on('error', e => this.log.warn(`MQTT: ${e.message}`));
        this.client.on('message', (topic, buf) =>
            this.onMessage(topic, buf).catch(e => this.log.warn(`Processing message: ${e.message}`)),
        );

        await this.stateWithValue('info.messageCounts', '{}', {
            name: tr(
                'Received messages since start per type/action (JSON)',
                'Empfangene Meldungen seit Start je type/action (JSON)',
            ),
            type: 'string',
            role: 'json',
        });
        this.resyncTimer = this.setInterval(
            () => this.resync().catch(e => this.log.warn(`REST resync: ${e.message}`)),
            resyncMinutes * 60_000,
        );
        this.tickTimer = this.setInterval(() => this.tick(), 60_000);
    }

    /* every minute: write diagnostics, keep the last message time, watchdog */
    private tick() {
        void this.setState('info.messageCounts', JSON.stringify(this.counts), true);
        if (this.lastMessageTs) {
            void this.setState('info.lastMessage', new Date(this.lastMessageTs).toISOString(), true);
        }
        if (this.disconnectedSince && !this.loginChecked && Date.now() - this.disconnectedSince > OFFLINE_CHECK) {
            this.loginChecked = true;
            void this.checkLogin();
        }
        /* messages keep coming only while a print is running */
        const active = [...this.printers.values()].some(p => ACTIVE.has(String(p.model.values.get('status'))));
        if (!active || !this.lastMessageTs) {
            return;
        }
        const quiet = Date.now() - this.lastMessageTs;
        if (quiet > QUIET_RECONNECT && this.client) {
            this.log.warn(`No MQTT message for ${Math.round(quiet / 60000)} min during a print, reconnecting`);
            try {
                this.client.reconnect();
            } catch {
                /* may already be reconnecting */
            }
            this.lastMessageTs = Date.now(); // do not trigger again right away
        } else if (quiet > QUIET_RESYNC) {
            this.resync().catch(e => this.log.warn(`REST resync (watchdog): ${e.message}`));
        }
    }

    /* MQTT has been disconnected for a while: log in again. If the cloud refuses the token, say so clearly and stop
       reconnecting; otherwise reconnect with the fresh login. */
    private async checkLogin() {
        const minutes = Math.round((Date.now() - this.disconnectedSince) / 60_000);
        try {
            await this.api!.login();
        } catch (e: any) {
            if (isTokenRejected(e)) {
                await this.tokenRejected(e.message);
                this.client?.end(true);
            } else {
                this.log.warn(`MQTT not connected for ${minutes} min, login check failed: ${e?.message ?? e}`);
            }
            return;
        }
        this.log.warn(
            `MQTT not connected for ${minutes} min, the cloud still accepts the token, reconnecting with a new login`,
        );
        if (this.client && this.mqttCa) {
            const login = mqttLogin(this.api!.userToken!, this.userEmail, this.mqttCa);
            Object.assign(this.client.options, {
                clientId: login.clientId,
                username: login.username,
                password: login.password,
            });
        }
    }

    /* printer list + printer/info + running job (plan from getProjects) */
    private async resync(first = false) {
        if (this.resyncRunning) {
            return;
        }
        this.resyncRunning = true;
        try {
            const list = (await this.api!.request<any[]>(ENDPOINT.printers)).data ?? [];
            for (const d of list) {
                const id = this.objectId(d.id);
                if (!id) {
                    this.log.warn(`Printer without usable ID skipped: ${JSON.stringify(d.id)}`);
                    continue;
                }
                let p = this.printers.get(d.key);
                if (!p) {
                    p = await this.addPrinter(id, d);
                }
                await this.write(p, p.model.fromList(d));
                const info = (await this.api!.request(ENDPOINT.printerInfo, { query: { id } })).data;
                const running = info?.project?.print_status === 1;
                if (running || p.model.hasOpenJob()) {
                    const projects =
                        (await this.api!.request<any[]>(ENDPOINT.projects, { query: { page: 1, limit: 5 } })).data ??
                        [];
                    if (running) {
                        p.model.planFromProject(projects.find(x => String(x.taskid) === String(info.project.task_id)));
                    } else {
                        /* a print ended while we missed the MQTT messages → catch up on its end from the list */
                        await this.write(p, p.model.finishMissed(projects), true);
                    }
                }
                if (info) {
                    await this.write(p, p.model.fromInfo(info));
                }
                if (first) {
                    this.log.info(`Printer "${d.name}" (${id}) found, status ${p.model.values.get('status')}`);
                }
            }
        } finally {
            this.resyncRunning = false;
        }
    }

    /* The printer ID comes from the cloud. It is numeric today, but is cleaned like any value not defined here:
       everything outside a-z, A-Z, 0-9, '-' and '_' becomes '_' (dots would create sub-levels) */
    private objectId(raw: string | number | undefined): string {
        return String(raw ?? '')
            .trim()
            .replace(/[^a-zA-Z0-9_-]/g, '_');
    }

    private async addPrinter(id: string, d: any): Promise<Printer> {
        await this.setObjectNotExistsAsync(id, {
            type: 'device',
            common: { name: d.name ?? id },
            native: { machine_type: d.machine_type },
        });
        const memo = await this.readJson(`${id}.job.internal`);
        const history = await this.readJson(`${id}.usage.history`);
        const p: Printer = {
            id,
            key: d.key,
            machine_type: d.machine_type,
            memo: '',
            model: new PrinterModel({ ...(memo ?? {}), history: Array.isArray(history) ? history : [] }),
            name: String(d.name ?? id),
            notify: { lost: false, paused: false },
        };
        this.printers.set(d.key, p);
        return p;
    }

    /* Objects are otherwise only updated when their value changes. After an update, bring the name and role of all
       existing printer objects up to date right away, so a state without new values does not keep an old definition. */
    private async syncDefinitions() {
        const objects = await this.getAdapterObjectsAsync();
        let changed = 0;
        for (const [id, obj] of Object.entries(objects)) {
            const m = id.slice(this.namespace.length + 1).match(/^([^.]+)\.(.+)$/);
            if (!m || m[1] === 'info') {
                continue;
            }
            const rel = m[2];
            let target: Record<string, unknown> | undefined;
            if (obj.type === 'state' && isKnown(rel)) {
                const { name, role, type, unit, states } = definition(rel);
                target = { name, role, type, unit, states };
            } else if (obj.type === 'channel') {
                const slot = rel.match(/^(?:ace|head)\.slot(\d+)$/);
                const name = CHANNELS[rel] ?? (slot ? slotChannel(slot[1]) : undefined);
                target = name && { name };
            }
            if (!target) {
                continue;
            }
            const common = obj.common as unknown as Record<string, unknown>;
            const diff = Object.fromEntries(
                Object.entries(target).filter(
                    ([k, v]) => v !== undefined && JSON.stringify(common[k]) !== JSON.stringify(v),
                ),
            );
            if (Object.keys(diff).length) {
                await this.extendForeignObjectAsync(id, { common: diff });
                changed++;
            }
        }
        if (changed) {
            this.log.info(`Updated name/role of ${changed} existing objects`);
        }
    }

    private async saveMigrated(device: string, m: Migrated) {
        const values: [string, unknown][] = [
            ['job.internal', m.memo],
            ['usage.last', m.last],
            ['usage.history', m.history],
        ];
        for (const [rel, value] of values) {
            if (value !== undefined) {
                await this.createObject(device, rel);
                await this.setState(`${device}.${rel}`, JSON.stringify(value), true);
            }
        }
    }

    private async onMessage(topic: string, buf: Buffer) {
        if (topic.endsWith('/response')) {
            return; // only acknowledgements {msgid}
        }
        this.lastMessageTs = Date.now();
        const p = [...this.printers.values()].find(x => topic.includes(`/${x.key}/`));
        if (!p) {
            return;
        }
        let m: any;
        try {
            m = JSON.parse(buf.toString('utf8'));
        } catch {
            return;
        }
        const kind = `${m?.type}/${m?.action}`;
        this.counts[kind] = (this.counts[kind] ?? 0) + 1;
        if (this.rawOn) {
            this.rawAdd(rawLine(Date.now(), p.id, topic, m));
        }
        this.log.debug(`MQTT ${kind}/${m?.state}`);
        await this.write(p, p.model.fromMqtt(m));
    }

    /* catchUp: the list comes from finishMissed (job end taken from the project list) */
    private async write(p: Printer, list: Write[], catchUp = false) {
        for (const w of list) {
            const id = `${p.id}.${w.id}`;
            if (!this.created.has(id)) {
                await this.createObject(p.id, w.id);
            }
            await this.setState(id, { val: w.value, ack: true });
            if (w.id === 'event.finished' && w.value === true) {
                this.log.info(`Print finished: ${p.model.values.get('job.file')}`);
            }
        }
        this.notifyPrinter(p, list, catchUp);
        /* store the memo (slicer plan, job start, remaining amounts) only on change, so it survives a restart mid-print */
        const memo = JSON.stringify(p.model.memo());
        if (memo !== p.memo) {
            p.memo = memo;
            if (!this.created.has(`${p.id}.job.internal`)) {
                await this.createObject(p.id, 'job.internal');
            }
            await this.setState(`${p.id}.job.internal`, memo, true);
        }
    }

    /* extendObject instead of setObjectNotExists, so names of objects kept from 0.2.x are updated as well */
    private async createObject(device: string, rel: string) {
        const parts = rel.split('.');
        for (let i = 1; i < parts.length; i++) {
            const k = parts.slice(0, i).join('.');
            if (this.created.has(`${device}.${k}`)) {
                continue;
            }
            const slot = k.match(/^(?:ace|head)\.slot(\d+)$/);
            await this.extendObjectAsync(`${device}.${k}`, {
                type: 'channel',
                common: { name: CHANNELS[k] ?? (slot ? slotChannel(slot[1]) : k) },
                native: {},
            });
            this.created.add(`${device}.${k}`);
        }
        await this.extendObjectAsync(`${device}.${rel}`, {
            type: 'state',
            common: { ...definition(rel), read: true, write: false },
            native: {},
        });
        this.created.add(`${device}.${rel}`);
    }

    private async stateWithValue(id: string, value: ioBroker.StateValue, common: Partial<ioBroker.StateCommon>) {
        await this.extendObjectAsync(id, {
            type: 'state',
            common: { read: true, write: false, ...common } as ioBroker.StateCommon,
            native: {},
        });
        await this.setState(id, value, true);
    }

    private async readJson(id: string): Promise<any> {
        try {
            const s = await this.getStateAsync(id);
            return s?.val ? JSON.parse(String(s.val)) : null;
        } catch {
            return null;
        }
    }

    /* ---------- raw recording ---------- */

    private rawDir(): string {
        return join(utils.getAbsoluteInstanceDataDir(this), 'raw');
    }

    /* At start: on → keep recording, off after RAW_AUTO_OFF (counted from info.rawSince, so a restart does not
       extend it) unless "continuous" is set; off → nothing is deleted, the recorded days stay for download. */
    private async startRaw() {
        await this.stateWithValue('info.rawSince', '', {
            name: tr('Raw recording started at', 'Rohdaten-Mitschnitt gestartet um'),
            type: 'string',
            role: 'date',
        });
        await this.stateWithValue('info.rawRecording', '', {
            name: tr('Raw recording', 'Rohdaten-Mitschnitt'),
            type: 'string',
            role: 'text',
        });
        const enabled = this.config.rawEnabled === true;
        const continuous = this.config.rawContinuous === true;
        const sinceState = await this.getStateAsync('info.rawSince').catch(() => null);
        if (!enabled) {
            await this.setState('info.rawSince', '', true);
            await this.setState('info.rawRecording', rawStatus('off', this.lang), true);
            return;
        }
        let since = Date.parse(String(sinceState?.val ?? ''));
        if (continuous) {
            since = NaN; // switching "continuous" off later starts a fresh period of RAW_AUTO_OFF
            await this.setState('info.rawSince', '', true);
        } else if (!Number.isFinite(since)) {
            since = Date.now();
            await this.setState('info.rawSince', new Date(since).toISOString(), true);
        }
        if (!continuous && Date.now() >= since + RAW_AUTO_OFF) {
            await this.rawStop();
            return;
        }
        await mkdir(this.rawDir(), { recursive: true });
        await this.rawRotate();
        this.rawOn = true;
        this.rawNote(continuous ? 'recording started (continuous)' : 'recording started');
        this.rawFlushTimer = this.setInterval(() => void this.rawFlush(), RAW_FLUSH);
        if (continuous) {
            await this.setState('info.rawRecording', rawStatus('continuous', this.lang), true);
            this.log.info('Raw recording is on (continuous)');
        } else {
            const until = since + RAW_AUTO_OFF;
            this.rawOffTimer = this.setTimeout(() => void this.rawStop(), until - Date.now());
            await this.setState('info.rawRecording', rawStatus('until', this.lang, until), true);
            this.log.info(`Raw recording is on until ${new Date(until).toISOString()}`);
        }
    }

    /* end of the period: keep what was recorded, switch the option off in the settings (the instance restarts) */
    private async rawStop() {
        this.rawNote('recording stopped (7 days over)');
        this.rawOn = false;
        await this.rawFlush();
        this.log.info('Raw recording switched itself off after 7 days; the recorded days are kept for download');
        await this.setState('info.rawSince', '', true);
        await this.setState('info.rawRecording', rawStatus('off', this.lang), true);
        await this.extendForeignObjectAsync(`system.adapter.${this.namespace}`, { native: { rawEnabled: false } });
    }

    /* a marker line in the day file, so gaps (adapter restart, end of the period) can be told from quiet times */
    private rawNote(note: string) {
        this.rawAdd(`${JSON.stringify({ t: new Date().toISOString(), note })}\n`);
    }

    private rawAdd(line: string) {
        this.rawBuf.push(line);
        this.rawBufSize += line.length;
        if (this.rawBufSize >= RAW_FLUSH_SIZE) {
            void this.rawFlush();
        }
    }

    /* one append per minute at most (plus when the buffer is big); per day at most RAW_DAY_LIMIT bytes */
    private async rawFlush() {
        if (!this.rawBuf.length) {
            return;
        }
        const text = this.rawBuf.join('');
        this.rawBuf = [];
        this.rawBufSize = 0;
        try {
            const day = dayFile(Date.now());
            const file = join(this.rawDir(), day);
            if (day !== this.rawDay) {
                this.rawDay = day;
                this.rawLimitNoted = false;
                this.rawDayBytes = await stat(file)
                    .then(s => s.size)
                    .catch(() => 0);
                await this.rawRotate();
            }
            if (this.rawDayBytes >= RAW_DAY_LIMIT) {
                if (!this.rawLimitNoted) {
                    this.rawLimitNoted = true;
                    const note = `${JSON.stringify({ t: new Date().toISOString(), note: 'daily size limit reached, rest of the day not recorded' })}\n`;
                    await appendFile(file, note);
                    this.rawDayBytes += note.length;
                }
                return;
            }
            await appendFile(file, text);
            this.rawDayBytes += Buffer.byteLength(text);
        } catch (e: any) {
            this.log.warn(`Raw recording: ${e.message}`);
        }
    }

    private async rawRotate() {
        const files = await readdir(this.rawDir()).catch(() => [] as string[]);
        for (const f of toDelete(files)) {
            await unlink(join(this.rawDir(), f)).catch(() => {});
        }
    }

    /* buttons in the tab "Raw data": pack the day files into a ZIP in the file storage of the instance
       (meta object anycubic-cloud.X) and let the admin open it from /files/… */
    private async onCommand(obj: ioBroker.Message) {
        if (obj?.command !== 'rawDownload' || !obj.callback) {
            return;
        }
        const reply = (answer: Record<string, unknown>) => this.sendTo(obj.from, obj.command, answer, obj.callback);
        try {
            const msg = (obj.message ?? {}) as { anonymized?: boolean; origin?: string };
            const anonymized = msg.anonymized !== false;
            await this.rawFlush();
            const days = (await readdir(this.rawDir()).catch(() => [] as string[]))
                .filter(f => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
                .sort();
            if (!days.length) {
                reply({ error: 'No raw data recorded yet' });
                return;
            }
            const names = new Map<string, string>();
            const files: { name: string; data: Buffer }[] = [];
            for (const d of days) {
                const text = await readFile(join(this.rawDir(), d), 'utf8');
                files.push({ name: d, data: Buffer.from(anonymized ? anonymize(text, names) : text, 'utf8') });
            }
            const path = `raw/${zipName(anonymized, Date.now())}`;
            /* normally created from instanceObjects; kept here for instances set up before 0.4.0 */
            await this.setForeignObjectNotExistsAsync(this.namespace, {
                type: 'meta',
                common: { name: 'File storage (raw recording)', type: 'meta.user' },
                native: {},
            });
            /* only the newest ZIP of each kind stays in the file storage */
            const old = await this.readDirAsync(this.namespace, 'raw').catch(() => []);
            for (const f of old) {
                if (!f.isDir && isOldZip(f.file, anonymized)) {
                    await this.delFileAsync(this.namespace, `raw/${f.file}`).catch(() => {});
                }
            }
            await this.writeFileAsync(this.namespace, path, await zip(files));
            const base = String(msg.origin ?? '').replace(/\/+$/, '');
            reply({ openUrl: `${base}/files/${this.namespace}/${path}?t=${Date.now()}`, window: '_blank' });
        } catch (e: any) {
            this.log.warn(`Raw download: ${e.message}`);
            reply({ error: String(e.message ?? e) });
        }
    }

    private onUnload(cb: () => void) {
        try {
            this.stopped = true;
            if (this.resyncTimer) {
                this.clearInterval(this.resyncTimer);
            }
            if (this.tickTimer) {
                this.clearInterval(this.tickTimer);
            }
            if (this.reminderTimer) {
                this.clearInterval(this.reminderTimer);
            }
            if (this.expiryTimer) {
                this.clearInterval(this.expiryTimer);
            }
            if (this.rawFlushTimer) {
                this.clearInterval(this.rawFlushTimer);
            }
            if (this.rawOffTimer) {
                this.clearTimeout(this.rawOffTimer);
            }
            if (this.rawOn) {
                this.rawNote('recording stopped (adapter stopped)');
            }
            if (this.rawBuf.length) {
                try {
                    appendFileSync(join(this.rawDir(), dayFile(Date.now())), this.rawBuf.join('')); // unload must not wait
                } catch {
                    /* ignore */
                }
            }
            try {
                this.client?.end(true);
            } catch {
                /* ignore */
            }
            void this.setState('info.connection', false, true);
            void this.setState('info.status', 'stopped', true);
        } finally {
            cb();
        }
    }
}

/* started directly (not in compact mode); realpath because node resolves symlinks in import.meta.url */
const startedDirectly = (() => {
    try {
        return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
    } catch {
        return false;
    }
})();
if (startedDirectly) {
    new AnycubicCloud();
}

/* compact mode */
export default function startAdapter(options: Partial<utils.AdapterOptions> = {}) {
    return new AnycubicCloud(options);
}
