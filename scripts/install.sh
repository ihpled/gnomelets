#!/bin/bash

# Configuration
UUID="gnomelets@mcast.gnomext.com"
INSTALL_DIR="$HOME/.local/share/gnome-shell/extensions/$UUID"
SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"
SRC_DIR="$PROJECT_ROOT/src"

FILES_TO_INSTALL="extension.js prefs.js metadata.json schemas gnomelets.gresource manager.js gnomelet.js indicator.js utils.js snow.js christmasProps.js santaAI.js climbController.js"
ZIP_MODE=false

# Check for --zip argument
if [[ "$1" == "--zip" ]]; then
    ZIP_MODE=true
fi

echo "🚧 Building and Installing Gnomelets Extension..."

# 1. Compile Schemas
echo "⚙️ Compiling schemas..."
glib-compile-schemas "$SRC_DIR/schemas/" || exit 1

# 2. Compile GResources
echo "📦 Compiling GResources..."
glib-compile-resources --sourcedir="$SRC_DIR" --target="$SRC_DIR/gnomelets.gresource" "$SRC_DIR/gnomelets.gresource.xml" || exit 1

# Move to source directory to simplify file operations
cd "$SRC_DIR" || exit

if [ "$ZIP_MODE" = true ]; then
    # Create temp directory
    mkdir -p "$PROJECT_ROOT/temp"
    ZIP_FILE="$PROJECT_ROOT/temp/${UUID}.zip"

    # Create zip archive
    echo "🤐 Creating zip package: $ZIP_FILE"
    rm -f "$ZIP_FILE"
    zip -r "$ZIP_FILE" $FILES_TO_INSTALL -x "schemas/gschemas.compiled"

    echo "✅ Package created successfully!"
else
    # 3. Create directory if it doesn't exist
    if [ ! -d "$INSTALL_DIR" ]; then
        echo "📂 Creating install directory: $INSTALL_DIR"
        mkdir -p "$INSTALL_DIR"
    fi

    # 4. Clean legacy loose built-in assets (preserves custom user characters in $INSTALL_DIR/images/)
    rm -rf "$INSTALL_DIR/assets"
    if [ -d "$INSTALL_DIR/images" ]; then
        rm -f "$INSTALL_DIR/images/icon.png"
        for char_dir in images/*/; do
            char_name="$(basename "$char_dir")"
            if [ -d "$INSTALL_DIR/images/$char_name" ]; then
                rm -rf "$INSTALL_DIR/images/$char_name"
            fi
        done
        rmdir "$INSTALL_DIR/images" 2>/dev/null || true
    fi

    # 5. Copy files
    echo "📦 Copying files to $INSTALL_DIR..."
    cp -r $FILES_TO_INSTALL "$INSTALL_DIR"

    # 4. Remove any pending online update that would overwrite this local build on next login
    PENDING_UPDATE_DIR="$HOME/.local/share/gnome-shell/extension-updates/$UUID"
    if [ -d "$PENDING_UPDATE_DIR" ]; then
        echo "🧹 Removing pending online update at $PENDING_UPDATE_DIR..."
        rm -rf "$PENDING_UPDATE_DIR"
    fi

    # 5. Success message
    echo "✅ Installation complete!"
    echo "🔄 Please restart GNOME Shell (Alt+F2, then 'r' on X11, or Log Out/In on Wayland) to see changes."
fi
