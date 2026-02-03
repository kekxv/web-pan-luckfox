import os
import struct
import threading
import time
import subprocess
import json
import shutil
import select

# --- 配置参数 ---
INSTALL_DIR = "/root/luckfox-pan"
CONFIGFS_ROOT = "/sys/kernel/config/usb_gadget"
GADGET_NAME = "vault"
GADGET_DIR = os.path.join(CONFIGFS_ROOT, GADGET_NAME)
WEBUSB_MNT = "/dev/ffs_webusb"
ADB_MNT = "/dev/usb-ffs/adb"
EP0, EP_IN, EP_OUT = f"{WEBUSB_MNT}/ep0", f"{WEBUSB_MNT}/ep1", f"{WEBUSB_MNT}/ep2"
LOG_PATH = "/root/audit.log"
CONFIG_FILE = os.path.join(INSTALL_DIR, "config.json")

ROLE_NONE, ROLE_READ, ROLE_WRITE, ROLE_ADMIN = 0, 1, 2, 3
PERMISSIONS = {
    0x02: ROLE_READ, 0x03: ROLE_READ, 0x06: ROLE_READ, 0x20: ROLE_READ, 0x21: ROLE_READ, 0x22: ROLE_READ,
    0x04: ROLE_WRITE, 0x05: ROLE_WRITE, 0x07: ROLE_WRITE, 0x10: ROLE_WRITE, 0x11: ROLE_WRITE, 0x12: ROLE_WRITE, 0x09: ROLE_WRITE,
    0x08: ROLE_ADMIN, 0x30: ROLE_ADMIN, 0x31: ROLE_ADMIN, 0x32: ROLE_ADMIN, 0x33: ROLE_ADMIN,
    0x40: ROLE_ADMIN, 0x41: ROLE_ADMIN, 0x42: ROLE_ADMIN
}

try:
    import pty
    HAS_PTY = True
except ImportError:
    HAS_PTY = False

class ShellSession:
    def __init__(self):
        self.process, self.master_fd, self.output_buffer, self.lock, self.running = None, None, b"", threading.Lock(), False
    def start(self):
        if self.running: return
        self.running = True
        try:
            self.master_fd, slave_fd = pty.openpty()
            self.process = subprocess.Popen(["/bin/sh"], stdin=slave_fd, stdout=slave_fd, stderr=slave_fd, preexec_fn=os.setsid)
            os.close(slave_fd)
            threading.Thread(target=self._pty_reader_thread, daemon=True).start()
        except:
            self.process = subprocess.Popen(["/bin/sh", "-i"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, bufsize=0, preexec_fn=os.setsid)
            threading.Thread(target=self._pipe_reader_thread, daemon=True).start()
    def _pty_reader_thread(self):
        while self.running:
            try:
                r, _, _ = select.select([self.master_fd], [], [], 0.1)
                if r:
                    chunk = os.read(self.master_fd, 1024)
                    if chunk:
                        with self.lock: self.output_buffer += chunk
                    else: break
            except: break
        self.running = False
    def _pipe_reader_thread(self):
        while self.running and self.process.poll() is None:
            try:
                r, _, _ = select.select([self.process.stdout], [], [], 0.1)
                if r:
                    chunk = os.read(self.process.stdout.fileno(), 1024)
                    if chunk:
                        with self.lock: self.output_buffer += chunk
                    else: break
            except: break
        self.running = False
    def write(self, data):
        if not self.running: return
        if data == b'\x03': 
            try: os.killpg(os.getpgid(self.process.pid), 2)
            except: pass
            return
        if self.master_fd:
            try: os.write(self.master_fd, data)
            except: pass
        elif self.process:
            with self.lock: self.output_buffer += data
            if data == b'\r': data = b'\n'
            try: self.process.stdin.write(data); self.process.stdin.flush()
            except: pass
    def read(self):
        with self.lock: res, self.output_buffer = self.output_buffer, b""
        return res
    def stop(self):
        self.running = False
        if self.master_fd: os.close(self.master_fd); self.master_fd = None
        if self.process: self.process.terminate(); self.process = None

class HardwareLayer:
    @staticmethod
    def run_shell(cmd): subprocess.run(cmd, shell=True, stderr=subprocess.DEVNULL)
    
    @staticmethod
    def cleanup_all():
        if not os.path.exists(CONFIGFS_ROOT):
            HardwareLayer.run_shell("mkdir -p /sys/kernel/config")
            HardwareLayer.run_shell("mount -t configfs none /sys/kernel/config")
            time.sleep(0.5)
        if not os.path.exists(CONFIGFS_ROOT): return
        for g in os.listdir(CONFIGFS_ROOT):
            g_path = os.path.join(CONFIGFS_ROOT, g)
            if os.path.isdir(g_path):
                HardwareLayer.run_shell(f"echo '' > {g_path}/UDC")
                HardwareLayer.run_shell(f"rm -f {g_path}/configs/*/*/f*")
                HardwareLayer.run_shell(f"rm -f {g_path}/os_desc/c.1")
                HardwareLayer.run_shell(f"find {g_path} -depth -type d -exec rmdir {{}} \; 2>/dev/null")

    @staticmethod
    def init_usb():
        print("[System] Reinitializing USB Hardware...")
        HardwareLayer.run_shell("killall -9 adbd")
        HardwareLayer.cleanup_all()
        time.sleep(0.5)
        
        # 确保关键内核模块已加载
        HardwareLayer.run_shell("modprobe libcomposite")
        HardwareLayer.run_shell("modprobe usb_f_fs")

        if os.path.exists(GADGET_DIR): HardwareLayer.run_shell(f"rm -rf {GADGET_DIR}")
        os.makedirs(GADGET_DIR, exist_ok=True)
        with open(f"{GADGET_DIR}/idVendor", "w") as f: f.write("0x2207")
        with open(f"{GADGET_DIR}/idProduct", "w") as f: f.write("0x0019")
        
        s_dir = f"{GADGET_DIR}/strings/0x409"; os.makedirs(s_dir, exist_ok=True)
        with open(f"{s_dir}/manufacturer", "w") as f: f.write("Luckfox")
        with open(f"{s_dir}/product", "w") as f: f.write("Stealth Vault Pro")
        
        c_dir = f"{GADGET_DIR}/configs/c.1"; os.makedirs(f"{c_dir}/strings/0x409", exist_ok=True)
        with open(f"{c_dir}/strings/0x409/configuration", "w") as f: f.write("Conf 1")
        
        f_dir = f"{GADGET_DIR}/functions/ffs.webusb"; os.makedirs(f_dir, exist_ok=True)
        l_path = f"{c_dir}/f1"
        if os.path.exists(l_path): os.remove(l_path)
        os.symlink(f_dir, l_path)
        
        try:
            with open(f"{GADGET_DIR}/os_desc/use", "w") as f: f.write("1")
            with open(f"{GADGET_DIR}/os_desc/b_vendor_code", "w") as f: f.write("0xcd")
            with open(f"{GADGET_DIR}/os_desc/qw_sign", "w") as f: f.write("MSFT100")
            os.symlink(c_dir, f"{GADGET_DIR}/os_desc/c.1")
        except: pass

        # 挂载 FunctionFS
        os.makedirs(WEBUSB_MNT, exist_ok=True)
        HardwareLayer.run_shell(f"umount -f {WEBUSB_MNT}")
        HardwareLayer.run_shell(f"mount -t functionfs webusb {WEBUSB_MNT}")
        
        # [关键修复] 等待 ep0 节点出现
        print("[System] Waiting for ep0...")
        for _ in range(30):
            if os.path.exists(EP0): break
            time.sleep(0.1)
        
        if not os.path.exists(EP0):
            raise FileNotFoundError(f"FunctionFS mounted but {EP0} not found.")

        fd_ep0 = os.open(EP0, os.O_RDWR)
        # WebUSB: Intf 0, SubClass 0x55, EP 1
        itf = struct.pack("<BBBBBBBBB", 9, 4, 0, 0, 2, 0xff, 0x55, 0x03, 0)
        ein = struct.pack("<BBBBHB", 7, 5, 0x81, 2, 512, 0)
        eout = struct.pack("<BBBBHB", 7, 5, 0x01, 2, 512, 0)
        # Header: Magic=1, Len=62, FS=3, HS=3
        os.write(fd_ep0, struct.pack("<IIII", 1, 62, 3, 3) + (itf + ein + eout) * 2)
        os.write(fd_ep0, struct.pack("<IIII", 2, 16, 0, 0)) # Strings
        
        time.sleep(0.5)
        udc = subprocess.getoutput("ls /sys/class/udc | head -n 1")
        with open(f"{GADGET_DIR}/UDC", "w") as f: f.write(udc)
        print(f"[System] Gadget bound to {udc}")
        return fd_ep0

class BufferedUSBReader:
    def __init__(self, fd): self.fd, self.buffer = fd, bytearray()
    def read_exact(self, n):
        while len(self.buffer) < n:
            chunk = os.read(self.fd, 64*1024)
            if not chunk: time.sleep(0.01); continue
            self.buffer.extend(chunk)
        res = self.buffer[:n]; self.buffer = self.buffer[n:]
        return bytes(res)

class VaultDaemon:
    def __init__(self):
        self.config = {"storage_path": "/root/vault", "users": {"admin": ["admin123", ROLE_ADMIN]}}
        self.load_config()
        if not os.path.exists(self.config["storage_path"]): os.makedirs(self.config["storage_path"])
        self.open_files, self.current_role, self.shell = {}, ROLE_NONE, ShellSession()
    def load_config(self):
        try:
            if os.path.exists(CONFIG_FILE):
                with open(CONFIG_FILE, "r") as f: self.config = json.load(f)
        except: pass
    def save_config(self):
        with open(CONFIG_FILE, "w") as f: json.dump(self.config, f)
    def send_packet(self, fd_in, status, data): os.write(fd_in, struct.pack("<BI", status, len(data)) + data)
    def loop(self):
        while not os.path.exists(EP_OUT): time.sleep(0.1)
        fd_out, fd_in = os.open(EP_OUT, os.O_RDONLY), os.open(EP_IN, os.O_WRONLY)
        reader = BufferedUSBReader(fd_out)
        print("[Service] Configurable Mode Ready.")
        while True:
            try:
                header = reader.read_exact(5)
                cmd, length = struct.unpack("<BI", header)
                payload = reader.read_exact(length) if length > 0 else b""
                if cmd == 0x01: # AUTH
                    try:
                        creds = json.loads(payload.decode())
                        u, p = creds['u'], creds['p']
                        if u in self.config["users"] and self.config["users"][u][0] == p:
                            self.current_role = self.config["users"][u][1]
                            self.send_packet(fd_in, 0, json.dumps({"role": self.current_role}).encode())
                        else: self.send_packet(fd_in, 1, b"Fail")
                    except: self.send_packet(fd_in, 1, b"Error")
                    continue
                if self.current_role < PERMISSIONS.get(cmd, ROLE_ADMIN): self.send_packet(fd_in, 3, b"Denied"); continue
                st_path = self.config["storage_path"]
                if cmd == 0x02: # LIST
                    rel = payload.decode().strip('/')
                    curr = os.path.join(st_path, rel)
                    files = [{"n":f,"s":os.stat(os.path.join(curr,f)).st_size,"t":int(os.stat(os.path.join(curr,f)).st_mtime),"d":os.path.isdir(os.path.join(curr,f))} for f in os.listdir(curr)] if os.path.exists(curr) else []
                    self.send_packet(fd_in, 0, json.dumps(files).encode())
                elif cmd == 0x06: # INFO
                    t, u, f = shutil.disk_usage(st_path)
                    self.send_packet(fd_in, 0, json.dumps({"total": str(t), "free": str(f), "path": st_path}).encode())
                elif cmd == 0x05: # DELETE
                    p = os.path.join(st_path, payload.decode().strip('/'))
                    if os.path.isdir(p): shutil.rmtree(p)
                    elif os.path.exists(p): os.remove(p)
                    self.send_packet(fd_in, 0, b"")
                elif cmd == 0x40: # GET_USERS
                    self.send_packet(fd_in, 0, json.dumps(self.config["users"]).encode())
                elif cmd == 0x41: # UPDATE_USER
                    m = json.loads(payload.decode())
                    self.config["users"][m['u']] = [m['p'], m['r']]
                    self.save_config(); self.send_packet(fd_in, 0, b"")
                elif cmd == 0x42: # UPDATE_CONFIG
                    new_path = payload.decode().strip()
                    if not os.path.exists(new_path): os.makedirs(new_path, exist_ok=True)
                    self.config["storage_path"] = new_path
                    self.save_config(); self.send_packet(fd_in, 0, b"")
                elif cmd == 0x09: # MKDIR
                    os.makedirs(os.path.join(st_path, payload.decode().strip('/')), exist_ok=True); self.send_packet(fd_in, 0, b"")
                elif cmd == 0x10:
                    p = os.path.join(st_path, payload.decode().strip('/'))
                    os.makedirs(os.path.dirname(p), exist_ok=True)
                    if 'write' in self.open_files: self.open_files['write'].close()
                    self.open_files['write'] = open(p, "wb"); self.send_packet(fd_in, 0, b"")
                elif cmd == 0x11: self.open_files['write'].write(payload); self.send_packet(fd_in, 0, b"")
                elif cmd == 0x12: self.open_files['write'].close(); del self.open_files['write']; self.send_packet(fd_in, 0, b"")
                elif cmd == 0x20:
                    p = os.path.join(st_path, payload.decode().strip('/'))
                    if 'read' in self.open_files: self.open_files['read'].close()
                    if os.path.exists(p):
                        self.open_files['read'] = open(p, "rb"); self.send_packet(fd_in, 0, str(os.path.getsize(p)).encode())
                    else: self.send_packet(fd_in, 1, b"")
                elif cmd == 0x21:
                    sz = struct.unpack("<I", payload)[0]; self.send_packet(fd_in, 0, self.open_files['read'].read(sz))
                elif cmd == 0x22:
                    if 'read' in self.open_files: self.open_files['read'].close(); del self.open_files['read']
                    self.send_packet(fd_in, 0, b"")
                elif cmd == 0x30: self.shell.start(); self.send_packet(fd_in, 0, b"Started\n")
                elif cmd == 0x31: self.shell.write(payload); self.send_packet(fd_in, 0, b"")
                elif cmd == 0x32: self.send_packet(fd_in, 0, self.shell.read())
                elif cmd == 0x33: self.shell.stop(); self.send_packet(fd_in, 0, b"Stopped")
            except Exception as e: print(f"[Loop] {e}"); time.sleep(1)
    def start(self):
        try:
            ep0 = HardwareLayer.init_usb()
            threading.Thread(target=self.loop, daemon=True).start()
            while True: os.read(ep0, 16)
        except Exception as e: print(f"[Fatal] {e}")

if __name__ == "__main__": VaultDaemon().start()