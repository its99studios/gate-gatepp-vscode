# GATE/GATE++
This is a VSCode plugin for [GATE](https://github.com/Blade67/GATE)/[GATE++](https://github.com/its99studios/GATEPP) integration.

![GATE/GATEPP extension logo.](/images/logo.png)

GATE is a GDScript superset for the Godot Engine that adds extra features while compiling down to plain GDScript.

GATE++ is a superset of GATE, which is a superset of GDScript for Godot. GATE++ transpiles .gatepp files into GATE-compatible .gate files, so GATE is needed for GATE++ to work. All valid GDScript and GATE code is valid GATE++.

Use `.gate` for GATE files, `.gatepp` for GATE++ files, and `.door` for GATE++ header files.

# Features

- **Syntax highlighting** for `.gate`, `.gatepp`, and `.door` files
- **Diagnostics** for both languages in real-time
- **Code completion** that is context-aware
- **Hover information** for supported language elements
- **LSP Integration**

**NOTE: Currently, `.door` files do not support any LSP features due to the current GATE++ implementation. Support is in-development.**