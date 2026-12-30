import React, { useEffect, useState } from 'react';
import {
  Activity,
  Ban,
  Check,
  Copy,
  Database,
  FileText,
  FolderOpen,
  HardDrive,
  Monitor,
  Power,
  RefreshCw,
  RotateCcw,
  Settings,
  ShieldCheck,
  Wifi,
} from 'lucide-react';

declare global {
  interface Window {
    serverAPI?: any;
  }
}

interface ClientRecord {
  clientId: string;
  userName: string;
  userRole: string;
  pcName: string;
  osInfo: string;
  ip: string;
  status: 'online' | 'offline';
  connectedAt?: string | null;
  disconnectedAt?: string | null;
  blocked?: boolean;
}

interface ServerState {
  running: boolean;
  port: number;
  portError?: { code: string; port: number; message: string } | null;
  pairCode: string;
  addresses: Array<{ name: string; address: string; isVpn: boolean }>;
  primaryIp: string;
  dataDir: string;
  integrity: string;
  config: {
    port: number;
    pairCode: string;
    rollingMinutes: number;
    mirrorDir: string;
    autoStartWindows: boolean;
    lang: 'uk' | 'en';
  };
  clients: ClientRecord[];
  backups: {
    rolling: Array<{ name: string; path: string; sizeBytes: number; createdAt: string }>;
    permanent: Array<{ name: string; path: string; sizeBytes: number; createdAt: string }>;
  };
  events: Array<{ ts: string; channel: string; actor?: { name?: string; role?: string } | null; pcName?: string; resultId?: any }>;
  version: string;
}

const DEMO_BROWSER_STATE: ServerState = {
  running: true,
  port: 4850,
  pairCode: '482915',
  addresses: [{ name: 'Ethernet / Wi-Fi', address: '192.168.1.50', isVpn: false }],
  primaryIp: '192.168.1.50',
  dataDir: 'D:\\MagazynPro_ServerData',
  integrity: 'ok',
  config: { port: 4850, pairCode: '482915', rollingMinutes: 15, mirrorDir: '', autoStartWindows: true, lang: 'uk' },
  clients: [],
  backups: { rolling: [], permanent: [] },
  events: [],
  version: '1.0.0',
};

const DICT = {
  uk: {
    appTitle: 'Сервер Магазин Pro',
    running: 'Сервер працює',
    stopped: 'Зупинено',
    trayHint: 'Закриття ✕ згортає в трей Windows',
    ipLabel: 'Локальна адреса (IP:Порт)',
    codeLabel: 'Унікальний код підключення',
    copy: 'Скопіювати',
    copied: 'Скопійовано!',
    regen: 'Новий код',
    integrity: 'Цілісність SQLite',
    onlinePcs: 'Онлайн ПК',
    tabs: { monitor: 'Монітор', backups: 'Бекапи та Диск', events: 'Журнал подій', settings: 'Налаштування' },
    clientsTitle: 'Підключені компʼютери (Live)',
    noClients: 'Ще немає підключених компʼютерів. Введіть IP:Порт та код у «Магазин Pro → Налаштування → Мережа / Сервер».',
    cols: { user: 'Користувач', pc: 'Назва / модель ПК', ip: 'IP-адреса', status: 'Статус', time: 'Підключився / Відключився', actions: 'Дії' },
    online: 'Онлайн',
    offline: 'Офлайн',
    blocked: 'Заблоковано',
    kick: 'Відключити',
    block: 'Заблокувати',
    unblock: 'Розблокувати',
    dataDirTitle: 'Портативна папка даних (вийняв диск → вставив у новий ПК → працює)',
    openFolder: 'Відкрити',
    changeDir: 'Змінити папку',
    mirrorTitle: 'Дзеркало на інший диск / флешку / Google Drive',
    mirrorEmpty: 'Не обрано (рекомендовано обрати інший диск або синхронізовану хмарну папку)',
    chooseMirror: 'Обрати папку дзеркала',
    backupNow: 'Створити бекап зараз',
    permBackups: 'Постійні бекапи (/backups/permanent/ — ніколи не видаляються)',
    rollBackups: 'Автобекапи (/backups/rolling/ — кожні 15–30 хв)',
    restore: 'Відновити',
    noBackups: 'Бекапів поки немає',
    eventsTitle: 'Append-Only Журнал подій (events_YYYY-MM.jsonl · fsync)',
    noEvents: 'Подій запису ще немає',
    portLabel: 'Порт сервера (дефолт 4850)',
    autoStartLabel: 'Запускати разом із Windows (одразу згорнутим у трей)',
    rollingLabel: 'Інтервал автобекапу (хв)',
    langLabel: 'Мова інтерфейсу',
    saveSettings: 'Зберегти налаштування',
    checkUpdates: 'Перевірити оновлення (GitHub)',
    quitServer: 'Зупинити сервер і вийти',
  },
  en: {
    appTitle: 'Magazyn Pro Server',
    running: 'Server running',
    stopped: 'Stopped',
    trayHint: 'Closing ✕ minimizes to Windows System Tray',
    ipLabel: 'Server address (IP:Port)',
    codeLabel: 'Unique 6-digit pairing code',
    copy: 'Copy',
    copied: 'Copied!',
    regen: 'New code',
    integrity: 'SQLite integrity',
    onlinePcs: 'Online PCs',
    tabs: { monitor: 'Monitor', backups: 'Backups & Disk', events: 'Event Log', settings: 'Settings' },
    clientsTitle: 'Connected computers (Live)',
    noClients: 'No connected computers yet. Enter IP:Port and pairing code in Magazyn Pro → Settings → Network / Server.',
    cols: { user: 'User', pc: 'PC name / OS', ip: 'IP address', status: 'Status', time: 'Connected / Disconnected', actions: 'Actions' },
    online: 'Online',
    offline: 'Offline',
    blocked: 'Blocked',
    kick: 'Disconnect',
    block: 'Block',
    unblock: 'Unblock',
    dataDirTitle: 'Portable data folder (move drive to another PC and continue instantly)',
    openFolder: 'Open',
    changeDir: 'Change folder',
    mirrorTitle: 'Mirror backup folder (second drive / USB / Google Drive)',
    mirrorEmpty: 'Not configured (recommended to pick a secondary disk or cloud-synced folder)',
    chooseMirror: 'Select mirror folder',
    backupNow: 'Create backup now',
    permBackups: 'Permanent backups (/backups/permanent/ — never auto-deleted)',
    rollBackups: 'Rolling backups (/backups/rolling/ — every 15–30 min)',
    restore: 'Restore',
    noBackups: 'No backups yet',
    eventsTitle: 'Append-Only Event Log (events_YYYY-MM.jsonl · fsync)',
    noEvents: 'No write events recorded yet',
    portLabel: 'Server port (default 4850)',
    autoStartLabel: 'Start with Windows (minimized to tray)',
    rollingLabel: 'Rolling backup interval (min)',
    langLabel: 'Interface language',
    saveSettings: 'Save settings',
    checkUpdates: 'Check updates (GitHub)',
    quitServer: 'Stop server & quit',
  },
};

function fmtTime(iso?: string | null) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('uk-UA', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function fmtSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export default function App() {
  const [state, setState] = useState<ServerState>(DEMO_BROWSER_STATE);
  const [tab, setTab] = useState<'monitor' | 'backups' | 'events' | 'settings'>('monitor');
  const [copied, setCopied] = useState('');
  const [toast, setToast] = useState('');
  const [portDraft, setPortDraft] = useState(4850);
  const [rollingDraft, setRollingDraft] = useState(15);

  const lang = state.config?.lang === 'en' ? 'en' : 'uk';
  const t = DICT[lang];

  const notify = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(''), 2500);
  };

  useEffect(() => {
    if (!window.serverAPI) return;
    window.serverAPI.getState().then((s: ServerState) => {
      if (s) {
        setState(s);
        setPortDraft(s.port);
        setRollingDraft(s.config?.rollingMinutes || 15);
      }
    });
    const unsub = window.serverAPI.onState((s: ServerState) => {
      if (s) setState(s);
    });
    return () => { if (typeof unsub === 'function') unsub(); };
  }, []);

  const copyText = (val: string, key: string) => {
    navigator.clipboard?.writeText(val);
    setCopied(key);
    setTimeout(() => setCopied(''), 1600);
  };

  const onlineCount = state.clients.filter(c => c.status === 'online').length;
  const endpoint = `${state.primaryIp}:${state.port}`;

  return (
    <div className="h-screen w-screen flex flex-col bg-[#F9FAFB] overflow-hidden text-slate-900">
      {toast && (
        <div className="fixed bottom-4 right-4 z-50 px-4 py-2 rounded-xl bg-slate-900 text-white text-xs font-medium shadow-lg">
          {toast}
        </div>
      )}

      {/* Frameless Integrated Top Bar */}
      <header className="h-[48px] shrink-0 bg-white border-b border-[#E5E7EB] pl-4 pr-[148px] flex items-center justify-between gap-3 app-drag select-none">
        <div className="flex items-center gap-2.5 app-no-drag">
          <img src="./icon.png" alt="Server" className="w-7 h-7 rounded-lg object-cover shadow-sm" />
          <span className="text-sm font-bold text-slate-900">{t.appTitle}</span>
          <span className="px-2 py-0.5 rounded-md bg-slate-100 text-slate-500 text-[10px] font-mono">v{state.version}</span>
          <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold inline-flex items-center gap-1.5 ${state.running ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-rose-50 text-rose-700 border border-rose-200'}`}>
            <span className={`w-1.5 h-1.5 rounded-full ${state.running ? 'bg-emerald-500' : 'bg-rose-500'}`} />
            {state.running ? t.running : t.stopped}
          </span>
        </div>
        <div className="flex items-center gap-2.5 app-no-drag">
          <span className="text-[11px] text-slate-400 hidden md:inline">{t.trayHint}</span>
          <button
            onClick={async () => {
              const nextLang = lang === 'uk' ? 'en' : 'uk';
              if (window.serverAPI) setState(await window.serverAPI.updateConfig({ lang: nextLang }));
              else setState(s => ({ ...s, config: { ...s.config, lang: nextLang } }));
            }}
            className="px-2 py-0.5 rounded border border-[#E5E7EB] text-[11px] font-semibold text-slate-600 hover:bg-slate-50"
          >
            {lang.toUpperCase()}
          </button>
        </div>
      </header>

      <main className="flex-1 overflow-y-auto p-5 space-y-4">
        {state.portError && (
          <div className="bg-amber-50 border border-amber-300 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3 text-xs text-amber-900">
            <div>
              <div className="font-bold">{state.portError.code}: {state.portError.message}</div>
              <div className="text-[11px] text-amber-700 mt-0.5">
                {lang === 'en' ? 'Click below to switch port and restart immediately without crashing.' : 'Натисніть кнопку нижче, щоб миттєво перемкнутися на вільний порт без перезапуску.'}
              </div>
            </div>
            <button
              onClick={async () => {
                const nextPort = Number(state.port || 4850) + 1;
                setPortDraft(nextPort);
                if (window.serverAPI) setState(await window.serverAPI.updateConfig({ port: nextPort }));
                notify(`Порт змінено на ${nextPort}`);
              }}
              className="h-8 px-3.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-semibold shrink-0"
            >
              {lang === 'en' ? `Switch to port ${state.port + 1}` : `Перемкнути на порт ${state.port + 1}`}
            </button>
          </div>
        )}
        {/* Top Connection Card */}
        <div className="bg-white rounded-xl border border-[#E5E7EB] p-5 grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="p-3.5 rounded-xl bg-[#F9FAFB] border border-[#E5E7EB] space-y-1.5">
            <div className="text-[11px] font-semibold text-slate-500 flex items-center gap-1.5">
              <Wifi className="w-3.5 h-3.5 text-indigo-600" /> {t.ipLabel}
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-lg font-bold font-mono text-slate-900">{endpoint}</span>
              <button onClick={() => copyText(endpoint, 'ip')} className="h-7 px-2.5 rounded-lg border border-[#E5E7EB] bg-white hover:bg-slate-50 text-[11px] font-semibold text-slate-700 inline-flex items-center gap-1">
                {copied === 'ip' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                {copied === 'ip' ? t.copied : t.copy}
              </button>
            </div>
            {state.addresses.length > 1 && (
              <div className="flex flex-wrap gap-1 pt-0.5">
                {state.addresses.slice(1).map(a => (
                  <span key={a.address} className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700">
                    {a.isVpn ? 'VPN/Tailscale: ' : ''}{a.address}:{state.port}
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="p-3.5 rounded-xl bg-indigo-50/60 border border-indigo-200 space-y-1.5">
            <div className="text-[11px] font-semibold text-indigo-700 flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5" /> {t.codeLabel}
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-2xl font-extrabold font-mono tracking-[0.2em] text-indigo-900">{state.pairCode}</span>
              <div className="flex items-center gap-1">
                <button onClick={() => copyText(state.pairCode, 'code')} className="h-7 px-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-[11px] font-semibold inline-flex items-center gap-1">
                  {copied === 'code' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  {copied === 'code' ? t.copied : t.copy}
                </button>
                <button
                  onClick={async () => {
                    if (window.serverAPI) setState(await window.serverAPI.regenerateCode());
                    notify(t.regen);
                  }}
                  title={t.regen}
                  className="h-7 w-7 rounded-lg border border-indigo-200 bg-white hover:bg-indigo-100 text-indigo-700 inline-flex items-center justify-center"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          </div>

          <div className="p-3.5 rounded-xl bg-[#F9FAFB] border border-[#E5E7EB] flex items-center justify-between">
            <div className="space-y-1">
              <div className="text-[11px] font-semibold text-slate-500">{t.onlinePcs}</div>
              <div className="text-2xl font-extrabold text-slate-900">{onlineCount} <span className="text-xs font-normal text-slate-400">/ {state.clients.length}</span></div>
            </div>
            <div className="text-right space-y-1">
              <div className="text-[11px] font-semibold text-slate-500">{t.integrity}</div>
              <span className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold ${state.integrity === 'ok' ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-rose-50 text-rose-700'}`}>
                <Database className="w-3.5 h-3.5" /> {state.integrity.toUpperCase()}
              </span>
            </div>
          </div>
        </div>

        {/* Navigation Tabs */}
        <div className="inline-flex items-center gap-1 bg-slate-100 p-1 rounded-xl border border-[#E5E7EB] text-xs">
          {([
            { id: 'monitor', label: t.tabs.monitor, icon: <Monitor className="w-3.5 h-3.5" /> },
            { id: 'backups', label: t.tabs.backups, icon: <HardDrive className="w-3.5 h-3.5" /> },
            { id: 'events', label: t.tabs.events, icon: <Activity className="w-3.5 h-3.5" /> },
            { id: 'settings', label: t.tabs.settings, icon: <Settings className="w-3.5 h-3.5" /> },
          ] as const).map(item => (
            <button
              key={item.id}
              onClick={() => setTab(item.id)}
              className={`px-3.5 py-1.5 rounded-lg font-semibold inline-flex items-center gap-1.5 transition-colors ${tab === item.id ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'}`}
            >
              {item.icon} {item.label}
            </button>
          ))}
        </div>

        {/* TAB 1: MONITOR */}
        {tab === 'monitor' && (
          <div className="bg-white rounded-xl border border-[#E5E7EB] overflow-hidden">
            <div className="px-5 py-3.5 border-b border-[#E5E7EB] flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-900">{t.clientsTitle}</h3>
              <span className="text-xs text-slate-500 font-mono">ws://{endpoint}</span>
            </div>
            {state.clients.length === 0 ? (
              <div className="p-10 text-center text-xs text-slate-400">{t.noClients}</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="bg-[#F9FAFB] text-left text-slate-500 border-b border-[#E5E7EB]">
                      <th className="px-4 py-2.5 font-semibold">{t.cols.user}</th>
                      <th className="px-4 py-2.5 font-semibold">{t.cols.pc}</th>
                      <th className="px-4 py-2.5 font-semibold">{t.cols.ip}</th>
                      <th className="px-4 py-2.5 font-semibold">{t.cols.status}</th>
                      <th className="px-4 py-2.5 font-semibold">{t.cols.time}</th>
                      <th className="px-4 py-2.5 font-semibold text-right">{t.cols.actions}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E5E7EB]">
                    {state.clients.map(c => (
                      <tr key={c.clientId} className="hover:bg-slate-50/70">
                        <td className="px-4 py-3">
                          <div className="font-semibold text-slate-900">{c.userName}</div>
                          <span className={`inline-block mt-0.5 px-1.5 py-0.2 rounded text-[10px] font-semibold ${c.userRole === 'admin' ? 'bg-indigo-50 text-indigo-700' : 'bg-slate-100 text-slate-600'}`}>
                            {c.userRole === 'admin' ? 'Адмін' : 'Продавець'}
                          </span>
                        </td>
                        <td className="px-4 py-3">
                          <div className="font-medium text-slate-800">{c.pcName}</div>
                          <div className="text-[10px] text-slate-400">{c.osInfo}</div>
                        </td>
                        <td className="px-4 py-3 font-mono text-slate-600">{c.ip || '—'}</td>
                        <td className="px-4 py-3">
                          {c.blocked ? (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-rose-50 text-rose-700 border border-rose-200 font-semibold">{t.blocked}</span>
                          ) : c.status === 'online' ? (
                            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 font-semibold"><span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />{t.online}</span>
                          ) : (
                            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-slate-100 text-slate-500 font-semibold"><span className="w-1.5 h-1.5 rounded-full bg-slate-400" />{t.offline}</span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-slate-500 font-mono text-[11px]">
                          <div>↑ {fmtTime(c.connectedAt)}</div>
                          {c.disconnectedAt && <div className="text-slate-400">↓ {fmtTime(c.disconnectedAt)}</div>}
                        </td>
                        <td className="px-4 py-3 text-right space-x-1.5 whitespace-nowrap">
                          {c.blocked ? (
                            <button onClick={async () => setState(await window.serverAPI?.unblockClient(c.clientId))} className="h-7 px-2.5 rounded-lg border border-emerald-200 bg-emerald-50 text-emerald-700 font-semibold">{t.unblock}</button>
                          ) : (
                            <>
                              {c.status === 'online' && (
                                <button onClick={async () => setState(await window.serverAPI?.kickClient(c.clientId, false))} className="h-7 px-2.5 rounded-lg border border-[#E5E7EB] hover:bg-slate-100 text-slate-700 font-semibold">{t.kick}</button>
                              )}
                              <button onClick={async () => setState(await window.serverAPI?.kickClient(c.clientId, true))} className="h-7 px-2.5 rounded-lg border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 font-semibold inline-flex items-center gap-1"><Ban className="w-3 h-3" /> {t.block}</button>
                            </>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* TAB 2: BACKUPS & DISK */}
        {tab === 'backups' && (
          <div className="space-y-4 text-xs">
            <div className="bg-white rounded-xl border border-[#E5E7EB] p-5 flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="font-bold text-slate-900 text-sm">{t.dataDirTitle}</div>
                <div className="font-mono text-slate-500 mt-1">{state.dataDir}</div>
              </div>
              <div className="flex items-center gap-2">
                <button onClick={() => window.serverAPI?.openPath(state.dataDir)} className="h-8 px-3 rounded-lg border border-[#E5E7EB] hover:bg-slate-50 font-semibold inline-flex items-center gap-1.5"><FolderOpen className="w-3.5 h-3.5" /> {t.openFolder}</button>
                <button
                  onClick={async () => {
                    const p = await window.serverAPI?.pickDir(t.changeDir);
                    if (p?.ok && p.dir) {
                      const r = await window.serverAPI?.changeDataDir(p.dir);
                      if (r?.ok) { setState(r.state); notify(p.dir); }
                    }
                  }}
                  className="h-8 px-3 rounded-lg border border-indigo-200 bg-indigo-50 text-indigo-700 font-semibold"
                >
                  {t.changeDir}
                </button>
                <button
                  onClick={async () => {
                    const r = await window.serverAPI?.createBackup('permanent', 'manual');
                    if (r?.state) setState(r.state);
                    notify(r?.res?.fileName || 'Backup OK');
                  }}
                  className="h-8 px-3.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-semibold"
                >
                  {t.backupNow}
                </button>
              </div>
            </div>

            <div className="bg-white rounded-xl border border-[#E5E7EB] p-5 flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="font-bold text-slate-900">{t.mirrorTitle}</div>
                <div className="font-mono text-slate-500 mt-0.5">{state.config.mirrorDir || t.mirrorEmpty}</div>
              </div>
              <button
                onClick={async () => {
                  const p = await window.serverAPI?.pickDir(t.chooseMirror);
                  if (p?.ok && p.dir) {
                    setState(await window.serverAPI?.updateConfig({ mirrorDir: p.dir }));
                    notify(p.dir);
                  }
                }}
                className="h-8 px-3 rounded-lg border border-[#E5E7EB] hover:bg-slate-50 font-semibold"
              >
                {t.chooseMirror}
              </button>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              {([
                { title: t.permBackups, list: state.backups.permanent },
                { title: t.rollBackups, list: state.backups.rolling },
              ]).map(sec => (
                <div key={sec.title} className="bg-white rounded-xl border border-[#E5E7EB] overflow-hidden">
                  <div className="px-4 py-3 border-b border-[#E5E7EB] font-bold text-slate-800">{sec.title}</div>
                  {sec.list.length === 0 ? (
                    <div className="p-6 text-center text-slate-400">{t.noBackups}</div>
                  ) : (
                    <div className="divide-y divide-[#E5E7EB] max-h-64 overflow-y-auto">
                      {sec.list.map(b => (
                        <div key={b.name} className="px-4 py-2.5 flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <div className="font-mono text-[11px] text-slate-800 truncate">{b.name}</div>
                            <div className="text-[10px] text-slate-400">{fmtTime(b.createdAt)} · {fmtSize(b.sizeBytes)}</div>
                          </div>
                          <button
                            onClick={async () => {
                              const r = await window.serverAPI?.restoreBackup(b.path);
                              if (r?.state) setState(r.state);
                              notify('Restored!');
                            }}
                            className="text-indigo-600 hover:underline font-semibold inline-flex items-center gap-1 shrink-0"
                          >
                            <RotateCcw className="w-3 h-3" /> {t.restore}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* TAB 3: EVENT LOG */}
        {tab === 'events' && (
          <div className="bg-white rounded-xl border border-[#E5E7EB] overflow-hidden">
            <div className="px-5 py-3.5 border-b border-[#E5E7EB] flex items-center gap-2">
              <FileText className="w-4 h-4 text-indigo-600" />
              <h3 className="text-sm font-bold text-slate-900">{t.eventsTitle}</h3>
            </div>
            {state.events.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-400">{t.noEvents}</div>
            ) : (
              <div className="divide-y divide-[#E5E7EB] max-h-[420px] overflow-y-auto text-xs">
                {state.events.map((ev, i) => (
                  <div key={i} className="px-5 py-2.5 flex items-center justify-between gap-3">
                    <span className="font-mono text-slate-400 w-36 shrink-0">{fmtTime(ev.ts)}</span>
                    <span className="font-mono font-semibold text-indigo-700 w-36 shrink-0">{ev.channel}</span>
                    <span className="text-slate-700 flex-1 truncate">{ev.actor?.name || 'System'} {ev.pcName ? `(${ev.pcName})` : ''}</span>
                    {ev.resultId && <span className="font-mono text-[11px] text-slate-400">#{ev.resultId}</span>}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* TAB 4: SETTINGS */}
        {tab === 'settings' && (
          <div className="bg-white rounded-xl border border-[#E5E7EB] p-6 space-y-5 text-xs">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="text-slate-500 font-semibold">{t.portLabel}</label>
                <input type="number" value={portDraft} onChange={e => setPortDraft(Number(e.target.value))} className="w-full h-9 px-3 mt-1 rounded-lg border border-[#E5E7EB] bg-[#F9FAFB] font-mono" />
              </div>
              <div>
                <label className="text-slate-500 font-semibold">{t.rollingLabel}</label>
                <select value={rollingDraft} onChange={e => setRollingDraft(Number(e.target.value))} className="w-full h-9 px-3 mt-1 rounded-lg border border-[#E5E7EB] bg-[#F9FAFB]">
                  <option value={15}>15 хв / min</option>
                  <option value={30}>30 хв / min</option>
                </select>
              </div>
            </div>

            <div className="flex items-center justify-between pt-2 border-t border-[#E5E7EB]">
              <span className="font-semibold text-slate-800">{t.autoStartLabel}</span>
              <button
                onClick={async () => setState(await window.serverAPI?.updateConfig({ autoStartWindows: !state.config.autoStartWindows }))}
                className={`w-10 h-5 rounded-full transition-colors relative ${state.config.autoStartWindows ? 'bg-indigo-600' : 'bg-slate-200'}`}
              >
                <span className={`w-4 h-4 rounded-full bg-white shadow absolute top-0.5 transition-all ${state.config.autoStartWindows ? 'left-5' : 'left-0.5'}`} />
              </button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-[#E5E7EB]">
              <div className="flex items-center gap-2">
                <button
                  onClick={async () => {
                    if (window.serverAPI) setState(await window.serverAPI.updateConfig({ port: portDraft, rollingMinutes: rollingDraft }));
                    notify('Saved!');
                  }}
                  className="h-9 px-4 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-semibold"
                >
                  {t.saveSettings}
                </button>
                <button
                  onClick={async () => {
                    const r = await window.serverAPI?.updater?.check();
                    notify(r?.ok ? `v${r.version || state.version}` : (r?.error || 'OK'));
                  }}
                  className="h-9 px-3.5 rounded-lg border border-[#E5E7EB] hover:bg-slate-50 font-semibold text-slate-700"
                >
                  {t.checkUpdates}
                </button>
              </div>
              <button
                onClick={() => window.serverAPI?.quit()}
                className="h-9 px-4 rounded-lg border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 font-semibold inline-flex items-center gap-1.5"
              >
                <Power className="w-3.5 h-3.5" /> {t.quitServer}
              </button>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
