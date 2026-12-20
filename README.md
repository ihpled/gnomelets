# Gnomelets 🎅

Brighten up your GNOME desktop with **Gnomelets**! This extension brings small, animated 2D characters to life, letting them roam freely across your screen. They walk, jump, and even balance on top of your open windows.


Watch as they fall from the top of the screen, land on your active windows, and explore your desktop environment with charming pixel-art animations.

https://github.com/user-attachments/assets/2a6e47ec-c063-4d65-87ba-e7559144d641

## Features

*   **Custom Characters**: Easily add your own pixel-art characters.
*   **Physics-based Movement**: Gnomelets obey gravity, falling naturally and landing on solid surfaces.
*   **Window Interaction**: They detect open windows and can walk along their title bars and top edges.
*   **Pixel-Art Animations**: Smooth idle, walking, jumping, and falling animations.
*   **State Persistence**: Gnomelets remember where they were even after you restart the shell or disable/enable the extension.
*   **Multi-Monitor Support**: They can travel and spawn across all your connected screens.
*   **Smart AI Behavior**: Gnomelets employ intelligent jumping mechanics, detecting edges to perform daring leaps and predicting reachable windows to climb upwards dynamically.
*   **Top Bar Controls**: A convenient menu in the top bar lets you instantly re-spawn all gnomelets, toggle their visibility, or toggle snowfall on/off without opening settings.
*   **Interactive Drag & Drop with Momentum**: Pick up gnomelets—and Christmas trees!—with your mouse and toss them! They support physics-based throwing: release them while moving the mouse to fling them across the screen.
*   **Automatic Dock & Panel Support**: Gnomelets, mini Christmas trees, and accumulating snow automatically detect and interact with Dash to Dock (Ubuntu Dock), Dash to Panel, GNOME's built-in Window List, and other full-width bottom panels.
*   **Santa Christmas Behavior**: When Santa is active, twinkling mini Christmas trees drop onto your windows, dock, and desktop. Santas actively jump between windows and climb up or down window and monitor edges to place gifts beneath each tree!
*   **Optional Snowfall & Accumulation**: Enable lightweight GPU-accelerated falling snow that gradually builds up a soft snow layer along the top edges of windows (respecting rounded corners and moving at native refresh rate), on top of your dock, and along the bottom of the screen (hidden behind foreground maximized windows).
*   **Flexible Character Selection & Spawn Rules**: Choose between **Random** mode (with optional per-type max count, spawn rate, and priority rules) or **Per Character** mode (exact count per character).
*   **Crisp Pixel-Art Scaling**: Hardware-accelerated `St.ImageContent` rendering with selectable **Crisp (Nearest-Neighbor)** or **Smooth (Linear)** scaling filter so sprites stay razor-sharp at any size.

## Configuration

You can customize your experience via the extension settings:

*   **Selection Mode**: Choose between **Random** (pick a set of characters, an overall cap, and optional per-type **Max Count**, **Spawn Rate** (`Low`/`Medium`/`High`/`Always`), and **Priority** rules) or **Per Character** (set an exact count from 0 to 20 for each character individually).
*   **Gnomelet Characters**: Select characters (including Santa, Elf, Snowman, Rudolph, Tux, Kitten, Puppy, Squirrel, Mouse, and Bunny) or adjust per-character counts. The list automatically updates with any new folders found in the `images` directory.
*   **Gnomelet Size (px) & Scaling Filter**: Adjust the character height (32–256 px) and choose between **Crisp (Pixel Art)** nearest-neighbor scaling or **Smooth (Linear)** filtering.
*   **In Front of Maximized**: Choose whether gnomelets walk in front of your windows or behind them. Use **Partial** or **Disallow** for a "distraction-free" experience: Partial intelligently hides gnomelets only when a maximized (or full-screen) window is focused, while Disallow keeps them hidden behind maximized/full-screen windows.
*   **Dock & Panel Support**: Automatically detect and interact with Dash to Dock (Ubuntu Dock), Dash to Panel, Window List, and other full-width bottom panels (enabled by default).
*   **Allow Interaction**: Enable/disable dragging and throwing gnomelets and Christmas trees with your mouse.
*   **Jump Power**: Configure the vertical jump strength to make gnomelets hop higher or lower.
*   **Spawn Offset from Top**: Customize the vertical offset from the top of the screen where gnomelets spawn.
*   **Christmas & Santa**: Toggle Santa's gift-delivery behavior and choose how many mini Christmas trees spawn at once (1–6).
*   **Snowfall**: Independently enable falling snow, customize snowfall intensity (10–200 flakes), toggle snow accumulation on windows/dock/bottom edge, and configure maximum snow layer thickness.

## Adding Custom Characters

Want to add your own character? It's easy!

1.  Create (if it does not exist yet) and navigate to the extension's `images` folder (usually `~/.local/share/gnome-shell/extensions/gnomelets@mcast.gnomext.com/images`).
2.  Create a new folder with your character's name (e.g., `Robot`).
3.  Add your PNG animation frames using **either** layout:

    **Option A — Per-State Subdirectories (recommended for multi-frame animations, up to 32 frames per state):**
    ```text
    images/Robot/
      walk/          # Any number of PNG frames (naturally sorted: 0.png, 1.png, ..., 10.png)
      idle/          # Optional (supports multi-frame animated idle!)
      jump/          # Optional
      fall/          # Optional (falls back to jump/)
      drag/          # Optional (falls back to walk/)
      climb/         # Optional (alias: climb_up/) — enables window-edge climbing!
      climb_down/    # Optional (falls back to climb/)
      mantle/        # Optional corner-hoist frame (falls back to climb/)
      animation.json # Optional per-state { "ticksPerFrame": 3, "loop": true } overrides
    ```
    *   Adding a `climb/` (or `climb_up/`) folder automatically enables optional window-edge climbing for that character!
    *   Optional `animation.json` example:
        ```json
        {
          "walk": { "ticksPerFrame": 3 },
          "idle": { "ticksPerFrame": 8, "loop": true },
          "jump": { "ticksPerFrame": 3, "loop": false }
        }
        ```

    **Option B — Classic Flat Numbered PNGs (fully supported):**
    *   **0.png - 3.png**: Walking animation frames.
    *   **4.png**: Idle frame.
    *   **5.png**: Jumping/Falling frame.
    *   **6.png - 7.png**: (Optional) Dragging animation frames. If missing, frames `1.png` and `3.png` are used.
    *   **8.png - 9.png**: (Optional) Upward climbing frames (enables climbing).
    *   **10.png**: (Optional) Gift-placing frame (used by Santa).
    *   **11.png**: (Optional) Falling frame.
    *   **12.png - 13.png**: (Optional) Downward climbing frames.
    *   **14.png**: (Optional) Mantling / corner-hoist frame.
    *   **15.png**: (Optional) Gift-placed celebration frame (used by Santa).
    *   *(You can even mix both: add a `climb/` subfolder to an existing flat character to give it climbing!)*

4.  Reload the extension or restart GNOME Shell. Your new character will appear in the settings!

## Installation

1.  Download the extension.
2.  Install it via `gnome-extensions install` or copy the folder to `~/.local/share/gnome-shell/extensions/`.
3.  Enable it using the Extensions app or `gnome-extensions enable`.
4.  Open the settings to choose your favorite Gnomelet!

---
*Created with ❤️ for the GNOME community.*
