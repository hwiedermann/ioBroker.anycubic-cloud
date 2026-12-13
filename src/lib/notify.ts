/* Telegram notifications: which printer events are reported and their texts in all ioBroker languages.
   Pure logic without an ioBroker dependency, so it can be tested on its own; main.ts only sends the
   result via sendTo. Plain text on purpose (no HTML): file names may contain < or &.
   Template rules: lines are split by "\n", segments within a line by " · " or " — ". A segment whose
   placeholder has no value is dropped together with its separator, an empty line is dropped. */

import type { Value, Write } from './printer-model.ts';

export type Lang = 'en' | 'de' | 'ru' | 'pt' | 'nl' | 'fr' | 'it' | 'es' | 'pl' | 'uk' | 'zh-cn';
export const LANGUAGES: Lang[] = ['en', 'de', 'ru', 'pt', 'nl', 'fr', 'it', 'es', 'pl', 'uk', 'zh-cn'];

export type NotifyEvent =
    'finished' | 'stopped' | 'error' | 'paused' | 'problem' | 'problemCleared' | 'expiring' | 'lost' | 'lostCleared';

/* the problem codes setProblem() uses */
export type ProblemCode = 'no token configured' | 'token invalid' | 'token expired' | 'token rejected';

export interface NotifyValues {
    printer?: string;
    file?: string;
    duration?: string;
    grams?: string;
    progress?: string;
    reason?: string;
    problem?: string;
    date?: string; // expiry date of the token, already formatted (dateText)
}

type Texts = Record<Lang, string>;

const TEXT: Record<NotifyEvent, Texts> = {
    finished: {
        en: '{printer}: Print finished\n{file}\nDuration {duration} · {grams} g',
        de: '{printer}: Druck fertig\n{file}\nDauer {duration} · {grams} g',
        ru: '{printer}: печать завершена\n{file}\nДлительность {duration} · {grams} г',
        pt: '{printer}: impressão concluída\n{file}\nDuração {duration} · {grams} g',
        nl: '{printer}: print voltooid\n{file}\nDuur {duration} · {grams} g',
        fr: '{printer} : impression terminée\n{file}\nDurée {duration} · {grams} g',
        it: '{printer}: stampa completata\n{file}\nDurata {duration} · {grams} g',
        es: '{printer}: impresión terminada\n{file}\nDuración {duration} · {grams} g',
        pl: '{printer}: wydruk zakończony\n{file}\nCzas {duration} · {grams} g',
        uk: '{printer}: друк завершено\n{file}\nТривалість {duration} · {grams} г',
        'zh-cn': '{printer}：打印完成\n{file}\n用时 {duration} · {grams} g',
    },
    stopped: {
        en: '{printer}: Print aborted\n{file} — at {progress} %',
        de: '{printer}: Druck abgebrochen\n{file} — bei {progress} %',
        ru: '{printer}: печать прервана\n{file} — на {progress} %',
        pt: '{printer}: impressão cancelada\n{file} — em {progress} %',
        nl: '{printer}: print afgebroken\n{file} — bij {progress} %',
        fr: '{printer} : impression interrompue\n{file} — à {progress} %',
        it: '{printer}: stampa interrotta\n{file} — al {progress} %',
        es: '{printer}: impresión cancelada\n{file} — al {progress} %',
        pl: '{printer}: wydruk przerwany\n{file} — przy {progress} %',
        uk: '{printer}: друк перервано\n{file} — на {progress} %',
        'zh-cn': '{printer}：打印已中止\n{file} — 进度 {progress} %',
    },
    error: {
        en: '{printer}: Print error\n{file}\n{reason}',
        de: '{printer}: Druckfehler\n{file}\n{reason}',
        ru: '{printer}: ошибка печати\n{file}\n{reason}',
        pt: '{printer}: erro de impressão\n{file}\n{reason}',
        nl: '{printer}: printfout\n{file}\n{reason}',
        fr: "{printer} : erreur d'impression\n{file}\n{reason}",
        it: '{printer}: errore di stampa\n{file}\n{reason}',
        es: '{printer}: error de impresión\n{file}\n{reason}',
        pl: '{printer}: błąd druku\n{file}\n{reason}',
        uk: '{printer}: помилка друку\n{file}\n{reason}',
        'zh-cn': '{printer}：打印错误\n{file}\n{reason}',
    },
    paused: {
        en: '{printer}: Print paused\n{file} — {reason}',
        de: '{printer}: Druck pausiert\n{file} — {reason}',
        ru: '{printer}: печать приостановлена\n{file} — {reason}',
        pt: '{printer}: impressão pausada\n{file} — {reason}',
        nl: '{printer}: print gepauzeerd\n{file} — {reason}',
        fr: '{printer} : impression en pause\n{file} — {reason}',
        it: '{printer}: stampa in pausa\n{file} — {reason}',
        es: '{printer}: impresión en pausa\n{file} — {reason}',
        pl: '{printer}: wydruk wstrzymany\n{file} — {reason}',
        uk: '{printer}: друк призупинено\n{file} — {reason}',
        'zh-cn': '{printer}：打印已暂停\n{file} — {reason}',
    },
    problem: {
        en: 'Anycubic adapter: {problem}\nNo connection to the cloud. Get a fresh token (tools/get-token.ps1) and enter it in the instance settings.',
        de: 'Anycubic-Adapter: {problem}\nKeine Verbindung zur Cloud. Neuen Token holen (tools/get-token.ps1) und in der Instanz eintragen.',
        ru: 'Адаптер Anycubic: {problem}\nНет соединения с облаком. Получите новый токен (tools/get-token.ps1) и введите его в настройках экземпляра.',
        pt: 'Adaptador Anycubic: {problem}\nSem conexão com a nuvem. Obtenha um novo token (tools/get-token.ps1) e insira-o nas configurações da instância.',
        nl: 'Anycubic-adapter: {problem}\nGeen verbinding met de cloud. Haal een nieuw token op (tools/get-token.ps1) en voer het in bij de instantie-instellingen.',
        fr: "Adaptateur Anycubic : {problem}\nPas de connexion au cloud. Obtenez un nouveau jeton (tools/get-token.ps1) et saisissez-le dans les paramètres de l'instance.",
        it: "Adattatore Anycubic: {problem}\nNessuna connessione al cloud. Ottieni un nuovo token (tools/get-token.ps1) e inseriscilo nelle impostazioni dell'istanza.",
        es: 'Adaptador Anycubic: {problem}\nSin conexión con la nube. Obtén un token nuevo (tools/get-token.ps1) e introdúcelo en la configuración de la instancia.',
        pl: 'Adapter Anycubic: {problem}\nBrak połączenia z chmurą. Pobierz nowy token (tools/get-token.ps1) i wpisz go w ustawieniach instancji.',
        uk: "Адаптер Anycubic: {problem}\nНемає з'єднання з хмарою. Отримайте новий токен (tools/get-token.ps1) і введіть його в налаштуваннях екземпляра.",
        'zh-cn': 'Anycubic 适配器：{problem}\n无法连接云端。请获取新令牌（tools/get-token.ps1）并在实例设置中填写。',
    },
    problemCleared: {
        en: 'Anycubic adapter: connection to the cloud restored',
        de: 'Anycubic-Adapter: Verbindung zur Cloud wieder da',
        ru: 'Адаптер Anycubic: соединение с облаком восстановлено',
        pt: 'Adaptador Anycubic: conexão com a nuvem restabelecida',
        nl: 'Anycubic-adapter: verbinding met de cloud hersteld',
        fr: 'Adaptateur Anycubic : connexion au cloud rétablie',
        it: 'Adattatore Anycubic: connessione al cloud ripristinata',
        es: 'Adaptador Anycubic: conexión con la nube restablecida',
        pl: 'Adapter Anycubic: połączenie z chmurą przywrócone',
        uk: "Адаптер Anycubic: з'єднання з хмарою відновлено",
        'zh-cn': 'Anycubic 适配器：云端连接已恢复',
    },
    /* the date instead of "in N days": no plural forms needed (ru, pl, uk have several) */
    expiring: {
        en: 'Anycubic adapter: the slicer token expires on {date}\nGet a fresh token in time (tools/get-token.ps1) and enter it in the instance settings.',
        de: 'Anycubic-Adapter: Der Slicer-Token läuft am {date} ab\nRechtzeitig neuen Token holen (tools/get-token.ps1) und in der Instanz eintragen.',
        ru: 'Адаптер Anycubic: срок действия токена слайсера истекает {date}\nЗаранее получите новый токен (tools/get-token.ps1) и введите его в настройках экземпляра.',
        pt: 'Adaptador Anycubic: o token do slicer expira em {date}\nObtenha um novo token a tempo (tools/get-token.ps1) e insira-o nas configurações da instância.',
        nl: 'Anycubic-adapter: het slicer-token verloopt op {date}\nHaal tijdig een nieuw token op (tools/get-token.ps1) en voer het in bij de instantie-instellingen.',
        fr: "Adaptateur Anycubic : le jeton du slicer expire le {date}\nObtenez à temps un nouveau jeton (tools/get-token.ps1) et saisissez-le dans les paramètres de l'instance.",
        it: "Adattatore Anycubic: il token dello slicer scade il {date}\nOttieni per tempo un nuovo token (tools/get-token.ps1) e inseriscilo nelle impostazioni dell'istanza.",
        es: 'Adaptador Anycubic: el token del slicer caduca el {date}\nObtén a tiempo un token nuevo (tools/get-token.ps1) e introdúcelo en la configuración de la instancia.',
        pl: 'Adapter Anycubic: token slicera wygasa {date}\nPobierz odpowiednio wcześnie nowy token (tools/get-token.ps1) i wpisz go w ustawieniach instancji.',
        uk: 'Адаптер Anycubic: термін дії токена слайсера спливає {date}\nЗавчасно отримайте новий токен (tools/get-token.ps1) і введіть його в налаштуваннях екземпляра.',
        'zh-cn':
            'Anycubic 适配器：切片软件令牌将于 {date} 过期\n请及时获取新令牌（tools/get-token.ps1）并在实例设置中填写。',
    },
    lost: {
        en: '{printer}: Connection lost during the print\n{file} — at {progress} %',
        de: '{printer}: Verbindung während des Drucks verloren\n{file} — bei {progress} %',
        ru: '{printer}: связь потеряна во время печати\n{file} — на {progress} %',
        pt: '{printer}: conexão perdida durante a impressão\n{file} — em {progress} %',
        nl: '{printer}: verbinding verloren tijdens het printen\n{file} — bij {progress} %',
        fr: "{printer} : connexion perdue pendant l'impression\n{file} — à {progress} %",
        it: '{printer}: connessione persa durante la stampa\n{file} — al {progress} %',
        es: '{printer}: conexión perdida durante la impresión\n{file} — al {progress} %',
        pl: '{printer}: utracono połączenie podczas druku\n{file} — przy {progress} %',
        uk: "{printer}: зв'язок втрачено під час друку\n{file} — на {progress} %",
        'zh-cn': '{printer}：打印过程中连接中断\n{file} — 进度 {progress} %',
    },
    lostCleared: {
        en: '{printer}: reachable again',
        de: '{printer}: wieder erreichbar',
        ru: '{printer}: снова на связи',
        pt: '{printer}: acessível novamente',
        nl: '{printer}: weer bereikbaar',
        fr: '{printer} : de nouveau joignable',
        it: '{printer}: di nuovo raggiungibile',
        es: '{printer}: accesible de nuevo',
        pl: '{printer}: znów w sieci',
        uk: "{printer}: знову на зв'язку",
        'zh-cn': '{printer}：已重新连接',
    },
};

const PROBLEM: Record<ProblemCode, Texts> = {
    'no token configured': {
        en: 'no token configured',
        de: 'kein Token eingetragen',
        ru: 'токен не указан',
        pt: 'nenhum token configurado',
        nl: 'geen token ingesteld',
        fr: 'aucun jeton configuré',
        it: 'nessun token configurato',
        es: 'ningún token configurado',
        pl: 'brak skonfigurowanego tokenu',
        uk: 'токен не вказано',
        'zh-cn': '未配置令牌',
    },
    'token invalid': {
        en: 'token invalid',
        de: 'Token ungültig',
        ru: 'токен недействителен',
        pt: 'token inválido',
        nl: 'token ongeldig',
        fr: 'jeton invalide',
        it: 'token non valido',
        es: 'token no válido',
        pl: 'token nieprawidłowy',
        uk: 'токен недійсний',
        'zh-cn': '令牌无效',
    },
    'token expired': {
        en: 'token expired',
        de: 'Token abgelaufen',
        ru: 'срок действия токена истёк',
        pt: 'token expirado',
        nl: 'token verlopen',
        fr: 'jeton expiré',
        it: 'token scaduto',
        es: 'token caducado',
        pl: 'token wygasł',
        uk: 'термін дії токена минув',
        'zh-cn': '令牌已过期',
    },
    'token rejected': {
        en: 'token rejected by the cloud',
        de: 'Token von der Cloud abgelehnt',
        ru: 'облако отклонило токен',
        pt: 'token rejeitado pela nuvem',
        nl: 'token geweigerd door de cloud',
        fr: 'jeton refusé par le cloud',
        it: 'token rifiutato dal cloud',
        es: 'la nube rechazó el token',
        pl: 'chmura odrzuciła token',
        uk: 'хмара відхилила токен',
        'zh-cn': '云端拒绝了令牌',
    },
};

/** ioBroker system language → one of ours, English otherwise. */
export function toLang(language: unknown): Lang {
    return LANGUAGES.includes(language as Lang) ? (language as Lang) : 'en';
}

/** Problem code in the given language; unknown codes are passed through unchanged. */
export function problemText(code: string, lang: Lang): string {
    return PROBLEM[code as ProblemCode]?.[lang] ?? code;
}

/** Fill a template; segments with an empty placeholder are dropped (see the rules at the top). */
export function fill(template: string, v: NotifyValues): string {
    const get = (k: string): string => (v[k as keyof NotifyValues] ?? '').trim();
    return template
        .split('\n')
        .map(line => {
            const parts = line.split(/( · | — )/); // separators land on the odd indices
            let out = '';
            for (let i = 0; i < parts.length; i += 2) {
                const seg = parts[i];
                const keys = [...seg.matchAll(/\{(\w+)\}/g)].map(x => x[1]);
                if (keys.some(k => !get(k))) {
                    continue;
                }
                out += (out ? parts[i - 1] : '') + seg.replace(/\{(\w+)\}/g, (_, k: string) => get(k));
            }
            return out;
        })
        .filter(line => line.trim())
        .join('\n');
}

/** Message text for an event in the given language. */
export function message(event: NotifyEvent, lang: Lang, v: NotifyValues): string {
    return fill(TEXT[event][lang] ?? TEXT[event].en, v);
}

/** Date (without time) in the notation of the language, e.g. "11.03.2027" for de; ISO date as fallback. */
export function dateText(ms: number, lang: Lang): string {
    const d = new Date(ms);
    if (!Number.isFinite(d.getTime())) {
        return '';
    }
    try {
        return new Intl.DateTimeFormat(lang === 'zh-cn' ? 'zh-CN' : lang, {
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
        }).format(d);
    } catch {
        return d.toISOString().slice(0, 10);
    }
}

/* Warning stage of the token expiry: 0 = not yet, 1 = within the warning window, 2 = FINAL_DAYS or less
    (only when the window is longer than that, otherwise both would coincide). Each stage is reported once. */
export const FINAL_DAYS = 3;
export function expiryStage(daysLeft: number, warnDays: number): number {
    if (!Number.isFinite(daysLeft) || daysLeft > warnDays) {
        return 0;
    }
    return daysLeft <= FINAL_DAYS && warnDays > FINAL_DAYS ? 2 : 1;
}

/** "7 h 32 min" from minutes; '' when unknown. */
export function duration(minutes: unknown): string {
    const m = Math.round(Number(minutes));
    if (!Number.isFinite(m) || m <= 0) {
        return '';
    }
    const h = Math.floor(m / 60);
    return h ? `${h} h ${m % 60} min` : `${m} min`;
}

/** Sum of the grams in a usage.last JSON value; '' when unknown or 0. */
export function usageGrams(json: unknown): string {
    try {
        const u = JSON.parse(String(json));
        const g = (Array.isArray(u?.slots) ? u.slots : []).reduce(
            (s: number, x: any) => s + (Number(x?.grams) || 0),
            0,
        );
        return g > 0 ? String(Math.round(g)) : '';
    } catch {
        return '';
    }
}

/* states in which a print is under way (status values of printer-model); a status change out of one of
   these is a real job end. 'stopping' is included because "stopped" follows it. */
export const RUNNING = new Set([
    'downloading',
    'checking',
    'leveling',
    'heating',
    'printing',
    'paused',
    'resuming',
    'stopping',
]);

/** Per-printer memory between two writes, so every event is reported only once. */
export interface NotifyMemory {
    status?: string; // status after the previous write
    lost: boolean; // "lost during the print" was reported, the all-clear is still due
    paused: boolean; // the current pause was reported
}

/**
 * Printer events in one batch of writes.
 * - prev: status before this batch (from NotifyMemory). An end only counts if a print was seen running
 *   before, so a restart that replays an old "finished" reports nothing.
 * - catchUp: the batch comes from finishMissed (job end taken from the project list), reported even
 *   without a running status seen before (e.g. after a restart).
 * Updates mem.
 */
export function detect(list: Write[], values: Map<string, Value>, mem: NotifyMemory, catchUp = false): NotifyEvent[] {
    const out: NotifyEvent[] = [];
    const written = new Map(list.map(w => [w.id, w.value]));
    const status = String(values.get('status') ?? '');
    const wasRunning = catchUp || RUNNING.has(mem.status ?? '');

    if (written.get('event.finished') === true && wasRunning) {
        out.push('finished');
    }
    if (written.get('status') === 'stopped' && wasRunning) {
        out.push('stopped');
    }
    if (written.get('status') === 'error' && wasRunning) {
        out.push('error');
    }
    /* pause: only once a reason is known that is not the user, once per pause */
    if (status !== 'paused') {
        mem.paused = false;
    } else if (!mem.paused && RUNNING.has(mem.status ?? '')) {
        const reason = String(values.get('job.pauseReason') ?? '');
        if (reason && reason !== 'user') {
            out.push('paused');
            mem.paused = true;
        }
    }
    /* lost during the print: printer goes offline while a print is under way (not when switched off idle) */
    if (written.get('unreachable') === true && RUNNING.has(status) && !mem.lost) {
        out.push('lost');
        mem.lost = true;
    }
    if (written.get('unreachable') === false && mem.lost) {
        out.push('lostCleared');
        mem.lost = false;
    }
    mem.status = status;
    return out;
}

/** Values for the placeholders of a printer event. */
export function printerValues(
    event: NotifyEvent,
    name: string,
    list: Write[],
    values: Map<string, Value>,
): NotifyValues {
    const written = new Map(list.map(w => [w.id, w.value]));
    const progress = values.get('job.progress');
    /* pause: the reason of the current pause (detect() checked it is not "user");
       error: only a message text written in this batch, never an old one */
    const reason =
        event === 'paused' ? values.get('job.pauseReason') : event === 'error' ? written.get('message.lastText') : '';
    return {
        printer: name,
        file: String(values.get('job.file') ?? ''),
        duration: duration(values.get('job.elapsedTime')),
        grams: usageGrams(written.get('usage.last')),
        progress: progress == null || progress === '' ? '' : String(progress),
        reason: String(reason ?? ''),
    };
}
