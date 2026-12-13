/* Raw recording of the MQTT messages (tab "Raw data"): one JSON line per message in a file per day,
   the newest RAW_KEEP_DAYS days are kept. Pure logic without an ioBroker dependency: file names, rotation,
   anonymisation and a small ZIP writer (Node zlib only, no extra package). main.ts does the file access. */

import { crc32, deflateRaw } from 'node:zlib';
import { promisify } from 'node:util';
import type { Lang } from './notify.ts';

export const RAW_KEEP_DAYS = 7; // day files kept, rotating
export const RAW_AUTO_OFF = 7 * 864e5; // recording stops by itself after this long, unless "continuous" is set
export const RAW_DAY_LIMIT = 5 * 1024 * 1024; // bytes per day file; beyond it the rest of the day is dropped
export const RAW_FLUSH = 60_000; // buffered lines are appended once a minute (few writes, SD cards on a Pi)
export const RAW_FLUSH_SIZE = 256 * 1024; // or earlier when the buffer gets this big

/** "anycubic-raw-anonymized_2026-12-13_1702.zip" (local time of the download) */
export function zipName(anonymized: boolean, ms: number): string {
    const d = new Date(ms);
    const p = (n: number) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
    return `anycubic-raw-${anonymized ? 'anonymized' : 'complete'}_${stamp}.zip`;
}

/** a ZIP of an earlier download, replaced by the next one of the same kind */
export function isOldZip(name: string, anonymized: boolean): boolean {
    return name.startsWith(`anycubic-raw-${anonymized ? 'anonymized' : 'complete'}`) && name.endsWith('.zip');
}

const deflate = promisify(deflateRaw);

/** "2026-12-13.jsonl" for the local day of the timestamp */
export function dayFile(ms: number): string {
    const d = new Date(ms);
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.jsonl`;
}

/** day files to delete: everything but the newest `keep` ones (names sort by date) */
export function toDelete(files: string[], keep = RAW_KEEP_DAYS): string[] {
    const days = files.filter(f => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort();
    return days.slice(0, Math.max(0, days.length - keep));
}

/** one line of the day file */
export function rawLine(ms: number, printer: string, topic: string, msg: unknown): string {
    return `${JSON.stringify({ t: new Date(ms).toISOString(), printer, topic, msg })}\n`;
}

/* Anonymised copy for sharing in the forum or on GitHub: no topic (it holds the printer key), printers numbered,
   every field that identifies the device, the account or the network replaced, and nothing about what is printed:
   file and model names become neutral placeholders (file1.gcode, model1), preview pictures are dropped.
   Kept: what the printer does (type/action/state, codes, temperatures, slots, progress, layers, task ids). */
/* key names matched as a whole word, so machine_type, signal_strength or user_file_exists stay */
const SECRET_KEY =
    /^(cn_?code|cn|sn|serial.*|.*_sn|mac|.*_mac|mac_?addr.*|ip|.*_ip|ip_?addr.*|.*key|.*token.*|.*secret.*|.*passw.*|.*email.*|user_?name|username|user_?nick.*|user_.*id|uid|nick.*|avatar.*|device_?id|machine_?id|printer_?id|cloud_?id|(?:machine|printer|device)_?name|.*url.*|sign|signature|.*_sign|ssid|wifi_?(?:name|ssid|pass.*)|.*address.*|phone.*|mobile.*)$/i;
/* keys whose text is a file name or a path to the printed file */
const FILE_KEY = /^(.*file_?name|.*task_?name|plate_?name|origin3mf|temp_gcode|.*_?path|gcode_?file|local_?file)$/i;
const FILE_EXT = /(\.(?:gcode|3mf|stl|step|stp|obj|pwmx?|pw0|zip))+$/i;
const BASE64 = /^[A-Za-z0-9+/=\s]+$/;
/* values of these keys are versions (1.1.2.8 would otherwise look like an IP address) */
const VERSION_KEY = /(version|^ver$|_ver$|firmware|^fw|_fw$)/i;
const SECRET_VALUE: [RegExp, string][] = [
    [/\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g, '<email>'],
    [/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '<ip>'],
    [/\b[0-9a-f]{2}(?:[:-][0-9a-f]{2}){5}\b/gi, '<mac>'],
    [/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '<token>'],
    /* long ids (UUIDs, hashes): letters and digits without "_" */
    [/\b(?=[A-Za-z0-9-]*\d)(?=[A-Za-z0-9-]*[A-Za-z])[A-Za-z0-9-]{32,}\b/g, '<id>'],
];

/** placeholders shared by all files of one download: printers, files and models keep their numbers */
type Names = Map<string, string>;

function placeholder(names: Names, kind: 'printer' | 'file' | 'model', original: string): string {
    const key = `${kind}:${original}`;
    if (!names.has(key)) {
        let n = 0;
        for (const k of names.keys()) {
            n += k.startsWith(`${kind}:`) ? 1 : 0;
        }
        names.set(key, `${kind}${n + 1}`);
    }
    return names.get(key)!;
}

/* "/useremain/app/gk/gcodes/grill 140mm.gcode.3mf" → "/useremain/app/gk/gcodes/file1.gcode.3mf" */
function splitPath(v: string): { dir: string; base: string; ext: string } {
    const i = Math.max(v.lastIndexOf('/'), v.lastIndexOf('\\'));
    const file = v.slice(i + 1);
    const ext = FILE_EXT.exec(file)?.[0] ?? '';
    return { dir: v.slice(0, i + 1), base: file.slice(0, file.length - ext.length), ext };
}

/* first pass: learn the file and model names of a message, so they are also replaced inside other texts */
function learn(v: unknown, names: Names, key = ''): void {
    if (Array.isArray(v)) {
        v.forEach(x => learn(x, names, key));
    } else if (v && typeof v === 'object') {
        for (const [k, x] of Object.entries(v)) {
            if (typeof x === 'string' && x.trim()) {
                if (FILE_KEY.test(k)) {
                    const { base } = splitPath(x);
                    if (base.trim() && !base.startsWith('.')) {
                        placeholder(names, 'file', base);
                    }
                } else if (k === 'name' && key === 'models') {
                    placeholder(names, 'model', x);
                }
            } else {
                learn(x, names, k);
            }
        }
    }
}

function scrubText(v: string, names: Names): string {
    /* known file and model names anywhere in the text (paths, messages), longest first */
    const known = [...names.entries()]
        .filter(([k]) => !k.startsWith('printer:'))
        .map(([k, to]) => [k.slice(k.indexOf(':') + 1), to] as const)
        .sort((a, b) => b[0].length - a[0].length);
    for (const [from, to] of known) {
        if (from.length >= 3) {
            v = v.split(from).join(to);
        }
    }
    return SECRET_VALUE.reduce((s, [re, to]) => s.replace(re, to), v);
}

function scrub(v: unknown, names: Names, key = ''): unknown {
    if (typeof v === 'string') {
        if (VERSION_KEY.test(key)) {
            return v;
        }
        if (v.length > 200 && BASE64.test(v.replace(/^data:[\w/+.-]+;base64,/, ''))) {
            return '<image removed>'; // e.g. the preview picture in file/fileDetails
        }
        if (FILE_KEY.test(key) && v.trim()) {
            const { dir, base, ext } = splitPath(v);
            if (base.trim() && !base.startsWith('.')) {
                return scrubText(dir, names) + placeholder(names, 'file', base) + ext;
            }
        }
        return scrubText(v, names);
    }
    if (Array.isArray(v)) {
        return v.map(x => scrub(x, names, key));
    }
    if (v && typeof v === 'object') {
        return Object.fromEntries(
            Object.entries(v).map(([k, x]) => {
                if (SECRET_KEY.test(k) && x !== '' && x !== null) {
                    return [k, '<removed>'];
                }
                if (k === 'name' && key === 'models' && typeof x === 'string') {
                    return [k, placeholder(names, 'model', x)];
                }
                return [k, scrub(x, names, k)];
            }),
        );
    }
    return v;
}

/** anonymise the lines of the day files; `names` keeps printer1, file1, model1 … the same across all files */
export function anonymize(text: string, names: Names): string {
    let out = '';
    for (const line of text.split('\n')) {
        if (!line.trim()) {
            continue;
        }
        let o: any;
        try {
            o = JSON.parse(line);
        } catch {
            continue; // a line cut off by a crash is dropped instead of being passed on unchecked
        }
        const printer = o.printer ? placeholder(names, 'printer', String(o.printer)) : '';
        learn(o.msg, names);
        out += `${JSON.stringify({ t: o.t, printer, ...(o.note ? { note: o.note } : {}), msg: scrub(o.msg, names) })}\n`;
    }
    return out;
}

/** ZIP archive (deflate) of the given files */
export async function zip(files: { name: string; data: Buffer }[], now = new Date()): Promise<Buffer> {
    const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
    const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    const local: Buffer[] = [];
    const central: Buffer[] = [];
    let offset = 0;
    for (const f of files) {
        const name = Buffer.from(f.name, 'utf8');
        const body = await deflate(f.data);
        const crc = crc32(f.data);
        const h = Buffer.alloc(30);
        h.writeUInt32LE(0x04034b50, 0);
        h.writeUInt16LE(20, 4); // version needed
        h.writeUInt16LE(0x0800, 6); // UTF-8 names
        h.writeUInt16LE(8, 8); // deflate
        h.writeUInt16LE(time, 10);
        h.writeUInt16LE(date, 12);
        h.writeUInt32LE(crc, 14);
        h.writeUInt32LE(body.length, 18);
        h.writeUInt32LE(f.data.length, 22);
        h.writeUInt16LE(name.length, 26);
        local.push(h, name, body);
        const c = Buffer.alloc(46);
        c.writeUInt32LE(0x02014b50, 0);
        c.writeUInt16LE(20, 4); // made by
        c.writeUInt16LE(20, 6);
        c.writeUInt16LE(0x0800, 8);
        c.writeUInt16LE(8, 10);
        c.writeUInt16LE(time, 12);
        c.writeUInt16LE(date, 14);
        c.writeUInt32LE(crc, 16);
        c.writeUInt32LE(body.length, 20);
        c.writeUInt32LE(f.data.length, 24);
        c.writeUInt16LE(name.length, 28);
        c.writeUInt32LE(offset, 42);
        central.push(c, name);
        offset += h.length + name.length + body.length;
    }
    const cd = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(files.length, 8);
    end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE(cd.length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...local, cd, end]);
}

/* text for info.rawRecording in the system language */
const STATUS: Record<'off' | 'continuous' | 'until', Record<Lang, string>> = {
    off: {
        en: 'off',
        de: 'aus',
        ru: 'выкл.',
        pt: 'desligado',
        nl: 'uit',
        fr: 'désactivé',
        it: 'spento',
        es: 'desactivado',
        pl: 'wyłączony',
        uk: 'вимк.',
        'zh-cn': '关闭',
    },
    continuous: {
        en: 'running continuously',
        de: 'läuft fortlaufend',
        ru: 'идёт непрерывно',
        pt: 'em execução contínua',
        nl: 'loopt doorlopend',
        fr: 'en cours, en continu',
        it: 'in corso, continuo',
        es: 'en curso, continuo',
        pl: 'działa w sposób ciągły',
        uk: 'триває безперервно',
        'zh-cn': '持续运行中',
    },
    until: {
        en: 'running until {date}',
        de: 'läuft bis {date}',
        ru: 'идёт до {date}',
        pt: 'em execução até {date}',
        nl: 'loopt tot {date}',
        fr: "en cours jusqu'au {date}",
        it: 'in corso fino al {date}',
        es: 'en curso hasta el {date}',
        pl: 'działa do {date}',
        uk: 'триває до {date}',
        'zh-cn': '运行至 {date}',
    },
};

export function rawStatus(kind: 'off' | 'continuous' | 'until', lang: Lang, until = 0): string {
    const t = STATUS[kind][lang] ?? STATUS[kind].en;
    if (kind !== 'until') {
        return t;
    }
    let date: string;
    try {
        date = new Intl.DateTimeFormat(lang === 'zh-cn' ? 'zh-CN' : lang, {
            dateStyle: 'medium',
            timeStyle: 'short',
        }).format(until);
    } catch {
        date = new Date(until).toISOString().slice(0, 16).replace('T', ' ');
    }
    return t.replace('{date}', date);
}
