/*
 * voxel-kit — the drawing half of the voxel-story look.
 *
 * A page written for this pack does not draw cubes itself. It says where the blocks are, what the light is, and where
 * the camera looks; the kit draws them. That is the whole arrangement: the look lives here, the story lives in the page.
 *
 *   <script src="../pack/voxel-kit.js"></script>
 *   const world = VOXEL_KIT.world();
 *   world.box(-3, 0, 2, { sx: 5, sy: 3, sz: 4, colour: "stone" });          // fill a box of cubes
 *   world.cube(0, 3, 0, { colour: "ember", lit: true });                     // one cube
 *   world.remove(x, y, z);                                                   // take one away
 *   VOXEL_KIT.draw(ctx, world, { width, height, camera: { x, z, zoom, lift }, sky: "dusk" });
 *
 * Colours are names from the pack palette, never hex the page invented, so two pages of this look cannot drift apart.
 * Nothing here is random and nothing reads the clock: the same world from the same camera draws the same picture.
 */
(() => {
  const PALETTE = {
    moss: "#7a8a5e", mossDark: "#5f6d4a",
    clay: "#b07a52", clayDark: "#8d5f3e",
    slate: "#7d8794", slateDark: "#5f6874",
    timber: "#8a6b4a", timberDark: "#6b5136",
    rust: "#a4523f", rustDark: "#7d3b2c",
    amber: "#ffc46b",
    bone: "#d9d3c4", boneDark: "#a9a396",
    skin: "#c9a07a", cloak: "#4a6b73", trouser: "#3c4350",
    ink: "#2a2436", belly: "#443a5c", ember: "#a86bff",
    char: "#1d1b24",
  };

  const SKY = {
    dusk: { top: "#2b3350", bottom: "#e08a5c" },
    night: { top: "#12161f", bottom: "#29303f" },
    dawn: { top: "#3c4a63", bottom: "#f0c48a" },
    storm: { top: "#232a35", bottom: "#5c6675" },
  };

  // ---- the world: a sparse map of cubes, keyed by position, so a block can be taken away by the scene that breaks it.
  function world() {
    const cells = new Map();
    const key = (x, y, z) => `${x},${y},${z}`;
    const api = {
      cubes: cells,
      cube(x, y, z, o = {}) {
        cells.set(key(x, y, z), { x, y, z, tag: o.tag, colour: o.colour || "slate", side: o.side, top: o.top, lit: o.lit === true, hidden: o.hidden === true });
        return api;
      },
      box(x, y, z, o = {}) {
        const sx = o.sx || 1, sy = o.sy || 1, sz = o.sz || 1;
        for (let i = 0; i < sx; i += 1) for (let j = 0; j < sy; j += 1) for (let k = 0; k < sz; k += 1) {
          api.cube(x + i, y + j, z + k, o);
        }
        return api;
      },
      // a gable roof: rows that narrow as they rise, over a footprint of sx by sz
      roof(x, y, z, o = {}) {
        const sx = o.sx || 1, sz = o.sz || 1;
        for (let r = 0; o.rise === undefined || r < o.rise; r += 1) {
          const span = sx - r * 2;
          if (span <= 0) break;
          api.box(x + r, y + r, z - 1, { sx: span, sy: 1, sz: sz + 2, colour: o.colour || "rust", side: o.side || "rustDark", tag: o.tag });
        }
        return api;
      },
      remove(x, y, z) {
        cells.delete(key(x, y, z));
        return api;
      },
      hide(x, y, z, on = true) {
        const c = cells.get(key(x, y, z));
        if (c) c.hidden = on;
        return api;
      },
      /**
       * A tag is how a scene changes the world without rebuilding it: the roof that comes down, the rubble that shows,
       * the dragon that is only there in one moment. `showTag` hides nothing else; `paintTag` recolours what is already
       * placed, which is how a roof burns instead of being replaced by a different roof.
       */
      showTag(tag, on = true) {
        for (const c of cells.values()) if (c.tag === tag) c.hidden = !on;
        return api;
      },
      paintTag(tag, o = {}) {
        for (const c of cells.values()) {
          if (c.tag !== tag) continue;
          if (o.colour) c.colour = o.colour;
          if (o.top) c.top = o.top;
          if (o.side) c.side = o.side;
        }
        return api;
      },
      // a person, two cubes tall, so every world has the same ruler
      person(x, z, o = {}) {
        const tag = o.tag;
        api.cube(x, 1, z, { colour: "trouser", tag });
        api.cube(x, 2, z, { colour: o.colour || "cloak", tag });
        api.cube(x, 3, z, { colour: "skin", tag });
        if (o.blade) {
          api.cube(x + (o.facing || 1), 3, z, { colour: "timberDark", tag });
          api.cube(x + (o.facing || 1), 2, z, { colour: "bone", tag: `${tag}-low` });
          api.cube(x + (o.facing || 1), 4, z, { colour: "bone", tag: `${tag}-high`, hidden: true });
        }
        return api;
      },
      // the dragon: body, neck, head, wings and tail from the same cubes as everything else
      dragon(cx, cy, cz, o = {}) {
        const tag = o.tag;
        const put = (x, y, z, c) => api.cube(x, y, z, { ...c, tag });
        const body = [[0, 0, 0], [1, 0, 0], [2, 0, 0], [-1, 0, 0], [3, 0, 0], [0, 0, 1], [1, 0, 1], [2, 0, 1], [-1, 0, 1], [3, 0, 1]];
        for (const [dx, dy, dz] of body) put(cx + dx, cy + dy, cz + dz, { colour: "ink", top: "belly" });
        put(cx + 4, cy + 1, cz, { colour: "ink", top: "belly" });
        put(cx + 5, cy + 2, cz, { colour: "ink", top: "belly" });
        put(cx + 6, cy + 2, cz, { colour: "ink", top: "belly", lit: true });
        const up = o.wingsUp === true;
        for (const s of [-1, 1]) {
          put(cx + 1, cy + (up ? 1 : 0), cz + s, { colour: "ink" });
          put(cx + 1, cy + (up ? 2 : 0), cz + s * 2, { colour: "ink" });
          put(cx + 1, cy + (up ? 3 : -1), cz + s * 3, { colour: "ink" });
        }
        for (let i = 1; i <= 3; i += 1) put(cx - 1 - i, cy - i + 1, cz, { colour: "ink", top: "belly" });
        return api;
      },
      count() {
        let n = 0;
        for (const c of cells.values()) if (!c.hidden) n += 1;
        return n;
      },
    };
    return api;
  }

  function shade(hex, k) {
    const n = parseInt(hex.slice(1), 16);
    const r = Math.min(255, Math.round(((n >> 16) & 255) * k));
    const g = Math.min(255, Math.round(((n >> 8) & 255) * k));
    const b = Math.min(255, Math.round((n & 255) * k));
    return `rgb(${r},${g},${b})`;
  }

  const colourOf = (name, fallback) => PALETTE[name] || PALETTE[fallback] || PALETTE.slate;

  function sky(ctx, width, height, name) {
    const s = SKY[name] || SKY.dusk;
    const g = ctx.createLinearGradient(0, 0, 0, height);
    g.addColorStop(0, s.top);
    g.addColorStop(1, s.bottom);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, width, height);
  }

  /**
   * Draw a world. The camera is in blocks: x and z slide the world, zoom is blocks per screen unit, lift moves the
   * horizon. Blocks are sorted far to near so a near face covers the one behind it — the only depth cue there is.
   */
  function draw(ctx, w, o = {}) {
    const width = o.width, height = o.height;
    const cam = o.camera || {};
    const iso = Math.min(width, height) / (o.spanInBlocks || 34);
    const zoom = cam.zoom === undefined ? 1 : cam.zoom;
    const lift = cam.lift || 0;
    if (o.sky !== false) sky(ctx, width, height, o.sky || "dusk");

    const r = iso * zoom;
    const halfW = r * 0.866;
    const halfH = r * 0.5;
    const project = (x, y, z) => ({
      sx: width / 2 + ((x - (cam.x || 0)) - (z - (cam.z || 0))) * halfW,
      sy: height * (o.horizon === undefined ? 0.56 : o.horizon) + (((x - (cam.x || 0)) + (z - (cam.z || 0))) * halfH - y * r) + lift * zoom,
    });

    const all = [];
    for (const c of w.cubes.values()) if (!c.hidden) all.push(c);
    all.sort((a, b) => (a.x + a.z - (b.x + b.z)) || (a.y - b.y));

    let drawn = 0;
    for (const c of all) {
      const { sx, sy } = project(c.x, c.y, c.z);
      const top = colourOf(c.top || c.colour, "slate");
      const side = colourOf(c.side || c.colour, "slate");
      // top face
      ctx.beginPath();
      ctx.moveTo(sx, sy - r);
      ctx.lineTo(sx + halfW, sy - r + halfH);
      ctx.lineTo(sx, sy);
      ctx.lineTo(sx - halfW, sy - r + halfH);
      ctx.closePath();
      ctx.fillStyle = shade(top, 1.18);
      ctx.fill();
      // left face
      ctx.beginPath();
      ctx.moveTo(sx - halfW, sy - r + halfH);
      ctx.lineTo(sx, sy);
      ctx.lineTo(sx, sy + r);
      ctx.lineTo(sx - halfW, sy - r + halfH + r);
      ctx.closePath();
      ctx.fillStyle = shade(side, 0.78);
      ctx.fill();
      // right face
      ctx.beginPath();
      ctx.moveTo(sx + halfW, sy - r + halfH);
      ctx.lineTo(sx, sy);
      ctx.lineTo(sx, sy + r);
      ctx.lineTo(sx + halfW, sy - r + halfH + r);
      ctx.closePath();
      ctx.fillStyle = shade(side, 0.62);
      ctx.fill();
      if (c.lit) {
        ctx.fillStyle = PALETTE.amber;
        ctx.fillRect(sx - r * 0.22, sy - r * 0.72, r * 0.44, r * 0.3);
      }
      drawn += 1;
    }
    return { cubes: drawn, colours: Object.keys(PALETTE).length };
  }

  window.VOXEL_KIT = { PALETTE, SKY, world, draw, palette: PALETTE };
})();