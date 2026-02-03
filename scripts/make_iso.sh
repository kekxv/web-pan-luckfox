#!/bin/sh

# Create a small ISO image for the Luckfox Vault CD-ROM interface
ISO_DIR="./iso_content"
ISO_OUT="./iso/vault_boot.iso"

mkdir -p "$ISO_DIR"

# Create index.html (Simple redirect or instructions)
cat <<EOF > "$ISO_DIR/index.html"
<!DOCTYPE html>
<html>
<head>
    <title>Luckfox Secure Vault</title>
    <style>
        body { font-family: sans-serif; text-align: center; padding: 50px; }
        .btn { padding: 10px 20px; background: #007bff; color: white; text-decoration: none; border-radius: 5px; }
    </style>
</head>
<body>
    <h1>Luckfox Secure WebUSB Vault</h1>
    <p>Please visit the management console to access your files:</p>
    <p><a href="https://luckfox-vault.github.io/" class="btn">Open Web Console</a></p>
    <br>
    <p><small>Note: WebUSB requires a modern browser (Chrome/Edge).</small></p>
</body>
</html>
EOF

# Create README.txt
cat <<EOF > "$ISO_DIR/README.txt"
Luckfox Secure WebUSB Vault
===========================

This device does not appear as a standard USB drive for security reasons.
To access your files, please open 'index.html' in a Chrome or Edge browser.

Alternatively, visit: https://luckfox-vault.github.io/
EOF

# Generate ISO
# Note: genisoimage is commonly available in Buildroot
if command -v genisoimage >/dev/null 2>&1; then
    genisoimage -o "$ISO_OUT" -V "LuckfoxVault" -R -J "$ISO_DIR"
elif command -v mkisofs >/dev/null 2>&1; then
    mkisofs -o "$ISO_OUT" -V "LuckfoxVault" -R -J "$ISO_DIR"
else
    echo "Error: genisoimage or mkisofs not found. Cannot create ISO."
    exit 1
fi

echo "ISO created at $ISO_OUT"
