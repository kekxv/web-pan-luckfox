#!/bin/sh

PAYLOAD_DIR="dist_payload"
mkdir -p $PAYLOAD_DIR/device
mkdir -p $PAYLOAD_DIR/scripts
cp device/usb_daemon.py $PAYLOAD_DIR/device/
cp scripts/S99vault $PAYLOAD_DIR/scripts/
tar -czf payload.tar.gz -C $PAYLOAD_DIR .

cat << 'EOF' > installer.sh
#!/bin/sh
# Luckfox StealthVault Pro Self-Extracting Installer

# [关键修复] 在切换目录前锁定脚本的绝对路径
SCRIPT_PATH=$(readlink -f "$0" 2>/dev/null || echo "$(pwd)/$0")
INSTALL_DIR="/root/luckfox-pan"
INIT_PATH="/etc/init.d/S99vault"
DRY_RUN=0
UNINSTALL=0

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
PURPLE='\033[0;35m'
CYAN='\033[0;36m'
NC='\033[0m'

color_print() { printf "${1}%s${NC}\n" "$2"; }

for arg in "$@"; do
    case "$arg" in
        --try|-t) DRY_RUN=1; color_print "${YELLOW}" "[INFO] 模拟运行模式已激活。" ;;
        --uninstall|-u) UNINSTALL=1;;
    esac
done

printf "${CYAN}------------------------------------------${NC}\n"
printf "${CYAN}   StealthVault Pro Management Tool       ${NC}\n"
printf "${CYAN}------------------------------------------${NC}\n"

if [ "$UNINSTALL" -eq 1 ]; then
    color_print "${PURPLE}" "正在执行卸载流程..."
    if [ -f "$INIT_PATH" ]; then
        "$INIT_PATH" stop 2>/dev/null
        rm -f "$INIT_PATH"
        printf "  ${GREEN}✓${NC} 服务已停止并移除。\n"
    fi
    if [ -f /etc/init.d/disabled_S50usbdevice ]; then
        mv /etc/init.d/disabled_S50usbdevice /etc/init.d/S50usbdevice
        printf "  ${GREEN}✓${NC} 已恢复 S50usbdevice\n"
    fi
    if [ -f /etc/init.d/disabled_S90usb0config ]; then
        mv /etc/init.d/disabled_S90usb0config /etc/init.d/S90usb0config
        printf "  ${GREEN}✓${NC} 已恢复 S90usb0config\n"
    fi
    if [ -f /usr/bin/adbd ]; then
        chmod +x /usr/bin/adbd
        printf "  ${GREEN}✓${NC} 已恢复 adbd 执行权限\n"
    fi
    rm -rf "$INSTALL_DIR"
    printf "  ${GREEN}✓${NC} 程序文件已清理。\n"
    printf "${YELLOW}是否要删除存储的文件目录 (/root/vault)? [y/N]: ${NC}"
    read DEL_DATA
    if [ "$DEL_DATA" = "y" ] || [ "$DEL_DATA" = "Y" ]; then
        rm -rf /root/vault
        printf "  ${GREEN}✓${NC} 存储目录已彻底清理。\n"
    fi
    color_print "${GREEN}" "卸载完成！系统已恢复原始状态，重启后生效。"
    exit 0
fi

if [ "$DRY_RUN" -eq 0 ]; then
    color_print "${BLUE}" "[Step 1] 配置管理员凭据"
    printf "  设置管理员账号 [${GREEN}admin${NC}]: "
    read ADMIN_USER
    if [ -z "$ADMIN_USER" ]; then ADMIN_USER="admin"; fi
    
    printf "  设置管理员密码 [不可见]: "
    stty -echo 2>/dev/null
    read ADMIN_PASS
    stty echo 2>/dev/null
    printf "\n"
    if [ -z "$ADMIN_PASS" ]; then ADMIN_PASS="admin123"; fi

    printf "  设置文件存储路径 [${GREEN}/root/vault${NC}]: "
    read STORAGE_PATH
    if [ -z "$STORAGE_PATH" ]; then STORAGE_PATH="/root/vault"; fi

    mkdir -p "$INSTALL_DIR"
    mkdir -p "$STORAGE_PATH"
    
    color_print "${BLUE}" "[Step 2] 提取组件..."
    # 使用锁定的 SCRIPT_PATH 确保在任何目录下都能读取自身数据
    PAYLOAD_LINE=$(grep -a -n "^__PAYLOAD_BELOW__" "$SCRIPT_PATH" | head -n 1 | cut -d: -f1)
    tail -n +$((PAYLOAD_LINE + 1)) "$SCRIPT_PATH" | gzip -d | tar -x -C "$INSTALL_DIR"
    printf "  ${GREEN}✓${NC} 文件已成功释放到 $INSTALL_DIR\n"

    color_print "${BLUE}" "[Step 3] 初始化系统配置..."
    echo "{\"storage_path\": \"$STORAGE_PATH\", \"users\": {\"$ADMIN_USER\": [\"$ADMIN_PASS\", 3], \"user\": [\"user123\", 2], \"guest\": [\"guest123\", 1]}}" > "$INSTALL_DIR/config.json"
    printf "  ${GREEN}✓${NC} 配置文件已生成。\n"
    
    color_print "${BLUE}" "[Step 4] 配置系统服务..."
    cp "$INSTALL_DIR/scripts/S99vault" "$INIT_PATH"
    chmod +x "$INIT_PATH"
    [ -f /etc/init.d/S50usbdevice ] && mv /etc/init.d/S50usbdevice /etc/init.d/disabled_S50usbdevice 2>/dev/null
    [ -f /etc/init.d/S90usb0config ] && mv /etc/init.d/S90usb0config /etc/init.d/disabled_S90usb0config 2>/dev/null
    [ -f /usr/bin/adbd ] && chmod -x /usr/bin/adbd 2>/dev/null

    color_print "${BLUE}" "[Step 5] 启动服务..."
    "$INIT_PATH" stop 2>/dev/null
    "$INIT_PATH" start
    
    printf "${GREEN}------------------------------------------${NC}\n"
    color_print "${GREEN}" "安装成功！"
    printf "管理员: ${PURPLE}%s${NC} | 路径: ${PURPLE}%s${NC}\n" "$ADMIN_USER" "$STORAGE_PATH"
    printf "${GREEN}------------------------------------------${NC}\n"
else
    color_print "${YELLOW}" "[DRY-RUN] 模拟完成。正式安装请运行: ./installer.sh"
fi
exit 0
__PAYLOAD_BELOW__
EOF
cat payload.tar.gz >> installer.sh
chmod +x installer.sh
rm -rf $PAYLOAD_DIR payload.tar.gz
echo "Installer generated: installer.sh"