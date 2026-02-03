// --- Config ---
const VENDOR_ID = 0x2207;
const PRODUCT_ID = 0x0019;
// Stealth Mode uses Interface 0, EP 1
const EP_IN = 1; 
const EP_OUT = 1; 

// Commands
const CMD_AUTH = 0x01;
const CMD_LIST = 0x02;
const CMD_DOWNLOAD = 0x03;
const CMD_UPLOAD = 0x04;
const CMD_DELETE = 0x05;
const CMD_INFO = 0x06;
const CMD_RENAME = 0x07;
const CMD_OPEN_LOG = 0x08;

const CMD_OPEN_WRITE = 0x10;
const CMD_WRITE_CHUNK = 0x11;
const CMD_CLOSE_WRITE = 0x12;

const CMD_OPEN_READ = 0x20;
const CMD_READ_CHUNK = 0x21;
const CMD_CLOSE_READ = 0x22;

const CMD_SHELL_START = 0x30;
const CMD_SHELL_INPUT = 0x31;
const CMD_SHELL_POLL = 0x32;
const CMD_SHELL_STOP = 0x33;

let device;
let currentRole = 0; 
let shellInterval = null;
let term = null;

// UI Refs
const ui = {
    connectBtn: document.getElementById('btn-connect'),
    authForm: document.getElementById('auth-form'),
    loginBtn: document.getElementById('btn-login'),
    userIn: document.getElementById('username'),
    passIn: document.getElementById('password'),
    main: document.getElementById('main-content'),
    status: document.getElementById('status-text'),
    dot: document.getElementById('connection-status'),
    role: document.getElementById('role-badge'),
    
    table: document.getElementById('file-table-body'),
    diskBar: document.getElementById('disk-bar'),
    diskText: document.getElementById('disk-text'),
    uploadBtn: document.getElementById('btn-upload'),
    fileIn: document.getElementById('file-upload'),
    listBtn: document.getElementById('btn-list'),
    
    termTabBtn: document.getElementById('tab-term-btn'),
    termContainer: document.getElementById('terminal-container'),
    shellStart: document.getElementById('btn-shell-start'),
    shellStop: document.getElementById('btn-shell-stop'),
    
    logs: document.getElementById('logs'),
    getLog: document.getElementById('btn-get-log')
};

// --- Core Transfer with Mutex ---
class Mutex {
    constructor() {
        this._queue = [];
        this._locked = false;
    }

    lock() {
        return new Promise(resolve => {
            if (this._locked) {
                this._queue.push(resolve);
            } else {
                this._locked = true;
                resolve();
            }
        });
    }

    release() {
        if (this._queue.length > 0) {
            const next = this._queue.shift();
            next();
        } else {
            this._locked = false;
        }
    }
}

const usbLock = new Mutex();

async function exec(cmd, payload = new Uint8Array(0)) {
    await usbLock.lock();
    try {
        if (!device || !device.opened) throw new Error("Device disconnected");
        
        const packet = new Uint8Array(5 + payload.length);
        packet[0] = cmd;
        new DataView(packet.buffer).setUint32(1, payload.length, true);
        packet.set(payload, 5);
        
        await device.transferOut(EP_OUT, packet);
        const res = await device.transferIn(EP_IN, 1024 * 1024);
        
        // 增加对响应长度的检查
        if (res.data.byteLength < 5) {
            // 可能是空包或者 ZLP，视为空响应
            return new Uint8Array(0);
        }

        const view = new DataView(res.data.buffer);
        const status = view.getUint8(0);
        const len = view.getUint32(1, true);
        
        // 确保数据足够
        if (res.data.byteLength < 5 + len) {
            throw new Error("Incomplete packet received");
        }

        const data = new Uint8Array(res.data.buffer, 5, len);
        
        if (status === 0x01) {
            const msg = new TextDecoder().decode(data);
            // 忽略一些常见的非致命错误
            if (msg === "No log") return new Uint8Array(0); 
            throw new Error("Server Error: " + msg);
        }
        if (status === 0x03) throw new Error("Permission Denied");
        return data;
    } finally {
        usbLock.release();
    }
}

function log(msg) {
    const div = document.createElement('div');
    div.textContent = `[${new Date().toLocaleTimeString()}] ${msg}`;
    ui.logs.appendChild(div);
    ui.logs.scrollTop = ui.logs.scrollHeight;
}

function formatSize(bytes) {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

function updateUIByRole() {
    const roles = ['None', 'Guest', 'User', 'Admin'];
    ui.role.textContent = roles[currentRole];
    ui.role.className = `badge bg-${['secondary', 'info', 'warning', 'danger'][currentRole]}`;
    
    const isWrite = currentRole >= 2;
    const isAdmin = currentRole >= 3;
    
    ui.uploadBtn.style.display = isWrite ? 'block' : 'none';
    ui.termTabBtn.style.display = isAdmin ? 'block' : 'none';
    ui.getLog.style.display = isAdmin ? 'block' : 'none';
}

// --- Auth ---
ui.connectBtn.addEventListener('click', async () => {
    try {
        device = await navigator.usb.requestDevice({ filters: [{ vendorId: VENDOR_ID, productId: PRODUCT_ID }] });
        await device.open();
        if (!device.configuration) await device.selectConfiguration(1);
        
        let iface = -1;
        for (const i of device.configuration.interfaces) {
            if (i.alternates[0].interfaceSubclass === 0x55) { iface = i.interfaceNumber; break; }
        }
        await device.claimInterface(iface);
        
        ui.status.textContent = "Device Connected. Please Login.";
        ui.dot.className = "status-dot online";
        ui.connectBtn.parentElement.classList.add('hidden');
        ui.authForm.classList.remove('hidden');
    } catch (e) { alert(e.message); }
});

ui.loginBtn.addEventListener('click', async () => {
    const u = ui.userIn.value;
    const p = ui.passIn.value;
    try {
        const creds = JSON.stringify({u, p});
        const res = await exec(CMD_AUTH, new TextEncoder().encode(creds));
        const authData = JSON.parse(new TextDecoder().decode(res));
        
        currentRole = authData.role;
        updateUIByRole();
        
        ui.loginBtn.closest('.card').classList.add('hidden');
        ui.main.classList.remove('hidden');
        refreshList();
        
        if (currentRole >= 3) initTerminal();
    } catch (e) { alert("Login Failed: " + e.message); }
});

// --- Files ---
async function refreshList() {
    try {
        // 使用互斥锁保证 LIST 和 INFO 不会交叉
        const listData = await exec(CMD_LIST);
        const infoData = await exec(CMD_INFO);
        
        const list = JSON.parse(new TextDecoder().decode(listData));
        const info = JSON.parse(new TextDecoder().decode(infoData));
        
        // Parse BigInt strings back to numbers for display
        const total = parseInt(info.total);
        const free = parseInt(info.free);
        const used = total - free;
        
        ui.diskBar.style.width = `${(used/total)*100}%`;
        ui.diskText.textContent = `${formatSize(used)} / ${formatSize(total)}`;
        
        ui.table.innerHTML = list.map(f => `
            <tr>
                <td>${f.n}</td>
                <td>${formatSize(f.s)}</td>
                <td>${new Date(f.t*1000).toLocaleString()}</td>
                <td>
                    <button class="btn btn-sm btn-outline-primary" onclick="doDownload('${f.n}')">⬇</button>
                    ${currentRole >= 2 ? `
                    <button class="btn btn-sm btn-outline-danger" onclick="doDelete('${f.n}')">✕</button>
                    ` : ''}
                </td>
            </tr>`).join('');
    } catch (e) { log(e.message); }
}

window.doDownload = async (filename) => {
    log(`Downloading ${filename}...`);
    try {
        const sizeBytes = await exec(CMD_OPEN_READ, new TextEncoder().encode(filename));
        const totalSize = parseInt(new TextDecoder().decode(sizeBytes));
        const chunks = [];
        let received = 0;
        const CHUNK = 128*1024;
        
        while(received < totalSize) {
            const needed = Math.min(CHUNK, totalSize - received);
            const req = new Uint8Array(4);
            new DataView(req.buffer).setUint32(0, needed, true);
            const data = await exec(CMD_READ_CHUNK, req);
            chunks.push(data);
            received += data.length;
            await new Promise(r => setTimeout(r, 0)); // Yield
        }
        await exec(CMD_CLOSE_READ);
        
        const blob = new Blob(chunks);
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.click();
        log("Download complete");
    } catch (e) { log(e.message); }
};

ui.uploadBtn.addEventListener('click', () => ui.fileIn.click());
ui.fileIn.addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if(!file) return;
    log(`Uploading ${file.name}...`);
    try {
        await exec(CMD_OPEN_WRITE, new TextEncoder().encode(file.name));
        let offset = 0;
        const CHUNK = 64*1024;
        while(offset < file.size) {
            const end = Math.min(offset + CHUNK, file.size);
            const chunk = new Uint8Array(await file.slice(offset, end).arrayBuffer());
            await exec(CMD_WRITE_CHUNK, chunk);
            offset = end;
            await new Promise(r => setTimeout(r, 0)); // Yield
        }
        await exec(CMD_CLOSE_WRITE);
        log("Upload success");
        refreshList();
    } catch (e) { log(e.message); }
});

window.doDelete = async (name) => {
    if(!confirm('Delete?')) return;
    try {
        await exec(CMD_DELETE, new TextEncoder().encode(name));
        refreshList();
        log("Deleted " + name);
    } catch (e) { log(e.message); }
};

// --- Terminal (Xterm.js) ---
function initTerminal() {
    if (term) return;
    term = new Terminal({
        cursorBlink: true,
        fontSize: 14,
        fontFamily: 'Consolas, monospace',
        theme: { background: '#1e1e1e', foreground: '#00ff00' },
        convertEol: true
    });
    const fitAddon = new FitAddon.FitAddon();
    term.loadAddon(fitAddon);
    term.open(ui.termContainer);
    fitAddon.fit();
    
    term.writeln('WebUSB Shell Terminal');
    term.writeln('Click "Start Shell" to begin session...');
    
    term.onData(async (data) => {
        if (shellInterval) {
            // 输入也要走互斥锁，防止和 Poll 冲突
            try { await exec(CMD_SHELL_INPUT, new TextEncoder().encode(data)); } catch(e){}
        }
    });
}

ui.shellStart.addEventListener('click', async () => {
    try {
        await exec(CMD_SHELL_START);
        term.writeln('\n--- Session Started ---\n');
        term.focus();
        
        if(shellInterval) clearInterval(shellInterval);
        shellInterval = setInterval(async () => {
            try {
                // Poll 也要走互斥锁
                const data = await exec(CMD_SHELL_POLL);
                if(data.length > 0) {
                    term.write(new TextDecoder().decode(data));
                }
            } catch(e) { 
                // Ignore transient polling errors
            }
        }, 100); 
    } catch(e) { log("Shell Start Error: " + e.message); }
});

ui.shellStop.addEventListener('click', async () => {
    try {
        await exec(CMD_SHELL_STOP);
        if(shellInterval) clearInterval(shellInterval);
        shellInterval = null;
        term.writeln('\n--- Session Stopped ---');
    } catch(e) { log(e.message); }
});

// --- Init ---
ui.listBtn.addEventListener('click', refreshList);
ui.getLog.addEventListener('click', () => window.doDownload('audit.log'));
