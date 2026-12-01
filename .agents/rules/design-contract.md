---
trigger: model_decision
description: FlowRad Learn UI Design Contract (synthesized from Agency-Agents UI Finish-Gate Reviewer, Emil Kowalski Design Engineering, Anthropic Frontend Design, and Vercel Web Interface Guidelines). Apply to all frontend, studio, viewer-chrome, and marketing UI work.
---

# FlowRad Learn — UI Design Contract

1. **Dual-World Surfaces**
   - **Daylight Chrome (`bg-canvas` `#F7F5F1`, `bg-surface`/`bg-elevated` `#FFFFFF`, `bg-overlay` `#ECE8E0`):** Warm paper canvas, crisp white primary cards/inputs/bars, warm recessed tracks for segmented tabs & neutral chips.
   - **Clinical Reading Room (`bg-imaging` `#000000`):** Pure black imaging surfaces with dark translucent HUD glass (`bg-black/75` + `ring-1 ring-white/15 backdrop-blur-sm`) and high-contrast white/cobalt/ink (`#FFD447`) markers. Never place bright white paper stickers over black DICOM scans.

2. **Signal Cobalt & Semantic Contrast**
   - Primary accent is Signal Cobalt (`bg-accent`, hover `hover:bg-accent-bright`). Never wash out buttons with global `hover:opacity-90`.
   - Semantic chips/badges use `/10` tint + `/25` border so darkened semantic text holds ≥4.5:1 contrast on warm paper.

3. **Typography & Control Geometry**
   - Inter (`--font-sans`) with `tabular-nums` on every slice index, W/L readout, zoom factor, spot count, and metric.
   - Sentence case for UI labels — avoid generic all-caps kickers.
   - Control height alignment: `sm = h-9` (36px), `md = h-10` (40px, matches `Input`/`Select`), `lg = h-11` (44px).

4. **Motion & Tactile Physics (Emil Kowalski Rules)**
   - Interactive UI transitions stay `≤ 200ms` (`duration-150` on buttons/links/inputs, `duration-200` on cards/drawers/menus, `220–260ms` low-bounce springs on tabs/modals).
   - Always separate CSS `transition-[…]` properties with **commas**, never underscores.
   - Pressable controls get `active:scale-[0.97]` and `touch-manipulation`; hover lifts are gated to fine pointers (`[@media(hover:hover)]:hover:-translate-y-0.5`).
   - Respect `prefers-reduced-motion` on both CSS and Framer Motion (`useReducedMotion`). Never zoom whole pages from tiny scales (`< 0.9`).

5. **Accessibility & Layout Stability**
   - Unified focus ring: `focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70 focus-visible:ring-offset-2 focus-visible:ring-offset-canvas`.
   - Decorative icons must carry `aria-hidden="true"`.
   - Loading skeletons must match exact loaded geometry (`aria-busy="true"`) to prevent CLS.
