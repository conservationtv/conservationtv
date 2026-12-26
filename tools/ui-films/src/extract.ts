/* oxlint-disable complexity -- reads CSS a property at a time: each choice is one property being there or not, and it
   must be one function, as Playwright sends its source to the page. */
// What is on the page, as data: every painted box, line of text and vector shape, where the browser laid it out, with
// its colours in sRGB, and how it is moved from there. Runs inside the page (Playwright sends the function's source), so
// it uses nothing outside itself.

export type Rgba = [number, number, number, number];

export type Box = [number, number, number, number];

export interface Text {
  /** The line, and where each of its characters starts, in CSS pixels. */
  s: string;
  xs: number[];
  /** The baseline. */
  y: number;
  size: number;
  weight: number;
  mono: boolean;
  c: Rgba;
  /** How thick an outline is around its letters, and its colour. */
  o?: number;
  oc?: Rgba;
  /** The line under it or through it: left, top, width, height; its colour, unless the text's; and whether it is dots. */
  u?: Box;
  uc?: Rgba;
  dots?: true;
}

export interface Drawing {
  d: string;
  /** From the drawing's own units to the page. */
  m: [number, number, number, number, number, number];
  fill: Rgba | null;
  stroke: Rgba | null;
  sw: number;
  cap: string;
  join: string;
  dash?: number[];
  /** How far into its dashes it starts. */
  off?: number;
  /** What fills it in place of one colour, in its own units. */
  g?: Gradient;
  o: number;
}

export interface Shadow {
  x: number;
  y: number;
  blur: number;
  spread: number;
  c: Rgba;
  inset: boolean;
}

export interface Stop {
  o: number;
  c: Rgba;
}

export interface Gradient {
  /** Linear: x1, y1, x2, y2. Radial: cx, cy, rx, ry. On the page. */
  kind: 'linear' | 'radial';
  at: [number, number, number, number];
  stops: Stop[];
}

/** One of a box's background pictures: where it first goes on the page, and whether it is laid again and again from there. */
export interface Background {
  id: string;
  at: Box;
  repeat: boolean;
}

export interface Edge {
  w: number;
  c: Rgba;
  dashed: boolean;
}

/** How an element is moved from where it is laid out, about its middle. */
export interface Pose {
  /** The turn, scale and skew, as CSS's `matrix(a, b, c, d, 0, 0)`; where it is moved to is in its box. */
  m?: [number, number, number, number];
  blur?: number;
  /** `clip-path: inset()`: from the top, right, bottom and left, and the radius. */
  inset?: [Box, number];
}

export interface Picture {
  id: string;
  /** How it fills its box: SVG's `preserveAspectRatio`. */
  fit: string;
}

export interface Node {
  n?: string;
  /** Left, top, width, height on the page. */
  b: [number, number, number, number];
  r?: [number, number, number, number];
  f?: Rgba;
  /** How far in from each edge the fill is, where it stops at the border (`bg-clip-padding`). */
  fi?: [number, number, number, number];
  g?: Gradient[];
  bg?: Background[];
  /** What it is seen through: only as much as these are opaque (`mask-image`). */
  m?: Gradient[];
  /** Top, right, bottom, left. */
  e?: [Edge, Edge, Edge, Edge];
  sh?: Shadow[];
  o?: number;
  /**
   * A surface that others lie on, rather than something used: `panel`, a page, card or section; `modal`, one that opens
   * over all the rest. A clear film leaves their backgrounds out.
   */
  s?: 'panel' | 'modal';
  /** Cuts what is inside it off at its edges. */
  clip?: boolean;
  t?: Text[];
  v?: Drawing[];
  img?: Picture;
  /** Drawn by a component of its own in the film rather than from its boxes. */
  special?: 'brand-mark' | 'brushed' | 'grain';
  /** How far into its own animation a special is, in seconds. */
  at?: number;
  p?: Pose;
  k?: Node[];
}

export interface Wanted {
  /** What the film calls some elements, by selector, each match counted from 0. */
  names: Record<string, string>;
  /** Everything on the page, rather than only those, what is in them and the boxes around them. */
  whole: boolean;
}

/** A window's layout, moved to where the window is on the page. */
export function shifted(node: Node, [x, y]: readonly [number, number]): Node {
  const { b, t, v, g, bg, m, k } = node;
  const text = (line: Text): Text => ({
    ...line,
    xs: line.xs.map(at => at + x),
    y: line.y + y,
    ...(line.u && { u: [line.u[0] + x, line.u[1] + y, line.u[2], line.u[3]] })
  });
  const drawing = (own: Drawing): Drawing => {
    const [p, q, r, s, left, top] = own.m;
    return { ...own, m: [p, q, r, s, left + x, top + y] };
  };
  // A line's two ends are both places on the page; a radial's second pair is how far it reaches.
  const gradient = (own: Gradient): Gradient => {
    const [x1, y1, x2, y2] = own.at;
    return { ...own, at: own.kind === 'linear' ? [x1 + x, y1 + y, x2 + x, y2 + y] : [x1 + x, y1 + y, x2, y2] };
  };
  return {
    ...node,
    b: [b[0] + x, b[1] + y, b[2], b[3]],
    ...(t && { t: t.map(text) }),
    ...(v && { v: v.map(drawing) }),
    ...(g && { g: g.map(gradient) }),
    ...(bg && { bg: bg.map(own => ({ ...own, at: [own.at[0] + x, own.at[1] + y, own.at[2], own.at[3]] })) }),
    ...(m && { m: m.map(gradient) }),
    ...(k && { k: k.map(kid => shifted(kid, [x, y])) })
  };
}

declare global {
  /** What the stage and the extractor keep between frames, in the page. */
  var filmPictures: Map<string, string> | undefined;
  var filmNew: Map<string, string> | undefined;
  /** The pictures behind boxes, by address, and those yet to come. */
  var filmBacks: Map<string, HTMLImageElement> | undefined;
  var filmWaits: Promise<void>[] | undefined;
  var filmTyped: number | undefined;
  var filmBrush: number | undefined;
}

export function extractPage({ names, whole }: Wanted): Node {
  const probe = document.createElement('span');
  probe.dataset.filmSkip = '';
  document.body.append(probe);
  const measure = document.createElement('canvas').getContext('2d')!;
  const cache = new Map<string, Rgba>();
  const round = (value: number) => Math.round(value * 1000) / 1000;

  // Any CSS colour, by having the browser convert it; each is only asked about once.
  const rgba = (css: string): Rgba => {
    const known = cache.get(css);
    if (known) return known;
    probe.style.color = '';
    probe.style.color = `color(from ${css} srgb r g b / alpha)`;
    const out = getComputedStyle(probe).color;
    const [r = 0, g = 0, b = 0, a = 1] = (out.match(/-?[\d.]+(?:e-?\d+)?/gu) ?? []).map(Number);
    const byte = (value: number) => Math.round(Math.min(1, Math.max(0, value)) * 25500) / 100;
    const color: Rgba = [byte(r), byte(g), byte(b), round(a)];
    cache.set(css, color);
    return color;
  };

  /** Chrome paints boxes, and lines of text, from whole pixels of the screen. */
  const snap = (value: number) => Math.round(value * devicePixelRatio) / devicePixelRatio;

  /** Where an element is laid out, from its place on the page: `to` is the way from the one to the other. */
  interface Space {
    to: DOMMatrix;
    from: DOMMatrix;
    /** Whether nothing around moves it, so it keeps to whole pixels. */
    still: boolean;
  }
  const page: Space = { to: new DOMMatrix(), from: new DOMMatrix(), still: true };
  const rounds = (x: number, y: number, w: number, h: number): Box => [round(x), round(y), round(w), round(h)];
  const place = (space: Space, value: number) => (space.still ? snap(value) : value);

  /** A box as it is laid out, from the one it covers on the page. A turned box covers more than itself. */
  const unwarp = ({ to, from }: Space, box: DOMRect): DOMRect => {
    if (to.isIdentity) return box;
    const middle = from.transformPoint(new DOMPoint(box.x + box.width / 2, box.y + box.height / 2));
    const [a, b, c, d] = [to.a, to.b, to.c, to.d].map(Math.abs);
    const across = a * d - b * c;
    // At 45° its sides can't be told from this, and are taken as alike.
    const [w, h] =
      Math.abs(across) > 0.05
        ? [(d * box.width - c * box.height) / across, (a * box.height - b * box.width) / across]
        : [box.width / Math.max(a + c, 0.001), box.height / Math.max(b + d, 0.001)];
    return new DOMRect(middle.x - w / 2, middle.y - h / 2, w, h);
  };

  /** The turn, scale and skew an element has of its own. */
  const warpOf = (style: CSSStyleDeclaration): DOMMatrix => {
    const own = new DOMMatrix();
    if (style.rotate !== 'none') own.rotateSelf(parseFloat(style.rotate));
    if (style.scale !== 'none') {
      const [x, y = x] = style.scale.split(' ').map(Number);
      own.scaleSelf(x, y);
    }
    if (style.transform !== 'none') own.multiplySelf(new DOMMatrix(style.transform));
    own.e = 0;
    own.f = 0;
    return own;
  };

  // Splits at the commas that aren't inside brackets, by counting how deep it is in them.
  const split = (text: string): string[] => {
    const parts: string[] = [];
    let depth = 0;
    let from = 0;
    for (let i = 0; i < text.length; i++) {
      // In and out of brackets, and a part ends at each comma outside them.
      if (text[i] === '(') depth++;
      else if (text[i] === ')') depth--;
      else if (text[i] === ',' && depth === 0) {
        parts.push(text.slice(from, i).trim());
        from = i + 1;
      }
    }
    parts.push(text.slice(from).trim());
    return parts;
  };

  const named = new Map<Element, string>();
  const around = new Set<Element>();
  for (const [name, selector] of Object.entries(names))
    document.querySelectorAll(selector).forEach((element, index) => {
      if (!named.has(element)) named.set(element, `${name}.${index}`);
      for (let at = element.parentElement; at; at = at.parentElement) around.add(at);
    });

  /** Colour stops, with those between sampled, as CSS mixes them in Oklab with premultiplied alpha and SVG doesn't. */
  const stopsOf = (parts: string[], length: number): Stop[] => {
    const raw = parts.map(part => {
      const at = part.match(/^(.*?)(?:\s+(-?[\d.]+)(%|px))?$/su)!;
      return {
        css: at[1],
        o: at[2] === undefined ? null : at[3] === '%' ? Number(at[2]) / 100 : Number(at[2]) / length
      };
    });
    if (raw[0].o === null) raw[0].o = 0;
    const last = raw[raw.length - 1];
    if (last.o === null) last.o = 1;
    raw.forEach((stop, i) => {
      if (stop.o !== null) return;
      const next = raw.findIndex((other, j) => j > i && other.o !== null);
      const before = raw[i - 1].o!;
      stop.o = before + (raw[next].o! - before) / (next - i + 1);
    });
    const legacy = raw.every(stop => stop.css.startsWith('rgb'));
    const stops: Stop[] = [];
    raw.forEach((stop, i) => {
      stops.push({ o: stop.o!, c: [...rgba(stop.css)] });
      const next = raw[i + 1];
      if (!next) return;
      for (let k = 1; k < 8; k++) {
        const mix = `color-mix(in ${legacy ? 'srgb' : 'oklab'}, ${stop.css} ${100 - k * 12.5}%, ${next.css})`;
        stops.push({ o: stop.o! + ((next.o! - stop.o!) * k) / 8, c: [...rgba(mix)] });
      }
    });
    // One that can't be seen has no colour of its own to fade through, only that of what is beside it.
    stops.forEach(({ c }, i) => {
      const beside = [stops[i - 1], stops[i + 1]].find(other => other?.c[3] > 0);
      if (c[3] === 0 && beside) c.splice(0, 3, ...beside.c.slice(0, 3));
    });
    return stops;
  };

  const gradientsOf = (image: string, box: DOMRect): Gradient[] => {
    const found: Gradient[] = [];
    // The first layer is painted on top.
    for (const layer of split(image).reverse()) {
      // A linear one runs through the middle at its angle; a radial one spreads from its centre.
      const inner = layer.slice(layer.indexOf('(') + 1, -1);
      const parts = split(inner);
      if (layer.startsWith('linear-gradient')) {
        // The angle, or a side, comes first where it isn't straight down.
        let angle = 180;
        const head = parts[0].match(/^([\d.]+)deg/u);
        const to = { 'to top': 0, 'to right': 90, 'to bottom': 180, 'to left': 270 }[parts[0].replace(/ in .*$/u, '')];
        if (head || to !== undefined || parts[0].startsWith('in ') || parts[0].startsWith('to ')) {
          angle = head ? Number(head[1]) : (to ?? 180);
          parts.shift();
        }
        const radians = (angle * Math.PI) / 180;
        const length = Math.abs(box.width * Math.sin(radians)) + Math.abs(box.height * Math.cos(radians));
        const [cx, cy] = [box.x + box.width / 2, box.y + box.height / 2];
        const [dx, dy] = [(Math.sin(radians) * length) / 2, (-Math.cos(radians) * length) / 2];
        found.push({ kind: 'linear', at: [cx - dx, cy - dy, cx + dx, cy + dy], stops: stopsOf(parts, length) });
      } else if (layer.startsWith('radial-gradient')) {
        const sides = new Map([
          ['left', '0%'],
          ['top', '0%'],
          ['center', '50%'],
          ['right', '100%'],
          ['bottom', '100%']
        ]);
        // With nothing said of its shape, it spreads from the middle.
        const circle = parts[0].startsWith('circle');
        const ending =
          circle || /\bat\b/u.test(parts[0]) ? parts.shift()!.replace(/^circle$/u, 'at 50% 50%') : 'at 50% 50%';
        const head = ending.match(/^(?:([\d.]+)px ([\d.]+)px|ellipse|) ?at (\S+)(?: (\S+))?$/u);
        if (!head) throw new Error(`A gradient this doesn't draw yet: ${layer.slice(0, 80)}`);
        // One keyword alone names its own axis, and the other is centred.
        const [first, second] = head[4]
          ? [head[3], head[4]]
          : ['top', 'bottom'].includes(head[3])
            ? ['50%', head[3]]
            : [head[3], '50%'];
        const at = (value: string, size: number) => {
          const length = sides.get(value) ?? value;
          return length.endsWith('%') ? (parseFloat(length) / 100) * size : parseFloat(length);
        };
        const [cx, cy] = [at(first, box.width), at(second, box.height)];
        // Unsized, it reaches the farthest corner, in the proportions of the farthest sides.
        const [far, deep] = [Math.max(cx, box.width - cx), Math.max(cy, box.height - cy)];
        // A circle's corner is as far whichever way.
        const rx = head[1] ? Number(head[1]) : circle ? Math.hypot(far, deep) : far * Math.SQRT2;
        const ry = head[2] ? Number(head[2]) : circle ? rx : deep * Math.SQRT2;
        found.push({ kind: 'radial', at: [box.x + cx, box.y + cy, rx, ry], stops: stopsOf(parts, rx) });
      }
    }
    return found;
  };

  const shadowsOf = (css: string): Shadow[] =>
    split(css).flatMap(shadow => {
      // One with no colour, or that would sit wholly under its box, isn't painted.
      const inset = shadow.includes('inset');
      const numbers = shadow.replace(/^[a-z-]+\([^)]*\)/u, '').match(/-?[\d.]+px/gu);
      const color = shadow.match(/^[a-z-]+\([^)]*\)/u)?.[0];
      if (!numbers || !color) return [];
      const [x, y, blur, spread] = numbers.map(parseFloat);
      const c = rgba(color);
      if (c[3] === 0 || (x === 0 && y === 0 && blur === 0 && spread === 0)) return [];
      return [{ x, y, blur, spread, c, inset }];
    });

  const fontOf = (style: CSSStyleDeclaration) => {
    measure.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    measure.letterSpacing = style.letterSpacing === 'normal' ? '0px' : style.letterSpacing;
    return measure;
  };

  interface Line {
    s: string;
    xs: number[];
    top: number;
    right: number;
  }

  /** The line an element draws under its text or through it, along a line of it with its baseline at `y`. */
  const decoration = (
    style: CSSStyleDeclaration,
    line: Line,
    y: number,
    space: Space
  ): Pick<Text, 'u' | 'uc' | 'dots'> => {
    const size = parseFloat(style.fontSize);
    const thick = Math.max(1, parseFloat(style.textDecorationThickness) || size / 16);
    const under = parseFloat(style.textUnderlineOffset) || size * 0.1;
    // Through it, its middle is a third of the way up its letters' height.
    const through = -fontOf(style).measureText('x').fontBoundingBoxAscent / 3 - thick / 2;
    const offset = style.textDecorationLine.includes('underline') ? under : through;
    const u = rounds(line.xs[0], place(space, y + offset), line.right - line.xs[0], place(space, thick));
    const dots = style.textDecorationStyle === 'dotted' && { dots: true as const };
    return { u, uc: rgba(style.textDecorationColor), ...dots };
  };

  /** The nearest around a text to draw a line under it or through it, or null. */
  const decorator = (parent: Element): CSSStyleDeclaration | null => {
    for (let at: Element | null = parent; at; at = at.parentElement) {
      const style = getComputedStyle(at);
      if (style.textDecorationLine !== 'none') return style;
      // What isn't in the flow, or is a box in a line of words, takes none from what is around it.
      if (/^inline-|absolute|fixed/u.test(`${style.display} ${style.position}`)) return null;
    }
    return null;
  };

  /** The outline that hard shadows in every direction draw around letters. */
  const letterEdge = ({ textShadow }: CSSStyleDeclaration): Pick<Text, 'o' | 'oc'> | undefined => {
    const shadows = [...textShadow.matchAll(/(rgba?\([^)]*\)) (-?[\d.]+)px (-?[\d.]+)px 0px/gu)];
    if (shadows.length < 8) return undefined;
    return { o: round(Math.max(...shadows.map(([, , x]) => Math.abs(Number(x))))), oc: rgba(shadows[0][1]) };
  };

  const lineText = (parent: Element, line: Line, space: Space): Text => {
    const style = getComputedStyle(parent);
    const { fontBoundingBoxAscent: up } = fontOf(style).measureText('x');
    const y = round(place(space, line.top + Math.round(up)));
    const lined = decorator(parent);
    return {
      s: line.s,
      xs: line.xs.map(round),
      y,
      size: parseFloat(style.fontSize),
      weight: Number(style.fontWeight),
      mono: /mono/iu.test(style.fontFamily.split(',')[0]),
      c: rgba(style.color),
      ...letterEdge(style),
      ...(lined && decoration(lined, line, y, space))
    };
  };

  /** Where a line that is cut short with an ellipsis ends, or null. */
  const ellipsisEnd = (element: Element, space: Space): number | null => {
    for (let at: Element | null = element; at; at = at.parentElement) {
      const style = getComputedStyle(at);
      if (style.textOverflow === 'ellipsis' && at.scrollWidth > at.clientWidth) {
        const { right } = unwarp(space, at.getBoundingClientRect());
        return right - parseFloat(style.paddingRight) - parseFloat(style.borderRightWidth);
      }
      if (style.display !== 'inline') return null;
    }
    return null;
  };

  // Drops characters until what is left and the dots fit.
  const cutShort = (line: Line, end: number, dots: number) => {
    let keep = line.xs.length;
    while (keep > 0 && (line.xs[keep] ?? line.right) + dots > end) keep--;
    const at = line.xs[keep] ?? line.right;
    line.s = `${line.s.slice(0, keep)}…`;
    line.xs = [...line.xs.slice(0, keep), at];
    line.right = at + dots;
  };

  const written = (char: string, style: CSSStyleDeclaration) => {
    if (/\s/u.test(char)) return ' ';
    return style.textTransform === 'uppercase' ? char.toUpperCase() : char;
  };

  /** Each line of a text node, found by where the browser put each of its characters. */
  const textsOf = (node: globalThis.Text, parent: Element, space: Space): Text[] => {
    const style = getComputedStyle(parent);
    const range = document.createRange();
    const lines: Line[] = [];
    let i = 0;
    for (const char of node.data) {
      // A character lower or higher than the last begins another line.
      range.setStart(node, i);
      i += char.length;
      range.setEnd(node, i);
      const covered = range.getClientRects()[0];
      if (!covered || covered.width === 0) continue;
      const rect = unwarp(space, covered);
      let line = lines.at(-1);
      if (!line || Math.abs(line.top - rect.top) > 2) {
        line = { s: '', xs: [], top: rect.top, right: 0 };
        lines.push(line);
      }
      line.s += written(char, style);
      line.xs.push(rect.left);
      line.right = rect.right;
    }
    const end = ellipsisEnd(parent, space);
    if (end !== null && lines[0]?.right > end + 0.5) cutShort(lines[0], end, fontOf(style).measureText('…').width);
    return lines.filter(line => line.s.trim() !== '').map(line => lineText(parent, line, space));
  };

  type Control = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
  const isControl = (element: Element): element is Control =>
    element instanceof HTMLInputElement ||
    element instanceof HTMLTextAreaElement ||
    element instanceof HTMLSelectElement;

  /** What a control says, and whether it is only its placeholder. */
  const saidBy = (element: Control): [string, boolean] => {
    if (element instanceof HTMLSelectElement) return [element.selectedOptions[0]?.text ?? '', false];
    if (['checkbox', 'radio', 'range', 'file', 'hidden', 'color'].includes(element.type)) return ['', false];
    if (!element.value) return [element.placeholder, true];
    return [element.type === 'password' ? '•'.repeat(element.value.length) : element.value, false];
  };

  /** What a form control says, which isn't a text node, and its caret or selection, blinking on the film's clock. */
  const controlText = (element: Control, box: DOMRect, space: Space): Pick<Node, 't' | 'k'> => {
    const style = getComputedStyle(element);
    const [s, placeholder] = saidBy(element);
    const font = fontOf(style);
    const size = font.measureText('x');
    const height = Math.round(size.fontBoundingBoxAscent) + Math.round(size.fontBoundingBoxDescent);
    const inner = box.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const spare = style.textAlign === 'center' ? (inner - font.measureText(s).width) / 2 : 0;
    const left =
      box.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft) + spare - element.scrollLeft;
    const lineHeight = parseFloat(style.lineHeight) || height;
    const many = element instanceof HTMLTextAreaElement;
    const first = many
      ? box.top + parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop) + (lineHeight - height) / 2
      : box.top + (box.height - height) / 2;
    const color = placeholder ? getComputedStyle(element, '::placeholder').color : style.color;
    const texts = s.split('\n').flatMap((part, row) => {
      if (part === '') return [];
      const xs = [...part].map((_, i) => left + font.measureText(part.slice(0, i)).width);
      const line = { s: part, xs, top: first + row * lineHeight, right: left + font.measureText(part).width };
      return [{ ...lineText(element, line, space), c: rgba(color) }];
    });
    const marks = caretOf(element, placeholder ? '' : s, { left, top: first, height, lineHeight });
    return { ...(texts.length > 0 && { t: texts }), ...(marks && { k: [marks] }) };
  };

  interface Lines {
    left: number;
    top: number;
    height: number;
    lineHeight: number;
  }

  /** The caret of the control being typed in, or what is selected in it. */
  const caretOf = (element: Control, s: string, { left, top, height, lineHeight }: Lines): Node | null => {
    if (element !== document.activeElement || element instanceof HTMLSelectElement || element.readOnly) return null;
    const [from, to] = [element.selectionStart ?? s.length, element.selectionEnd ?? s.length];
    const style = getComputedStyle(element);
    const font = fontOf(style);
    const before = s.slice(0, from).split('\n');
    const x = left + font.measureText(before.at(-1)!).width;
    const y = top + (before.length - 1) * lineHeight;
    if (from !== to) return { b: [x, y, font.measureText(s.slice(from, to)).width, height], f: [120, 160, 220, 0.35] };
    // On and off for half a second each, and on for as long after each change.
    const lit = (performance.now() - (globalThis.filmTyped ?? 0)) % 1000 < 500;
    return lit ? { b: [x, y, 1, height], f: rgba(style.color) } : null;
  };

  /** One of a shape's lengths, in its own units, where it may be said as a share of the drawing's width or height. */
  const number = (element: Element, name: string) => {
    const said = element.getAttribute(name) ?? '0';
    const drawing = said.endsWith('%') && element instanceof SVGElement ? element.ownerSVGElement : null;
    if (!drawing) return parseFloat(said);
    const { width, height } =
      drawing.viewBox.baseVal.width > 0 ? drawing.viewBox.baseVal : drawing.getBoundingClientRect();
    return (parseFloat(said) / 100) * (name.includes('y') || name === 'height' ? height : width);
  };
  const rounded = ({ x, y, width: w, height: h }: DOMRect, r: number) =>
    r > 0
      ? `M${x + r} ${y}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}h${-(w - 2 * r)}a${r} ${r} 0 0 1 ${-r} ${-r}v${-(h - 2 * r)}a${r} ${r} 0 0 1 ${r} ${-r}Z`
      : `M${x} ${y}h${w}v${h}h${-w}Z`;
  const oval = (element: Element, rx: number, ry: number) =>
    rx > 0
      ? `M${number(element, 'cx') - rx} ${number(element, 'cy')}a${rx} ${ry} 0 1 0 ${rx * 2} 0a${rx} ${ry} 0 1 0 ${-rx * 2} 0Z`
      : '';

  /** An SVG element's outline, as a path. */
  const outlineOf = (element: SVGGraphicsElement): string => {
    const at = (name: string) => number(element, name);
    switch (element.tagName) {
      case 'path':
        return getComputedStyle(element).d?.match(/^path\("(.*)"\)$/su)?.[1] ?? element.getAttribute('d') ?? '';
      case 'line':
        return `M${at('x1')} ${at('y1')}L${at('x2')} ${at('y2')}`;
      case 'polyline':
        return `M${element.getAttribute('points')}`;
      case 'polygon':
        return `M${element.getAttribute('points')}Z`;
      case 'circle': {
        const r = parseFloat(getComputedStyle(element).r) || at('r');
        return oval(element, r, r);
      }
      case 'ellipse':
        return oval(element, at('rx'), at('ry'));
      case 'rect': {
        const box = element.getBBox();
        return rounded(box, Math.min(at('rx') || at('ry'), box.width / 2, box.height / 2));
      }
      default:
        return '';
    }
  };

  /** The linear gradient a `url(#…)` names, in the units of what it fills. */
  const paintServer = (css: string, element: SVGGraphicsElement): Gradient | undefined => {
    const id = css.match(/url\("?#([^")]+)/u)?.[1];
    const server = id ? document.getElementById(id) : null;
    if (!(server instanceof SVGLinearGradientElement)) return undefined;
    const box = server.getAttribute('gradientUnits') === 'userSpaceOnUse' ? new DOMRect(0, 0, 1, 1) : element.getBBox();
    const share = (name: string, other: string) => {
      const value = server.getAttribute(name) ?? other;
      return value.endsWith('%') ? parseFloat(value) / 100 : parseFloat(value);
    };
    const [x1, y1, x2, y2] = [share('x1', '0'), share('y1', '0'), share('x2', '1'), share('y2', '0')];
    return {
      kind: 'linear',
      at: [box.x + x1 * box.width, box.y + y1 * box.height, box.x + x2 * box.width, box.y + y2 * box.height],
      stops: [...server.querySelectorAll('stop')].map(stop => {
        const style = getComputedStyle(stop);
        const [r, g, b, a] = rgba(style.stopColor);
        const offset = stop.getAttribute('offset') ?? '0';
        return {
          o: offset.endsWith('%') ? parseFloat(offset) / 100 : Number(offset),
          c: [r, g, b, round(a * Number(style.stopOpacity))]
        };
      })
    };
  };

  const colorOf = (css: string, by: string): Rgba | null => {
    if (css === 'none' || css.startsWith('url')) return null;
    const [r, g, b, a] = rgba(css);
    return [r, g, b, round(a * Number(by))];
  };

  /** How a stroke is dashed, in its own units: `pathLength` counts them in another. */
  const dashesOf = (element: SVGGraphicsElement, style: CSSStyleDeclaration): Pick<Drawing, 'dash' | 'off'> => {
    if (style.strokeDasharray === 'none') return {};
    const counted = number(element, 'pathLength');
    const unit = counted > 0 && element instanceof SVGGeometryElement ? element.getTotalLength() / counted : 1;
    const off = parseFloat(style.strokeDashoffset) * unit;
    return { dash: style.strokeDasharray.split(',').map(value => parseFloat(value) * unit), ...(off !== 0 && { off }) };
  };

  const fine = (value: number) => Math.round(value * 1e5) / 1e5;

  const matrixOf = (element: SVGGraphicsElement, space: Space): DOMMatrix | null => {
    const matrix = element.getScreenCTM();
    return matrix && space.from.multiply(DOMMatrix.fromMatrix(matrix));
  };

  /** One outline of an SVG, filled and stroked as it is painted, or null where nothing would show. */
  const drawingOf = (element: SVGGraphicsElement, space: Space, faded: number): Drawing | null => {
    const d = outlineOf(element);
    const matrix = matrixOf(element, space);
    if (!d || !matrix) return null;
    const style = getComputedStyle(element);
    const fill = colorOf(style.fill, style.fillOpacity);
    const stroke = colorOf(style.stroke, style.strokeOpacity);
    const gradient = paintServer(style.fill, element);
    if (!fill && !stroke && !gradient) return null;
    const { a, b, c, d: e, e: x, f: y } = matrix;
    const unscaled = style.vectorEffect === 'non-scaling-stroke' ? Math.hypot(a, b) : 1;
    return {
      d,
      m: [fine(a), fine(b), fine(c), fine(e), fine(x), fine(y)],
      fill,
      stroke,
      sw: parseFloat(style.strokeWidth) / unscaled,
      cap: style.strokeLinecap,
      join: style.strokeLinejoin,
      o: round(Number(style.opacity) * faded),
      ...dashesOf(element, style),
      ...(gradient && { g: gradient })
    };
  };

  /** A line of an SVG's text, such as a chart's labels, by where each character starts. */
  const svgText = (element: SVGTextContentElement, space: Space, faded: number): Text[] => {
    const matrix = matrixOf(element, space);
    const s = (element.textContent ?? '').slice(0, element.getNumberOfChars());
    if (!matrix || s.trim() === '') return [];
    const style = getComputedStyle(element);
    const starts = [...s].map((_, i) => matrix.transformPoint(element.getStartPositionOfChar(i)));
    const color = colorOf(style.fill, String(Number(style.fillOpacity) * faded * Number(style.opacity)));
    return [
      {
        s,
        xs: starts.map(({ x }) => round(x)),
        y: round(starts[0].y),
        size: parseFloat(style.fontSize) * Math.hypot(matrix.a, matrix.b),
        weight: Number(style.fontWeight),
        mono: /mono/iu.test(style.fontFamily.split(',')[0]),
        c: color ?? [0, 0, 0, 0]
      }
    ];
  };

  /** An SVG's outlines and words, in the order they are painted, each as faint as the groups around it make it. */
  const drawn = (svg: Element, space: Space, faded: number, into: Required<Pick<Node, 't' | 'v'>>) => {
    for (const child of svg.children) {
      // Words by their characters, outlines as they are, and groups for what is in them.
      if (!(child instanceof SVGGraphicsElement) || ['defs', 'clipPath'].includes(child.tagName)) continue;
      const style = getComputedStyle(child);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      if (child instanceof SVGTextContentElement) {
        const rows = child.querySelectorAll('tspan');
        for (const row of rows.length > 0 ? rows : [child]) into.t.push(...svgText(row, space, faded));
        continue;
      }
      const own = drawingOf(child, space, faded);
      if (own) into.v.push(own);
      else drawn(child, space, faded * Number(style.opacity), into);
    }
    return into;
  };

  const radiiOf = (style: CSSStyleDeclaration, box: DOMRect): Node['r'] | undefined => {
    const radius = (css: string) => {
      const [value] = css.split(' ');
      const pixels = value.endsWith('%') ? (parseFloat(value) / 100) * box.width : parseFloat(value);
      return Math.max(0, Math.min(pixels, box.width / 2, box.height / 2));
    };
    const radii = rounds(
      radius(style.borderTopLeftRadius),
      radius(style.borderTopRightRadius),
      radius(style.borderBottomRightRadius),
      radius(style.borderBottomLeftRadius)
    );
    return radii.some(value => value > 0) ? radii : undefined;
  };

  const edgesOf = (style: CSSStyleDeclaration): Node['e'] | undefined => {
    const edge = (w: string, c: string, s: string): Edge => ({
      w: s === 'none' || s === 'hidden' ? 0 : parseFloat(w),
      c: rgba(c),
      dashed: s === 'dashed'
    });
    const edges: Node['e'] = [
      edge(style.borderTopWidth, style.borderTopColor, style.borderTopStyle),
      edge(style.borderRightWidth, style.borderRightColor, style.borderRightStyle),
      edge(style.borderBottomWidth, style.borderBottomColor, style.borderBottomStyle),
      edge(style.borderLeftWidth, style.borderLeftColor, style.borderLeftStyle)
    ];
    return edges.some(({ w, c }) => w > 0 && c[3] > 0) ? edges : undefined;
  };

  const widthsOf = (style: CSSStyleDeclaration): Box => [
    parseFloat(style.borderTopWidth),
    parseFloat(style.borderRightWidth),
    parseFloat(style.borderBottomWidth),
    parseFloat(style.borderLeftWidth)
  ];

  /** A box's colour, or its picture. */
  const fillOf = (style: CSSStyleDeclaration, box: DOMRect): Pick<Node, 'f' | 'fi' | 'g' | 'special'> => {
    const fill = rgba(style.backgroundColor);
    const image = style.backgroundImage;
    const inside = style.backgroundClip === 'padding-box';
    return {
      ...(fill[3] > 0 && { f: fill }),
      ...(fill[3] > 0 && inside && { fi: rounds(...widthsOf(style)) }),
      ...(image.includes('feTurbulence') && { special: 'grain' as const }),
      ...(image.includes('gradient(') && !style.maskImage.startsWith('url') && { g: gradientsOf(image, box) })
    };
  };

  /** A picture behind a box, once it is here: the stage waits for those that aren't, and looks at the page again. */
  const loaded = (url: string): HTMLImageElement | null => {
    const backs = globalThis.filmBacks ?? new Map<string, HTMLImageElement>();
    globalThis.filmBacks = backs;
    const known = backs.get(url);
    if (known) return known.naturalWidth > 0 ? known : null;
    const image = new Image();
    image.src = url;
    backs.set(url, image);
    globalThis.filmWaits = [...(globalThis.filmWaits ?? []), image.decode().catch(() => undefined)];
    return null;
  };

  /**
   * How large a background picture is laid, by `background-size`: to cover or fit the box, or a length or share for each
   * side, where one left out follows the other.
   */
  const sizeOf = (css: string, { naturalWidth, naturalHeight }: HTMLImageElement, box: DOMRect): [number, number] => {
    const [across, down] = [box.width / naturalWidth, box.height / naturalHeight];
    const by = css === 'cover' ? Math.max(across, down) : css === 'contain' ? Math.min(across, down) : null;
    if (by !== null) return [naturalWidth * by, naturalHeight * by];
    const [x, y = 'auto'] = css.split(' ');
    const length = (value: string, whole: number) =>
      value === 'auto' ? null : value.endsWith('%') ? (parseFloat(value) / 100) * whole : parseFloat(value);
    const [w, h] = [length(x, box.width), length(y, box.height)];
    return [
      w ?? (h === null ? naturalWidth : (h * naturalWidth) / naturalHeight),
      h ?? (w === null ? naturalHeight : (w * naturalHeight) / naturalWidth)
    ];
  };

  /** The pictures behind a box, the first on top, as they are for the gradients. */
  const backgroundsOf = (style: CSSStyleDeclaration, box: DOMRect): Background[] => {
    const [sizes, places, repeats] = [style.backgroundSize, style.backgroundPosition, style.backgroundRepeat].map(
      split
    );
    return split(style.backgroundImage)
      .flatMap((layer, i) => {
        // Each layer has the size, place and repeat of its turn; a gradient, the grain, or one still to come is none.
        const url = layer.match(/^url\("(.*)"\)$/su)?.[1];
        const image = url === undefined || url.includes('feTurbulence') ? null : loaded(url);
        if (!image) return [];
        const [w, h] = sizeOf(sizes[i % sizes.length], image, box);
        const [x, y] = places[i % places.length]
          .split(' ')
          .map((value, axis) =>
            value.endsWith('%')
              ? (parseFloat(value) / 100) * (axis === 0 ? box.width - w : box.height - h)
              : parseFloat(value)
          );
        const id = pictured(image, new DOMRect(0, 0, w, h), tintOf(style));
        const repeat = !repeats[i % repeats.length].startsWith('no-repeat');
        return id ? [{ id, at: rounds(box.x + x, box.y + y, w, h), repeat }] : [];
      })
      .reverse();
  };

  // Only what a box has is kept, so the many that are plain stay small.
  const paint = (style: CSSStyleDeclaration, box: DOMRect, space: Space): Node => {
    const [left, top] = [place(space, box.x), place(space, box.y)];
    const [right, bottom] = [place(space, box.right), place(space, box.bottom)];
    const shadows = style.boxShadow === 'none' ? [] : shadowsOf(style.boxShadow);
    const [r, e] = [radiiOf(style, box), edgesOf(style)];
    const bg = style.backgroundImage.includes('url(') && style.maskImage === 'none' ? backgroundsOf(style, box) : [];
    return {
      b: rounds(left, top, right - left, bottom - top),
      ...fillOf(style, box),
      ...(bg.length > 0 && { bg }),
      ...(style.maskImage.includes('gradient') && { m: gradientsOf(style.maskImage, box) }),
      ...(r && { r }),
      ...(e && { e }),
      ...(shadows.length > 0 && { sh: shadows }),
      ...(Number(style.opacity) < 1 && { o: round(Number(style.opacity)) })
    };
  };

  /** A `::before` or `::after` that is placed and painted, as a tab's underline is. */
  const pseudo = (element: Element, which: '::before' | '::after', box: DOMRect, space: Space): Node | null => {
    const style = getComputedStyle(element, which);
    if (['none', 'normal'].includes(style.content) || style.display === 'none' || style.position !== 'absolute')
      return null;
    const [w, h] = [parseFloat(style.width), parseFloat(style.height)];
    if (!(w > 0 && h > 0)) return null;
    const own = getComputedStyle(element);
    const x = box.x + parseFloat(own.borderLeftWidth) + parseFloat(style.left);
    const y = box.y + parseFloat(own.borderTopWidth) + parseFloat(style.top);
    const warp = warpOf(style);
    const node = paint(style, new DOMRect(x, y, w, h), space);
    if (!warp.isIdentity) node.p = { m: [warp.a, warp.b, warp.c, warp.d] };
    return node.f || node.e || node.g || node.bg || node.sh ? node : null;
  };

  /** `clip-path: inset()`, in pixels, the only cut the apps make. */
  const insetOf = (css: string, box: DOMRect): Pose['inset'] | undefined => {
    const inner = css.match(/^inset\((.*)\)$/u)?.[1];
    if (inner === undefined) return undefined;
    const [sides, radius = '0'] = inner.split(' round ');
    // Each is a length, a share or, in `calc()`, a sum of the two.
    const pixels = (value: string, size: number) =>
      [...value.matchAll(/([+-]?) ?(-?[\d.]+(?:e-?\d+)?)(px|%)/gu)].reduce(
        (sum, [, sign, amount, unit]) =>
          sum + (sign === '-' ? -1 : 1) * Number(amount) * (unit === '%' ? size / 100 : 1),
        0
      );
    const [top, right = top, bottom = top, left = right] = sides.match(/calc\([^)]*\)|\S+/gu) ?? ['0px'];
    return [
      [pixels(top, box.height), pixels(right, box.width), pixels(bottom, box.height), pixels(left, box.width)],
      parseFloat(radius)
    ];
  };

  // None for an element that is neither turned, scaled, blurred nor cut.
  const poseOf = (style: CSSStyleDeclaration, own: DOMMatrix, box: DOMRect): Pose | undefined => {
    const blur = parseFloat(style.filter.match(/blur\(([\d.]+)px\)/u)?.[1] ?? '0');
    const inset = insetOf(style.clipPath, box);
    if (own.isIdentity && blur === 0 && !inset) return undefined;
    return {
      ...(!own.isIdentity && { m: [own.a, own.b, own.c, own.d] }),
      ...(blur > 0 && { blur }),
      ...(inset && { inset })
    };
  };

  /** The space inside an element: its parent's, turned and scaled as it is itself about its middle. */
  const spaceIn = (space: Space, style: CSSStyleDeclaration, own: DOMMatrix, box: DOMRect): Space => {
    const still = space.still && style.transform === 'none' && style.translate === 'none' && own.isIdentity;
    if (own.isIdentity) return { ...space, still };
    const middle = space.from.transformPoint(new DOMPoint(box.x + box.width / 2, box.y + box.height / 2));
    const to = space.to.translate(middle.x, middle.y).multiply(own).translate(-middle.x, -middle.y);
    return { to, from: to.inverse(), still };
  };

  /** What an element's `filter` does to its colours, blurring aside, which is its pose's. */
  const tintOf = ({ filter }: CSSStyleDeclaration) =>
    (filter.match(/(?:grayscale|brightness|contrast|saturate|sepia|invert|hue-rotate)\([^)]*\)/gu) ?? []).join(' ');

  /** Keeps a picture as it is shown now, sharp enough to be drawn four times its size, and gives its name. */
  const pictured = (
    element: HTMLImageElement | HTMLVideoElement | HTMLCanvasElement,
    box: DOMRect,
    tint: string
  ): string | null => {
    const still = element instanceof HTMLImageElement;
    const key = still ? `${element.currentSrc} ${Math.ceil(box.width / 64)} ${tint}` : '';
    const pictures = globalThis.filmPictures ?? new Map<string, string>();
    globalThis.filmPictures = pictures;
    const known = pictures.get(key);
    if (still && known) return known;
    const natural = still
      ? [element.naturalWidth, element.naturalHeight]
      : element instanceof HTMLVideoElement
        ? [element.videoWidth, element.videoHeight]
        : [element.width, element.height];
    if (natural.includes(0)) return null;
    const vector = still && /svg/iu.test(element.currentSrc);
    const by = Math.max(box.width / natural[0], box.height / natural[1]) * 4;
    const scale = vector ? by : Math.min(1, by);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(natural[0] * scale));
    canvas.height = Math.max(1, Math.round(natural[1] * scale));
    const context = canvas.getContext('2d')!;
    if (tint) context.filter = tint;
    context.drawImage(element, 0, 0, canvas.width, canvas.height);
    // A large picture that changes with each frame, as a scan flown through does, is over a megabyte each time: as a
    // JPEG a sixth of that, and no different to look at. One seen through anywhere has to stay as it is.
    const heavy = !still && canvas.width * canvas.height > 500_000;
    const opaque = () => {
      const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
      for (let i = 3; i < data.length; i += 4) if (data[i] < 255) return false;
      return true;
    };
    const url = heavy && opaque() ? canvas.toDataURL('image/jpeg', 0.95) : canvas.toDataURL('image/png');
    let hash = 5381;
    for (let i = 0; i < url.length; i++) hash = (hash * 33 + url.charCodeAt(i)) | 0;
    const id = `${(hash >>> 0).toString(36)}-${url.length.toString(36)}`;
    if (still) pictures.set(key, id);
    globalThis.filmNew = (globalThis.filmNew ?? new Map<string, string>()).set(id, url);
    return id;
  };

  const FITS = new Map([
    ['cover', 'xMidYMid slice'],
    ['contain', 'xMidYMid meet']
  ]);

  /** What is inside a box that isn't elements: a picture, an SVG's drawings, or what a control says. */
  const contentOf = (
    element: Element,
    style: CSSStyleDeclaration,
    box: DOMRect,
    space: Space
  ): Partial<Node> | null => {
    if (element instanceof SVGSVGElement) {
      const { t, v } = drawn(element, space, 1, { t: [], v: [] });
      // An icon keeps to whole pixels with its box.
      if (space.still)
        for (const drawing of v) {
          drawing.m[4] = round(drawing.m[4] + snap(box.x) - box.x);
          drawing.m[5] = round(drawing.m[5] + snap(box.y) - box.y);
        }
      return { ...(t.length > 0 && { t }), ...(v.length > 0 && { v }) };
    }
    if (
      element instanceof HTMLImageElement ||
      element instanceof HTMLVideoElement ||
      element instanceof HTMLCanvasElement
    ) {
      const id = style.opacity === '0' ? null : pictured(element, box, tintOf(style));
      return id ? { img: { id, fit: FITS.get(style.objectFit) ?? 'xMidYMid slice' } } : {};
    }
    if (element instanceof HTMLInputElement && element.type === 'checkbox' && style.appearance === 'auto')
      return tickBoxOf(element, style, box);
    return isControl(element) ? controlText(element, box, space) : null;
  };

  /** A tick box as the browser draws it, where the page leaves it to: its box, and the tick once it is on. */
  const tickBoxOf = (element: HTMLInputElement, style: CSSStyleDeclaration, box: DOMRect): Partial<Node> => {
    const dark = style.colorScheme.includes('dark');
    const [inside, edge]: [Rgba, Rgba] = dark
      ? [
          [59, 59, 59, 1],
          [133, 133, 133, 1]
        ]
      : [
          [255, 255, 255, 1],
          [118, 118, 118, 1]
        ];
    const r: Node['r'] = [2, 2, 2, 2];
    const side = { w: 1, c: edge, dashed: false };
    if (!element.checked) return { r, f: inside, e: [side, side, side, side] };
    const m: Drawing['m'] = [box.width / 14, 0, 0, box.height / 14, box.x, box.y];
    const d = 'M2 7.8L3.6 6.2L5.5 8.1L10.3 2.1L12.1 3.5L5.7 11.4Z';
    const tick = { d, m, fill: inside, stroke: null, sw: 0, cap: 'butt', join: 'miter', o: 1 };
    return { r, f: style.accentColor === 'auto' ? [0, 117, 255, 1] : rgba(style.accentColor), v: [tick] };
  };

  /** The logos: how far through their own animations they are, as their films draw them themselves. */
  const logoOf = (element: Element): Pick<Node, 'special' | 'at'> | null => {
    if (element.classList.contains('brand-mark-fill')) {
      const sway = element.getAnimations().find(animation => 'animationName' in animation);
      return { special: 'brand-mark', at: Number(sway?.currentTime ?? 0) / 1000 };
    }
    const x1 = element.querySelector(':scope > defs > linearGradient[id$="-fill"]')?.getAttribute('x1');
    if (x1 === null || x1 === undefined || !element.querySelector(':scope [id$="-bristles"]')) return null;
    return { special: 'brushed', at: globalThis.filmBrush ?? 0 };
  };

  interface Layer {
    z: number;
    node: Node;
  }

  /** How far to the front the foremost of some elements is. */
  const heights = new WeakMap<Node[], number>();
  const layersIn = new WeakMap<Node[], Layer[]>();

  // How far to the front an element is painted, among those beside it: by its own `z-index`, or else a placed element is
  // painted over those that aren't, wherever it is among them. One that only holds others, as what opens over the page is
  // held at its end, is as high as they are.
  const heightOf = (element: Element, node: Node): number => {
    const { position, zIndex } = getComputedStyle(element);
    const placed = position === 'static' ? 0 : 0.25;
    if (zIndex !== 'auto') return Number(zIndex) || placed;
    const holds = PAINTS.every(part => part === 'k' || node[part] === undefined);
    return Math.max(placed, holds && node.k ? (heights.get(node.k) ?? 0) : 0);
  };

  /**
   * What an element is painted as, among those beside it: itself, or what it holds, each at its own height, where it is
   * no more than a box around things of different heights and so keeps none of them together.
   */
  const layersOf = (element: Element, node: Node): Layer[] => {
    const own = [{ z: heightOf(element, node), node }];
    const { kids = [], ...rest } = { kids: node.k, ...node, k: undefined };
    const plain = Object.entries(rest).every(([part, value]) => part === 'b' || value === undefined);
    const { position, zIndex, isolation } = getComputedStyle(element);
    const held = layersIn.get(kids);
    if (!held || !plain || position !== 'static' || zIndex !== 'auto' || isolation !== 'auto') return own;
    return held.some(({ z }) => z !== held[0].z) ? held : own;
  };

  /** What is painted inside an element, from the back to the front, and its own lines of text. */
  /** A numbered list's own number, which ends where its item begins, on the line of the item's first words. */
  const numberOf = (item: Element, { x }: DOMRect, first: Text): Text => {
    const style = getComputedStyle(item, '::marker');
    const list = item.parentElement;
    const before = [...(list?.children ?? [])].indexOf(item);
    const s = `${(list instanceof HTMLOListElement ? list.start : 1) + before}.`;
    const wide = (text: string) => fontOf(style).measureText(text).width;
    const left = x - wide(`${s} `);
    const xs = [...s].map((_, at) => round(left + wide(s.slice(0, at))));
    return {
      ...lineText(item, { s, xs, top: 0, right: x }, page),
      y: first.y,
      weight: Number(style.fontWeight),
      c: rgba(style.color)
    };
  };

  /** The triangle before what a `<summary>` says, which points down once what it opens is open, as the browser draws it. */
  const twistOf = (item: Element, open: boolean, first: Text): Drawing => {
    const { color, fontSize } = getComputedStyle(item);
    const size = parseFloat(fontSize);
    const m: Drawing['m'] = [size * 0.66, 0, 0, size * 0.66, first.xs[0] - size * 1.06, first.y - size * 0.66];
    const d = open ? 'M0 0.07L0.5 0.93L1 0.07Z' : 'M0 0L0.86 0.5L0 1Z';
    return { d, m, fill: rgba(color), stroke: null, sw: 0, cap: 'butt', join: 'miter', o: 1 };
  };

  /** What an element holds, in the order it is painted: what goes before and after it, its own words, and its elements. */
  const childrenOf = (
    element: Element,
    box: DOMRect,
    space: Space,
    hidden: boolean,
    inside: boolean
  ): Pick<Node, 't' | 'v' | 'k'> => {
    const layers: Layer[] = [];
    const texts: Text[] = [];
    for (const which of ['::before', '::after'] as const) {
      const extra = hidden ? null : pseudo(element, which, box, space);
      if (extra) layers.push({ z: which === '::before' ? -0.5 : 0.5, node: extra });
    }
    for (const child of element.childNodes) {
      // Its own words are lines of its own, and each element in it a layer.
      if (child instanceof globalThis.Text && !hidden) texts.push(...textsOf(child, element, space));
      const node = child instanceof Element ? visit(child, space, inside) : null;
      if (!node || !(child instanceof Element)) continue;
      layers.push(...layersOf(child, node));
    }
    const { display, listStyleType } = getComputedStyle(element);
    if (display === 'list-item' && listStyleType === 'decimal' && texts.length > 0)
      texts.push(numberOf(element, box, texts[0]));
    const twists = display === 'list-item' && listStyleType.startsWith('disclosure-') && texts.length > 0;
    const v = twists && [twistOf(element, listStyleType === 'disclosure-open', texts[0])];
    const kids = layers.sort((a, b) => a.z - b.z).map(({ node }) => node);
    heights.set(kids, layers.at(-1)?.z ?? 0);
    layersIn.set(kids, layers);
    return { ...(texts.length > 0 && { t: texts }), ...(v && { v }), ...(kids.length > 0 && { k: kids }) };
  };

  const PAINTS = ['f', 'g', 'bg', 'e', 'sh', 't', 'v', 'img', 'special', 'k'] as const;
  const UNSEEN = ['SCRIPT', 'STYLE', 'LINK', 'NOSCRIPT', 'TEMPLATE'];

  const MODAL = ['dialog', 'alert-dialog', 'sheet', 'drawer']
    .map(name => `[data-slot="${name}-content"]`)
    // The sidebar on a phone, in a sheet of its own.
    .concat('[data-slot="sidebar"][data-mobile="true"]')
    .join();
  const POPUP = ['dropdown-menu', 'dropdown-menu-sub', 'context-menu', 'context-menu-sub', 'select', 'combobox']
    .concat('popover', 'hover-card', 'tooltip', 'toast', 'menubar')
    .map(name => `[data-slot="${name}-content"]`)
    // What hangs over a chart, and what is being dragged.
    .concat('.recharts-tooltip-wrapper', '.lineup-ghost')
    .join();
  const USED = 'button, a, input, textarea, select, [role="button"], [role="tab"], [role="radio"], [role="option"]';
  const SURFACE = /(?:^|\s)bg-(?:card|background|sidebar|muted|secondary|canvas)(?:\/\d+)?(?=\s|$)/u;

  /** Whether an element is a surface that others lie on: by its place in the design system, or its size and colour. */
  const surfaceOf = (element: Element, node: Node, { width, height }: DOMRect): Node['s'] | undefined => {
    if (element.matches(MODAL)) return 'modal';
    if (element === document.body || element.matches('[data-slot$="-overlay"], [data-slot="card"]')) return 'panel';
    // The about page's sky is its picture, not what that lies on.
    if (element.matches('.about-hero-sky')) return undefined;
    if (!(node.f || node.g || node.e || node.sh) || element.closest(`${POPUP}, ${USED}`)) return undefined;
    // One of a list's rows, which the list gives the card's colour; one that is picked is tinted, and keeps that.
    if (element.parentElement?.getAttribute('class')?.includes('[&>*]:bg-card') && !element.matches('[data-picked]'))
      return 'panel';
    // What holds a picture's place is the picture, until it comes.
    if (/(?:^|\s)(?:aspect-|h-\d+ w-\d)/u.test(element.className)) return undefined;
    if (width > innerWidth * 0.95 && height > innerHeight * 0.95) return 'panel';
    const framed = node.e?.every(({ w, c, dashed }) => w > 0 && c[3] > 0 && !dashed) ?? false;
    const tinted = SURFACE.test(element.getAttribute('class') ?? '');
    const on = element.parentElement?.closest(`${MODAL}, [data-slot="card"], .bg-card`)?.getBoundingClientRect();
    const across = on !== undefined && width > on.width * 0.9;
    // A bar or strip along a whole side of the window.
    const along = width > innerWidth * 0.95 || height > innerHeight * 0.9;
    return (width >= 120 && height >= 64 && (framed || tinted)) || (tinted && (across || along)) ? 'panel' : undefined;
  };

  /** Whether an element is folded away, in a `<details>` that isn't open: laid out all the same, and not painted. */
  const folded = ({ parentElement: fold, tagName }: Element) =>
    fold instanceof HTMLDetailsElement && !fold.open && tagName !== 'SUMMARY';

  /** Whether an element isn't there to be seen: switched off, folded, or kept for assistive technology only. */
  const unseen = (element: Element, style: CSSStyleDeclaration, box: DOMRect) =>
    style.display === 'none' ||
    folded(element) ||
    (box.width <= 1 && box.height <= 1 && style.position === 'absolute' && !named.has(element));

  /** An element and all it holds, or null where nothing of it shows. */
  const visit = (element: Element, outer: Space, inside = whole): Node | null => {
    const shown = inside || named.has(element);
    if (!shown && !around.has(element)) return null;
    if ((element instanceof HTMLElement && 'filmSkip' in element.dataset) || UNSEEN.includes(element.tagName))
      return null;
    const style = getComputedStyle(element);
    const covered = element.getBoundingClientRect();
    if (unseen(element, style, covered)) return null;
    const hidden = style.visibility === 'hidden';
    const own = element instanceof SVGElement ? new DOMMatrix() : warpOf(style);
    const space = spaceIn(outer, style, own, covered);
    const box = unwarp(space, covered);
    const node: Node = hidden ? { b: [box.x, box.y, box.width, box.height] } : paint(style, box, space);
    const name = named.get(element);
    if (name) node.n = name;
    const pose = poseOf(style, own, box);
    if (pose) node.p = pose;
    const surface = hidden || element instanceof SVGElement ? undefined : surfaceOf(element, node, covered);
    if (surface) node.s = surface;
    const cut = style.overflowX !== 'visible' || style.overflowY !== 'visible';
    if (cut && !(element instanceof SVGElement)) node.clip = true;
    const logo = logoOf(element);
    const content = hidden || logo ? {} : contentOf(element, style, box, space);
    Object.assign(node, logo, content ?? childrenOf(element, box, space, hidden || !shown, shown));
    return shows(node, covered) ? node : null;
  };

  /** Whether a box is kept: one that paints nothing, holds nothing and isn't asked for by name is only layout. */
  const shows = (node: Node, { left, right, top, bottom }: DOMRect) => {
    if (node.n) return true;
    const away = right < 0 || bottom < 0 || left > innerWidth || top > innerHeight;
    return PAINTS.some(part => node[part] !== undefined) && !(away && node.clip);
  };

  // Nothing, where none of its parts are there yet.
  const root = visit(document.body, page) ?? { b: [0, 0, 0, 0] };
  root.b = [0, 0, innerWidth, innerHeight];
  probe.remove();
  return root;
}
