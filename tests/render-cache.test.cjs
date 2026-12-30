const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'PatternStudio_v0.2.html'), 'utf8');
const core = html.slice(html.indexOf('const SIZE='), html.indexOf('let state;')) +
  html.slice(html.indexOf('function rng('), html.indexOf('function persist()'));
// Rendering and frame scheduling live in one HTML file; provide browser stubs
// for the latter while exercising the real geometry functions.
const api = vm.runInNewContext(core + ';({newLayer,newTypedLayer,normalize,prepareAiCandidate,aiDocumentDiff,svgMarkup,alignTileEdges,circleSpacingMin,fitCircleToCanvas,lineControls,setLineControl,layerGeometryCache,divisionPathCache})');
const presetCore = html.slice(html.indexOf('const layerPresets='), html.indexOf('function addLayer('));
const presets = vm.runInNewContext(core + presetCore + ';({layerPresets,makeAddedLayer,normalize,layerGeometry})');

test('preset previews use reproducible editable geometry that survives JSON and style edits', () => {
  for (const type of ['linePattern', 'mesh', 'circle']) {
    const geometries = new Set();
    for (const preset of presets.layerPresets[type]) {
      const preview = presets.makeAddedLayer(type, 1, preset);
      const added = presets.makeAddedLayer(type, 2, preset);
      const geometry = presets.layerGeometry(preview);
      assert.equal(presets.layerGeometry(added), geometry);
      geometries.add(geometry);
      const loaded = presets.normalize(JSON.parse(JSON.stringify({version: 1, layers: [added]}))).layers[0];
      assert.equal(loaded.seed, preset.values.seed);
      assert.equal(presets.layerGeometry(loaded), geometry);
      Object.assign(loaded, {stroke: '#ff4488', width: 12, outline: true, outlineWidth: 3, shadow: true});
      assert.equal(presets.layerGeometry(loaded), geometry);
    }
    assert.equal(geometries.size, presets.layerPresets[type].length);
  }
});

test('seamless mirror tile preserves legacy documents, seed and preview/export dimensions', () => {
  const layer = api.newTypedLayer('mesh', 1);
  Object.assign(layer, {seed: 98765, meshJitter: 70, shadow: true});
  const oldDoc = {version: 1, background: '#ffffff', transparent: false, layers: [layer]};
  const oldSvg = api.svgMarkup(oldDoc);
  assert.equal(api.svgMarkup(api.normalize(JSON.parse(JSON.stringify(oldDoc)))), oldSvg);
  const doc = api.normalize({...oldDoc, seamless: true});
  assert.equal(doc.seamless, true);
  assert.equal(doc.layers[0].seed, 98765);
  const tile = api.svgMarkup(doc), preview = api.svgMarkup(doc, true);
  assert.match(tile, /viewBox="0 0 1440 1440"/);
  assert.match(preview, /viewBox="0 0 2880 2880"/);
  assert.equal((tile.match(/href="#seamless-source"/g) || []).length, 8);
  assert.equal((preview.match(/href="#seamless-tile"/g) || []).length, 8);
  assert.match(tile, /translate\(1440 0\) scale\(-1 1\)/);
  assert.match(tile, /translate\(0 1440\) scale\(1 -1\)/);
  assert.equal(api.svgMarkup(api.normalize(JSON.parse(JSON.stringify(doc)))), tile);
  assert.equal(api.svgMarkup({...doc, seamless: false}), oldSvg);
});

test('PNG tile edge correction copies both colors and transparency', () => {
  const size = 4, pixels = Array.from({length: size}, (_, y) => Array.from({length: size}, (_, x) => [x, y, x+y, 100+x+y]));
  const ctx = {
    getImageData(x,y,w,h) { return {data: Array.from({length:h}, (_, row) => Array.from({length:w}, (_, col) => [...pixels[y+row][x+col]]))}; },
    putImageData(image,x,y) { image.data.forEach((row,dy) => row.forEach((color,dx) => { pixels[y+dy][x+dx] = color; })); },
  };
  api.alignTileEdges(ctx,size);
  for(let i=0;i<size;i++){
    assert.deepEqual(pixels[i][0],pixels[i][size-1]);
    assert.deepEqual(pixels[0][i],pixels[size-1][i]);
  }
});

function uncached(doc) {
  api.layerGeometryCache.clear();
  api.divisionPathCache.clear();
  return api.svgMarkup(doc);
}

test('AI review compares normalized changes without mutating the project or losing an omitted seed', () => {
  const line = api.newTypedLayer('line', 1);
  Object.assign(line, {name:'線', seed:98765, columns:3, rows:2, positionJitter:25});
  const current = api.normalize({version:1, background:'#ffffff', layers:[line]});
  const original = JSON.stringify(current), response = JSON.parse(original);
  response.layers[0].stroke = '#ff3388';
  delete response.layers[0].seed;
  response.layers[0].unrecognized = 'ignored';
  const result = api.prepareAiCandidate('```json\n'+JSON.stringify(response)+'\n```',current);
  assert.equal(JSON.stringify(current), original);
  assert.equal(result.candidate.layers[0].seed, 98765);
  assert.ok(result.notes.some(note=>note.includes('seed')));
  assert.ok(result.notes.some(note=>note.includes('unrecognized')));
  const changes = api.aiDocumentDiff(current,result.candidate);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].key, 'stroke');
  assert.equal(changes[0].before, line.stroke);
  assert.equal(changes[0].after, '#ff3388');
  assert.equal(uncached(api.normalize(JSON.parse(JSON.stringify(result.candidate)))), uncached(result.candidate));
});

test('AI review rejects unsafe seed omissions and exposes reorder, additions and changed seeds', () => {
  const a=api.newTypedLayer('mesh',1),b=api.newTypedLayer('circle',2);
  Object.assign(a,{name:'網',seed:123}); Object.assign(b,{name:'円',seed:456});
  const current=api.normalize({version:1,layers:[a,b]});
  const reordered=JSON.parse(JSON.stringify(current));reordered.layers.reverse();
  delete reordered.layers[0].seed;
  const result=api.prepareAiCandidate(JSON.stringify(reordered),current);
  assert.equal(result.candidate.layers[0].seed,456);
  const changes=api.aiDocumentDiff(current,result.candidate);
  assert.ok(changes.some(c=>c.key==='seed'));
  assert.ok(changes.some(c=>c.key==='name'));
  const added=JSON.parse(JSON.stringify(current));added.layers.push({...a,name:'新しい網'});delete added.layers[2].seed;
  assert.throws(()=>api.prepareAiCandidate(JSON.stringify(added),current),/seedがありません/);
  added.layers[2].seed=-1;
  assert.throws(()=>api.prepareAiCandidate(JSON.stringify(added),current),/seedは/);
  added.layers[2].seed=789;
  const newCandidate=api.prepareAiCandidate(JSON.stringify(added),current).candidate;
  assert.ok(api.aiDocumentDiff(current,newCandidate).some(c=>c.key==='レイヤー'&&c.after.seed===789));
  assert.throws(()=>api.prepareAiCandidate('{not json',current),/JSONを読み取れません/);
});

test('circle spacing controls allow positive values while legacy negative and zero values round-trip', () => {
  const circle = api.newTypedLayer('circle', 1);
  assert.equal(api.circleSpacingMin(circle, 'spacingX'), 1);
  Object.assign(circle, {seed: 4103, cx: 620, cy: 620, rows: 3, columns: 3,
    spacingX: -125, spacingY: -90, positionJitter: 20});
  const doc = {version: 1, background: '#ffffff', transparent: false, layers: [circle]};
  const svg = uncached(doc);
  const loaded = api.normalize(JSON.parse(JSON.stringify(doc)));
  assert.equal(loaded.layers[0].spacingX, -125);
  assert.equal(loaded.layers[0].spacingY, -90);
  assert.equal(loaded.layers[0].seed, 4103);
  assert.equal(api.circleSpacingMin(loaded.layers[0], 'spacingX'), -720);
  assert.equal(uncached(loaded), svg);
  loaded.layers[0].spacingX = 0;
  assert.equal(api.circleSpacingMin(loaded.layers[0], 'spacingX'), 0);
  loaded.layers[0].spacingX = 1;
  assert.equal(api.circleSpacingMin(loaded.layers[0], 'spacingX'), 1);
});

test('fitting circles respects chosen counts and preserves size, style and seed', () => {
  const circle = api.newTypedLayer('circle', 1);
  Object.assign(circle, {seed: 4321, radius: 42, columns: 4, rows: 3,
    cx: 600, cy: 600, spacingX: -120, spacingY: -150, positionJitter: 20});
  const saved = {version: 1, background: '#ffffff', layers: [circle]};
  const oldSvg = uncached(saved);
  const loaded = api.normalize(JSON.parse(JSON.stringify(saved)));
  assert.equal(uncached(loaded), oldSvg);
  api.fitCircleToCanvas(loaded.layers[0]);
  const fitted = loaded.layers[0];
  assert.equal(fitted.columns, 4); assert.equal(fitted.rows, 3);
  assert.equal(fitted.spacingX, 180); assert.equal(fitted.spacingY, 240);
  assert.equal(fitted.cx, 90); assert.equal(fitted.cy, 120);
  assert.equal(fitted.radius, 42); assert.equal(fitted.seed, 4321);
  assert.equal(fitted.positionJitter, 20);
  const fittedSvg = uncached(loaded);
  assert.equal(uncached(api.normalize(JSON.parse(JSON.stringify(loaded)))), fittedSvg);
  const single = api.newTypedLayer('circle', 1);
  api.fitCircleToCanvas(single);
  assert.ok(single.columns > 1 && single.rows > 1);
  assert.equal(single.seed, api.newTypedLayer('circle', 1).seed);
});

test('line controls preserve legacy SVG until edited and retain the endpoint format and seed', () => {
  const line = api.newTypedLayer('line', 1);
  Object.assign(line, {x1: 573, y1: 67, x2: 121, y2: 444, seed: 98765,
    columns: 3, rows: 2, positionJitter: 20});
  const doc = {version: 1, background: '#ffffff', transparent: false, layers: [line]};
  const svg = uncached(doc), loaded = api.normalize(JSON.parse(JSON.stringify(doc)));
  const original = JSON.stringify(loaded.layers[0]);
  const p = api.lineControls(loaded.layers[0]);
  assert.equal(p.centerX, 347);
  assert.equal(p.centerY, 255.5);
  assert.equal(JSON.stringify(loaded.layers[0]), original);
  assert.equal(uncached(loaded), svg);
  const edited = loaded.layers[0];
  api.setLineControl(edited, 'angle', 45);
  api.setLineControl(edited, 'length', 200);
  api.setLineControl(edited, 'centerX', 400);
  api.setLineControl(edited, 'centerY', 380);
  const result = api.lineControls(edited);
  assert.ok(Math.abs(result.length - 200) < 2);
  assert.ok(Math.abs(result.angle - 45) < 1);
  assert.ok(Math.abs(result.centerX - 400) < 1 && Math.abs(result.centerY - 380) < 1);
  assert.equal(edited.seed, 98765);
  assert.equal(edited.columns, 3);
  const editedSvg = uncached(loaded);
  assert.equal(uncached(api.normalize(JSON.parse(JSON.stringify(loaded)))), editedSvg);
  assert.equal(api.setLineControl(edited, 'centerX', 0), true);
  for (const key of ['x1','x2','y1','y2']) assert.ok(edited[key] >= 0 && edited[key] <= 720);
});

test('cached SVG matches fresh rendering after geometry and style edits', () => {
  for (const type of ['wave', 'line', 'linePattern', 'circle', 'mesh']) {
    for (const visualSpacing of [false, true]) {
      const layer = type === 'wave' ? api.newLayer() : api.newTypedLayer(type, 1);
      Object.assign(layer, {
        visualSpacing, seed: 8123, width: 13, outline: true, outlineWidth: 4,
        shadow: true, divisionDirection: 'grid', divisionShape: 'organic',
        divisionJunction: 65, meshJunction: 60, meshDensity: 6,
        divisionsX: 8, divisionsY: 7,
      });
      const other = api.newTypedLayer('circle', 2);
      const doc = {version: 1, background: '#fefffa', transparent: false, layers: [layer, other]};
      uncached(doc);
      for (const change of [
        {width: 3}, {width: 22, stroke: '#abcdef'}, {outline: false},
        {outline: true, outlineWidth: 11}, {seed: 42}, {amplitude: 31},
        {divisionJitter: 50, meshJitter: 80}, {shadowBlur: 6, opacity: 65},
      ]) {
        Object.assign(layer, change);
        const cached = api.svgMarkup(doc);
        assert.equal(cached, uncached(doc), `${type}, visualSpacing=${visualSpacing}`);
      }
      const loaded = api.normalize(JSON.parse(JSON.stringify(doc)));
      assert.equal(api.svgMarkup(loaded), uncached(loaded));
    }
  }
});

test('grid paths are reused for width changes unless geometry depends on width', () => {
  const l = api.newTypedLayer('linePattern', 1);
  Object.assign(l, {divisionDirection: 'grid', divisionShape: 'organic', divisionJunction: 80, visualSpacing: false});
  const doc = {background: '#ffffff', transparent: false, layers: [l]};
  uncached(doc);
  const entry = [...api.divisionPathCache.values()][0];
  assert.ok(entry.markup.length);
  l.width++;
  api.svgMarkup(doc);
  assert.equal([...api.divisionPathCache.values()][0], entry);
  l.visualSpacing = true;
  api.svgMarkup(doc);
  const count = api.divisionPathCache.size;
  l.width++;
  api.svgMarkup(doc);
  assert.equal(api.divisionPathCache.size, count + 1);
  assert.equal(api.svgMarkup(doc), uncached(doc));
});

test('legacy junction values round-trip without adding junction geometry', () => {
  for (const type of ['line', 'linePattern', 'mesh']) {
    const layer = api.newTypedLayer(type, 1);
    Object.assign(layer, {seed: 321, divisionDirection: 'grid', divisionShape: 'organic', meshDensity: 6, meshJunction: 0, divisionJunction: 0});
    const plain = api.svgMarkup({background: '#ffffff', transparent: false, layers: [layer]});
    layer.meshJunction = 73;
    layer.divisionJunction = 81;
    const doc = api.normalize({version: 1, background: '#ffffff', layers: [layer]});
    assert.equal(doc.layers[0].meshJunction, 73);
    assert.equal(doc.layers[0].divisionJunction, 81);
    assert.equal(api.svgMarkup(doc), plain);
    assert.equal(api.svgMarkup(api.normalize(JSON.parse(JSON.stringify(doc)))), plain);
    assert.ok(!plain.includes('data-junction'));
    assert.equal(doc.layers[0].seed, 321);
  }
});

test('legacy divided lines migrate to line patterns without changing SVG', () => {
  for (const shape of ['straight', 'regular', 'organic']) {
    for (const direction of ['vertical', 'horizontal', 'grid']) {
      const layer = api.newTypedLayer('line', 1);
      Object.assign(layer, {lineMode: 'division', divisionShape: shape, divisionDirection: direction,
        divisionsX: 6, divisionsY: 7, seed: 8123, width: 12, outline: true, shadow: true});
      const oldDoc = {version: 1, background: '#ffffff', transparent: false, layers: [layer]};
      const oldSvg = api.svgMarkup(oldDoc);
      const migrated = api.normalize(JSON.parse(JSON.stringify(oldDoc)));
      assert.equal(migrated.layers[0].type, 'linePattern');
      assert.equal(migrated.layers[0].seed, 8123);
      assert.equal(api.svgMarkup(migrated), oldSvg);
      assert.equal(api.svgMarkup(api.normalize(JSON.parse(JSON.stringify(migrated)))), oldSvg);
    }
  }
  const placed = api.newTypedLayer('line', 1);
  assert.equal(placed.lineMode, 'repeat');
  assert.equal(api.normalize({version: 1, layers: [placed]}).layers[0].type, 'line');
  assert.equal(api.newTypedLayer('linePattern', 1).lineMode, 'division');
});

test('old mesh keeps its legacy rendering and new mesh uses natural curves', () => {
  const oldMesh = api.newTypedLayer('mesh', 1);
  delete oldMesh.meshStyle;
  const loaded = api.normalize({version: 1, layers: [oldMesh]}).layers[0];
  assert.equal(loaded.meshStyle, 'legacy');
  assert.equal(api.newTypedLayer('mesh', 1).meshStyle, 'natural');
});

test('preview frames coalesce and latest state is persisted on change or page hide', () => {
  let id = 0, renders = 0;
  const frames = new Map(), timers = new Map(), saved = [], handlers = {};
  const elements = {preview: {set innerHTML(_) { renders++; }}, count: {}, bg: {}, bgHex: {}, transparent: {}, seamless: {}, seamlessInfo: {}, canvasSize: {}};
  const context = {
    state: {background: '#ffffff', transparent: false, layers: [{visible: true}]},
    KEY: 'test', $: key => elements[key], svgMarkup: () => '<svg/>',
    localStorage: {setItem: (_, value) => saved.push(JSON.parse(value))},
    requestAnimationFrame: fn => { const n = ++id; frames.set(n, fn); return n; },
    cancelAnimationFrame: n => frames.delete(n),
    setTimeout: fn => { const n = ++id; timers.set(n, fn); return n; },
    clearTimeout: n => timers.delete(n),
    window: {addEventListener: (name, fn) => { handlers[name] = fn; }},
  };
  vm.createContext(context);
  vm.runInContext(html.slice(html.indexOf('let previewFrame='), html.indexOf('function message(')), context);
  context.schedulePreview(); context.schedulePreview(); context.schedulePreview();
  assert.equal(frames.size, 1);
  assert.equal(renders, 0);
  const [frameId, callback] = [...frames][0]; frames.delete(frameId); callback();
  assert.equal(renders, 1);
  assert.equal(saved.length, 0);
  assert.equal(timers.size, 1);
  context.flushPreview();
  assert.equal(saved.length, 1);
  assert.equal(timers.size, 0);
  context.schedulePreview(); context.state.background = '#123456'; context.flushPreview();
  assert.equal(frames.size, 0);
  assert.equal(saved.at(-1).background, '#123456');
  context.schedulePreview();
  const [nextId, nextCallback] = [...frames][0]; frames.delete(nextId); nextCallback();
  context.state.background = '#abcdef'; handlers.pagehide();
  assert.equal(saved.at(-1).background, '#abcdef');
  assert.equal(timers.size, 0);
});
