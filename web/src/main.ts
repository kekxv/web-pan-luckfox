import { Terminal } from 'xterm';
import { FitAddon } from 'xterm-addon-fit';
import 'xterm/css/xterm.css';
import { Modal } from 'bootstrap';

// --- Constants ---
const VENDOR_ID = 0x2207;
const PRODUCT_ID = 0x0019;
const EP_IN = 1;
const EP_OUT = 1;
const XFER_TIMEOUT = 2000; 

enum Command {
    AUTH = 0x01, LIST = 0x02, DOWNLOAD = 0x03, UPLOAD = 0x04,
    DELETE = 0x05, INFO = 0x06, RENAME = 0x07, OPEN_LOG = 0x08, MKDIR = 0x09,
    OPEN_WRITE = 0x10, WRITE_CHUNK = 0x11, CLOSE_WRITE = 0x12,
    OPEN_READ = 0x20, READ_CHUNK = 0x21, CLOSE_READ = 0x22,
    SHELL_START = 0x30, SHELL_INPUT = 0x31, SHELL_POLL = 0x32, SHELL_STOP = 0x33,
    GET_USERS = 0x40, UPDATE_USER = 0x41, UPDATE_CONFIG = 0x42
}

interface FileInfo { n: string; s: number; t: number; d: boolean; }
interface DiskInfo { total: string; free: string; path: string; }

const i18nData: any = {
    zh: {
        connect: '连接', files: '文件管理器', logs: '审计日志', terminal: '远程终端', security: '安全设置',
        th_name: '名称', th_date: '修改日期', th_type: '类型', th_size: '大小', th_action: '操作',
        upload: '上传', storage: '存储空间', export: '导出日志', confirm_del: '确定删除 {name}?',
        rename_prompt: '新名称:', status_on: '连接成功', status_auth: '请授权登录', status_off: '未连接',
        login_title: '授权访问', shell_stop: '已停止'
    },
    en: {
        connect: 'Connect', files: 'Explorer', logs: 'Logs', terminal: 'Terminal', security: 'Security',
        th_name: 'Name', th_date: 'Date modified', th_type: 'Type', th_size: 'Size', th_action: 'Actions',
        upload: 'Upload', storage: 'Storage', export: 'Export Logs', confirm_del: 'Delete {name}?',
        rename_prompt: 'New name:', status_on: 'Online', status_auth: 'Auth Required', status_off: 'Offline',
        login_title: 'Access Control', shell_stop: 'Stopped'
    }
};

class Mutex {
    private queue: Array<() => void> = [];
    private locked = false;
    async lock(): Promise<void> {
        return new Promise((resolve) => { if (this.locked) this.queue.push(resolve); else { this.locked = true; resolve(); } });
    }
    release(): void { const next = this.queue.shift(); if (next) next(); else this.locked = false; }
}
const usbLock = new Mutex();

class StealthVault {
    private device: USBDevice | null = null;
    private role = 0;
    private lang: 'zh' | 'en' = 'zh';
    private currentPath = "";
    private history: string[] = [""];
    private lastFiles: FileInfo[] = [];
    private shellInterval: any = null;
    private term: Terminal | null = null;
    private fitAddon: FitAddon | null = null;
    private progressModal: Modal | null = null;

    constructor() {
        const modalEl = document.getElementById('progressModal');
        if (modalEl) this.progressModal = new Modal(modalEl);
        this.initTabs(); this.initTheme(); this.initI18n(); this.initDragDrop(); this.bindUI();
    }

    private async withTimeout<T>(promise: Promise<T>): Promise<T> {
        let timeoutId: any;
        const timeoutPromise = new Promise<never>((_, reject) => {
            timeoutId = setTimeout(() => reject(new Error("XFER_TIMEOUT")), XFER_TIMEOUT);
        });
        return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timeoutId));
    }

    public async enterDir(name: string) {
        const newP = this.currentPath ? `${this.currentPath}/${name}` : name;
        this.jumpTo(newP);
    }

    public async jumpTo(path: string) {
        const cleanPath = path.replace(/\/+$/, "").replace(/^\/+/, "");
        if (this.currentPath !== cleanPath) {
            this.history.push(this.currentPath);
            this.currentPath = cleanPath;
            this.refresh();
        }
    }

    public async goBack() {
        if (this.history.length > 0) {
            this.currentPath = this.history.pop() || "";
            this.refresh();
        }
    }

    public goHome() { this.jumpTo(""); }

    public downloadFile(name: string) {
        const full = this.currentPath ? `${this.currentPath}/${name}` : name;
        this.downloadStream(Command.OPEN_READ, new TextEncoder().encode(full), name);
    }

    public async deleteItem(name: string) {
        const full = this.currentPath ? `${this.currentPath}/${name}` : name;
        if (!confirm(i18nData[this.lang].confirm_del.replace('{name}', name))) return;
        this.showProgress("Deleting...");
        try {
            await this.exec(Command.DELETE, new TextEncoder().encode(full));
            this.refresh();
        } finally { this.hideProgress(); }
    }

    public async renameFile(oldName: string) {
        const newName = prompt(i18nData[this.lang].rename_prompt, oldName);
        if (!newName || newName === oldName) return;
        this.showProgress("Renaming...");
        try {
            const fOld = this.currentPath ? `${this.currentPath}/${oldName}` : oldName;
            const fNew = this.currentPath ? `${this.currentPath}/${newName}` : newName;
            await this.exec(Command.RENAME, new TextEncoder().encode(JSON.stringify({ old: fOld, new: fNew })));
            this.refresh();
        } finally { this.hideProgress(); }
    }

    public async updateUser(u: string, r: number) {
        const p = prompt(`New password for ${u}:`);
        if (!p) return;
        await this.exec(Command.UPDATE_USER, new TextEncoder().encode(JSON.stringify({ u, p, r })));
        this.loadSecurity();
    }

    public async updateStoragePath() {
        const pathInput = document.getElementById('config-storage-path') as HTMLInputElement;
        const path = pathInput?.value;
        if (!path) return;
        try {
            await this.exec(Command.UPDATE_CONFIG, new TextEncoder().encode(path));
            alert("Success"); this.currentPath = ""; this.refresh();
        } catch (e: any) { alert(e.message); }
    }

    async exec(cmd: Command, payload: Uint8Array = new Uint8Array(0)): Promise<Uint8Array> {
        await usbLock.lock();
        try {
            if (!this.device || !this.device.opened) throw new Error("Offline");
            const packet = new Uint8Array(5 + payload.length);
            packet[0] = cmd;
            new DataView(packet.buffer).setUint32(1, payload.length, true);
            packet.set(payload, 5);
            await this.withTimeout(this.device.transferOut(EP_OUT, packet));
            const res = await this.withTimeout(this.device.transferIn(EP_IN, 1024 * 1024));
            if (!res.data || res.data.byteLength < 5) return new Uint8Array(0);
            const view = new DataView(res.data.buffer);
            const status = view.getUint8(0), len = view.getUint32(1, true);
            const data = new Uint8Array(res.data.buffer, 5, len);
            if (status === 0x01) throw new Error(new TextDecoder().decode(data));
            return data;
        } finally { usbLock.release(); }
    }

    async refresh() {
        try {
            const ab = document.getElementById('address-bar') as HTMLInputElement;
            if (ab) ab.value = this.currentPath ? this.currentPath + "/" : "Root/";
            const listData = await this.exec(Command.LIST, new TextEncoder().encode(this.currentPath));
            this.lastFiles = JSON.parse(new TextDecoder().decode(listData));
            this.renderBreadcrumb(); this.renderFiles(this.lastFiles);
            const infoData = await this.exec(Command.INFO);
            const info: DiskInfo = JSON.parse(new TextDecoder().decode(infoData));
            const used = parseInt(info.total) - parseInt(info.free);
            const bar = document.getElementById('disk-bar'), txt = document.getElementById('disk-text');
            if (bar) bar.style.width = `${(used/parseInt(info.total))*100}%`;
            if (txt) txt.textContent = `${this.fmtSize(used)} / ${this.fmtSize(parseInt(info.total))}`;
            const pathIn = document.getElementById('config-storage-path') as HTMLInputElement;
            if (pathIn) pathIn.value = info.path;
        } catch (e) { console.error(e); }
    }

    private renderBreadcrumb() {
        const bc = document.getElementById('ui-breadcrumb')!;
        let h = `<li class="breadcrumb-item text-primary" onclick="window.app.goUp(0)" style="cursor:pointer">Root</li>`;
        const parts = this.currentPath.split("/").filter(x => x);
        parts.forEach((p, i) => {
            h += `<li class="breadcrumb-item ${i === parts.length-1 ? 'active text-muted' : 'text-primary'}" 
                  onclick="window.app.goUp(${i+1})" style="cursor:pointer">${p}</li>`;
        });
        bc.innerHTML = h;
    }

    private renderFiles(list: FileInfo[]) {
        const tbody = document.getElementById('file-table-body')!;
        tbody.innerHTML = list.sort((a,b) => (b.d ? 1 : 0) - (a.d ? 1 : 0)).map(f => `
            <tr class="${f.d ? 'folder-row' : ''}" onclick="${f.d ? `window.app.enterDir('${f.n}')` : ''}">
                <td class="ps-4"><i class="bi bi-${f.d ? 'folder-fill text-warning' : this.getIcon(f.n)} me-2"></i><span class="fw-medium">${f.n}</span></td>
                <td class="text-muted small">${new Date(f.t * 1000).toLocaleString()}</td>
                <td class="text-muted small">${f.d ? (this.lang==='zh'?'文件夹':'Folder') : f.n.split('.').pop() || 'File'}</td>
                <td class="text-muted small">${f.d ? '--' : this.fmtSize(f.s)}</td>
                <td class="text-end pe-4"><div class="btn-group">
                    ${!f.d ? `<button class="btn btn-link btn-sm text-primary p-1" onclick="event.stopPropagation(); window.app.downloadFile('${f.n}')"><i class="bi bi-download"></i></button>` : ''}
                    ${this.role >= 2 ? `<button class="btn btn-link btn-sm text-secondary p-1" onclick="event.stopPropagation(); window.app.renameFile('${f.n}')"><i class="bi bi-pencil"></i></button>
                    <button class="btn btn-link btn-sm text-danger p-1" onclick="event.stopPropagation(); window.app.deleteItem('${f.n}')"><i class="bi bi-trash"></i></button>` : ''}
                </div></td>
            </tr>`).join('');
    }

    private bindUI() {
        document.getElementById('btn-connect')?.addEventListener('click', () => this.connect());
        document.getElementById('btn-login')?.addEventListener('click', () => this.login());
        document.getElementById('btn-upload')?.addEventListener('click', () => (document.getElementById('file-upload') as HTMLInputElement).click());
        document.getElementById('file-upload')?.addEventListener('change', (e) => this.handleUpload(e));
        document.getElementById('btn-mkdir')?.addEventListener('click', () => this.makeDir());
        document.getElementById('btn-get-log')?.addEventListener('click', () => this.downloadLog());
        document.getElementById('btn-back')?.addEventListener('click', () => this.goBack());
        document.getElementById('btn-home')?.addEventListener('click', () => this.goHome());
        document.getElementById('btn-refresh-top')?.addEventListener('click', () => this.refresh());
        document.getElementById('btn-update-config')?.addEventListener('click', () => this.updateStoragePath());
        const ab = document.getElementById('address-bar') as HTMLInputElement;
        ab?.addEventListener('keydown', (e) => { if (e.key === 'Enter') this.jumpTo(ab.value); });
    }

    public async makeDir() {
        const name = prompt("Folder name:"); if (!name) return;
        const full = this.currentPath ? `${this.currentPath}/${name}` : name;
        await this.exec(Command.MKDIR, new TextEncoder().encode(full));
        this.refresh();
    }

    private async connect() {
        try {
            this.device = await navigator.usb.requestDevice({ filters: [{ vendorId: VENDOR_ID, productId: PRODUCT_ID }] });
            await this.device.open();
            if (!this.device.configuration) await this.device.selectConfiguration(1);
            let ifNum = -1;
            if (this.device.configuration) {
                for (const i of this.device.configuration.interfaces) if (i.alternates[0].interfaceSubclass === 0x55) ifNum = i.interfaceNumber;
            }
            await this.device.claimInterface(ifNum);
            document.getElementById('status-text')!.textContent = i18nData[this.lang].status_auth;
            document.getElementById('connection-status')!.className = "status-dot online";
            document.getElementById('login-overlay')!.classList.remove('hidden');
        } catch (e: any) { this.logUI("Error: " + e.message); }
    }

    private async login() {
        const u = (document.getElementById('username') as HTMLInputElement).value;
        const p = (document.getElementById('password') as HTMLInputElement).value;
        try {
            const res = await this.exec(Command.AUTH, new TextEncoder().encode(JSON.stringify({ u, p })));
            this.role = JSON.parse(new TextDecoder().decode(res)).role;
            document.getElementById('status-text')!.textContent = i18nData[this.lang].status_on;
            document.getElementById('login-overlay')!.classList.add('hidden');
            document.getElementById('main-content')!.classList.remove('hidden');
            this.updateRoleUI(); this.refresh();
            if (this.role >= 3) { this.initTerminal(); this.loadSecurity(); }
        } catch (e: any) { alert("Auth Failed: " + e.message); }
    }

    private async loadSecurity() {
        if (this.role < 3) return;
        try {
            const res = await this.exec(Command.GET_USERS);
            const users = JSON.parse(new TextDecoder().decode(res));
            const container = document.getElementById('user-list-container')!;
            container.innerHTML = Object.keys(users).map(u => `<div class="col-md-4"><div class="card border shadow-sm rounded-3 overflow-hidden bg-body-tertiary"><div class="card-body p-4 text-center"><div class="avatar-sm mx-auto mb-3 bg-primary-subtle rounded-circle d-flex align-items-center justify-content-center" style="width:48px;height:48px"><i class="bi bi-person-fill text-primary fs-4"></i></div><h6 class="fw-bold mb-1">${u}</h6><p class="text-muted x-small mb-3">Level: ${users[u][1]}</p><button class="btn btn-sm btn-outline-primary w-100 rounded-pill" onclick="window.app.updateUser('${u}', ${users[u][1]})">${this.lang==='zh'?'修改密码':'Reset'}</button></div></div></div>`).join('');
        } catch {}
    }

    private updateRoleUI() {
        const b = document.getElementById('role-badge')!; b.classList.remove('hidden');
        const r = ['None', 'Guest', 'User', 'Admin']; b.textContent = r[this.role];
        b.className = `badge rounded-pill bg-${['secondary', 'info', 'warning', 'danger'][this.role]}`;
        if (this.role >= 3) { document.getElementById('terminal-nav')!.classList.remove('hidden'); document.getElementById('security-nav')!.classList.remove('hidden'); }
    }

    private initTabs() {
        document.querySelectorAll('.nav-link-custom').forEach(btn => {
            btn.addEventListener('click', async () => {
                const targetTab = btn.getAttribute('data-tab');
                if (document.getElementById('tab-terminal')?.classList.contains('active') && targetTab !== 'tab-terminal') await this.stopShell();
                document.querySelectorAll('.nav-link-custom').forEach(b => b.classList.remove('active'));
                document.querySelectorAll('.tab-pane-custom').forEach(p => p.classList.remove('active'));
                btn.classList.add('active'); document.getElementById(targetTab!)?.classList.add('active');
                if (targetTab === 'tab-terminal' && this.role >= 3) await this.startShell();
                if (targetTab === 'tab-security') await this.loadSecurity();
            });
        });
    }

    private initTheme() {
        const setTheme = (t: string) => {
            const dark = t === 'auto' ? window.matchMedia('(prefers-color-scheme: dark)').matches : t === 'dark';
            document.documentElement.setAttribute('data-bs-theme', dark ? 'dark' : 'light');
            document.querySelectorAll('#theme-group button').forEach(b => b.classList.toggle('text-primary', b.id === `btn-theme-${t}`));
            if (this.role >= 3 && document.getElementById('tab-security')?.classList.contains('active')) this.loadSecurity();
        };
        document.getElementById('btn-theme-light')?.addEventListener('click', () => setTheme('light'));
        document.getElementById('btn-theme-dark')?.addEventListener('click', () => setTheme('dark'));
        document.getElementById('btn-theme-auto')?.addEventListener('click', () => setTheme('auto'));
        setTheme('auto');
    }

    private initI18n() {
        const s = document.getElementById('lang-select') as HTMLSelectElement;
        s?.addEventListener('change', () => { this.lang = s.value as any; this.updateI18nUI(); });
        this.updateI18nUI();
    }

    private updateI18nUI() {
        const t = i18nData[this.lang];
        const set = (id: string, val: string) => { const el = document.getElementById(id); if(el) el.textContent = val; };
        set('ui-btn-connect', t.connect); set('ui-nav-files', t.files); set('ui-nav-logs', t.logs);
        set('ui-nav-terminal', t.terminal); set('ui-nav-security', t.security); set('ui-btn-upload', t.upload);
        set('ui-logs-header', t.logs); set('btn-get-log', t.export); set('disk-label', t.storage);
        const lh4 = document.querySelector('#login-overlay h4'); if (lh4) lh4.textContent = t.login_title;
        const st = document.getElementById('status-text'); if (st) st.textContent = !this.device ? t.status_off : (this.role > 0 ? t.status_on : t.status_auth);
        const head = document.querySelector('.explorer-table thead tr');
        if(head) head.innerHTML = `<th class="ps-4">${t.th_name}</th><th>${t.th_date}</th><th>${t.th_type}</th><th>${t.th_size}</th><th class="text-end pe-4">${t.th_action}</th>`;
        if(this.lastFiles.length > 0) this.renderFiles(this.lastFiles);
    }

    private initDragDrop() {
        const zone = document.getElementById('drop-zone')!;
        const overlay = document.getElementById('drop-overlay')!;
        zone.addEventListener('dragover', (e) => { e.preventDefault(); overlay.classList.remove('hidden'); });
        zone.addEventListener('dragleave', () => overlay.classList.add('hidden'));
        zone.addEventListener('drop', async (e) => {
            e.preventDefault(); overlay.classList.add('hidden');
            const items = e.dataTransfer?.items; if (!items) return;
            const toUp: {path: string, file: File}[] = [];
            const trv = async (entry: any, p: string = "") => {
                if (entry.isFile) { const f = await new Promise<File>(r => entry.file(r)); toUp.push({ path: p + f.name, file: f }); }
                else if (entry.isDirectory) {
                    const rd = entry.createReader(); const ents = await new Promise<any[]>(r => rd.readEntries(r));
                    for (const ent of ents) await trv(ent, p + entry.name + "/");
                }
            };
            for (let i = 0; i < items.length; i++) { const ent = items[i].webkitGetAsEntry(); if (ent) await trv(ent); }
            if (toUp.length > 0 && confirm(`Upload ${toUp.length} files?`)) {
                this.showProgress("Uploading...");
                for (let i = 0; i < toUp.length; i++) {
                    this.updateProgress(i, toUp.length, `Uploading... (${i+1}/${toUp.length})`);
                    await this.doUpload(toUp[i].file, this.currentPath ? `${this.currentPath}/${toUp[i].path}` : toUp[i].path);
                }
                this.hideProgress(); this.refresh();
            }
        });
    }

    private async handleUpload(e: any) {
        const files = e.target.files; if (!files || !files.length) return;
        if (confirm(`Upload ${files.length} files?`)) {
            this.showProgress("Uploading...");
            for (let i = 0; i < files.length; i++) {
                this.updateProgress(i, files.length, `Uploading: ${files[i].name}`);
                const path = this.currentPath ? `${this.currentPath}/${files[i].name}` : files[i].name;
                await this.doUpload(files[i], path);
            }
            this.hideProgress(); this.refresh();
        }
    }

    public async doUpload(file: File, remotePath: string) {
        this.logUI(`Uploading: ${remotePath}`);
        try {
            await this.exec(Command.OPEN_WRITE, new TextEncoder().encode(remotePath));
            let offset = 0; const CHUNK = 64 * 1024;
            while (offset < file.size) {
                const end = Math.min(CHUNK, file.size - offset);
                await this.exec(Command.WRITE_CHUNK, new Uint8Array(await file.slice(offset, offset + end).arrayBuffer()));
                offset += end; await new Promise(r => setTimeout(r, 0));
            }
            await this.exec(Command.CLOSE_WRITE);
        } catch (e: any) { this.logUI(`Failed: ${e.message}`); }
    }

    private async downloadStream(startCmd: Command, arg: Uint8Array, filename: string) {
        this.showProgress("Preparing Download...");
        try {
            const sizeBytes = await this.exec(startCmd, arg);
            const totalSize = parseInt(new TextDecoder().decode(sizeBytes));
            const chunks: any[] = []; let received = 0;
            while (received < totalSize) {
                const needed = Math.min(128 * 1024, totalSize - received);
                const req = new Uint8Array(4); new DataView(req.buffer).setUint32(0, needed, true);
                const data = await this.exec(Command.READ_CHUNK, req); chunks.push(data);
                received += data.length;
                this.updateProgress(received, totalSize, `Downloading: ${this.fmtSize(received)} / ${this.fmtSize(totalSize)}`);
                await new Promise(r => setTimeout(r, 0));
            }
            await this.exec(Command.CLOSE_READ);
            const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(chunks as any[]));
            a.download = filename; a.click();
        } catch (e: any) { this.logUI("Error: " + e.message); }
        finally { this.hideProgress(); }
    }

    public async downloadLog() {
        const date = new Date().toISOString().split('T')[0];
        await this.downloadStream(Command.OPEN_LOG, new Uint8Array(0), `audit_${date}.log`);
    }

    private showProgress(title: string) {
        const t = document.getElementById('progress-title'); if(t) t.textContent = title;
        this.updateProgress(0, 100, ""); this.progressModal?.show();
    }
    private updateProgress(val: number, max: number, detail: string) {
        const pct = Math.round((val / max) * 100);
        const bar = document.getElementById('op-progress-bar'); if(bar) bar.style.width = `${pct}%`;
        const det = document.getElementById('progress-detail'); if(det) det.textContent = detail || `Done ${pct}%`;
    }
    private hideProgress() { setTimeout(() => this.progressModal?.hide(), 300); }

    async initTerminal() {
        this.term = new Terminal({ cursorBlink: true, fontSize: 13, theme: { background: '#000', foreground: '#0f8' }, convertEol: true });
        this.fitAddon = new FitAddon(); this.term.loadAddon(this.fitAddon);
        this.term.open(document.getElementById('terminal-container')!);
        this.fitAddon.fit();
        this.term.onData(d => { if (this.shellInterval) this.exec(Command.SHELL_INPUT, new TextEncoder().encode(d)); });
    }

    async startShell() {
        await this.exec(Command.SHELL_START); this.term?.clear(); this.term?.focus();
        setTimeout(() => this.fitAddon?.fit(), 100);
        this.shellInterval = setInterval(async () => {
            try { const d = await this.exec(Command.SHELL_POLL); if (d.length > 0) this.term?.write(new TextDecoder().decode(d)); }
            catch { clearInterval(this.shellInterval); }
        }, 100);
    }

    async stopShell() { if (this.shellInterval) { await this.exec(Command.SHELL_STOP); clearInterval(this.shellInterval); this.shellInterval = null; } }

    private logUI(msg: string) {
        const div = document.createElement('div'); div.textContent = `[${new Date().toLocaleTimeString()}] ${msg}`;
        const logs = document.getElementById('logs'); if (logs) { logs.appendChild(div); logs.scrollTop = 99999; }
    }

    private fmtSize(b: number) { return b < 1024 ? b + ' B' : b < 1024**2 ? (b/1024).toFixed(1) + ' KB' : (b/1024**2).toFixed(1) + ' MB'; }
    private getIcon(name: string) {
        const ext = name.split('.').pop()?.toLowerCase();
        if(['jpg','png','gif'].includes(ext!)) return 'file-earmark-image';
        if(['zip','7z'].includes(ext!)) return 'file-earmark-zip';
        return 'file-earmark';
    }
}

const app = new StealthVault(); (window as any).app = app;
(window as any).downloadFile = (n: string) => app.downloadFile(n);
(window as any).renameFile = (n: string) => app.renameFile(n);
(window as any).deleteItem = (n: string) => app.deleteItem(n);
(window as any).enterDir = (n: string) => app.enterDir(n);
(window as any).goUp = (_i: number) => app.goBack();