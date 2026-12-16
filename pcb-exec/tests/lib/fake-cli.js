'use strict';
/**
 * fake-cli.js — 测试用的假嘉立创 CLI。
 *
 * 它模拟真实 CLI 的 JSON envelope、stdin invoke、doc api、session list，
 * 以及“顶层成功但业务失败”“超时状态未知”等必须拦住的异常。
 * 真实客户端冒烟绝不走这里。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const caps = require('../../scripts/lib/capabilities');

function buildDocs() {
  const docs = {};
  const add = (cls, method) => {
    if (!docs[cls]) docs[cls] = { title: `${cls} fixture`, visibility: 'public', callPath: cls.replace(/^[A-Z]+_/, (m) => m.toLowerCase().replace('_', '_')).replace(/^([A-Z])/, (m) => m.toLowerCase()), methods: [] };
    if (!docs[cls].methods.some((m) => m.name === method)) docs[cls].methods.push({ name: method, visibility: 'public' });
  };
  for (const list of Object.values(caps.REQUIRED)) for (const [cls, method] of list) add(cls, method);
  for (const [cls, method] of caps.OPTIONAL) add(cls, method);
  return docs;
}

const DOCS = buildDocs();

function envJson(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  try { return JSON.parse(raw); } catch (e) { return fallback; }
}

function envList(name) {
  return String(process.env[name] || '').split(',').map((s) => s.trim()).filter(Boolean);
}

function out(value) {
  process.stdout.write(JSON.stringify(value));
}

function log(entry) {
  const file = process.env.FAKE_CLI_CALL_LOG;
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
}

function argValue(args, name) {
  const i = args.indexOf(name);
  return i > -1 ? args[i + 1] : null;
}

function applyEffects(op, code) {
  const effects = envJson('FAKE_CLI_EFFECTS', {});
  const effect = effects[op];
  const project = process.env.FAKE_CLI_PROJECT;
  if (!effect || !project) return;
  const list = Array.isArray(effect) ? effect : [effect];
  for (const e of list) {
    if (!e || !e.file) continue;
    const file = path.isAbsolute(e.file) ? e.file : path.join(project, e.file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (e.mode === 'delete') { try { fs.rmSync(file, { force: true }); } catch (_) { /* 测试夹具 */ } } else if (e.mode === 'write') fs.writeFileSync(file, e.content === undefined ? `${op}\n` : e.content);
    else fs.appendFileSync(file, e.content === undefined ? `${op}:${crypto.createHash('sha256').update(code).digest('hex').slice(0, 8)}\n` : e.content);
  }
}

function defaultIdentity() {
  return envJson('FAKE_CLI_IDENTITY', {
    project: { uuid: 'proj-1', name: 'fixture', path: process.env.FAKE_CLI_PROJECT || null },
    document: { documentType: 3, uuid: 'pcb-1', tabId: 'tab-1', parentProjectUuid: 'proj-1' },
    schematics: [{ uuid: 'sch-1', name: 'Sheet1', page: [{ uuid: 'page-1', name: 'p1' }] }],
    pcbs: [{ uuid: 'pcb-1', name: 'Board' }],
    editorVersion: process.env.FAKE_CLI_VERSION || '4.1.128.fixture',
    isClient: true,
  });
}

/**
 * route.manual 的默认返回体 —— 逐字段抄自 2026-12-15 的真实只读采样
 * （lceda-pro 4.1.128.eafc08c8，系统临时目录合成工程 p34-ratline-sample：
 * 两只 0603 已摆放、无铜，LINK/RETURN 各一条飞线）。
 * 真实 `getRatlines({})` 返回 `{ items, hasMore, nextCursor?, total }`；
 * 客户端源码把每一页原样放进 pages[]，判定交给 lib/ratlines.js。
 * 不许在这里编造字段。
 */
function defaultRouteManual() {
  return envJson('FAKE_CLI_ROUTE_MANUAL', {
    strategy: 'manual-assisted',
    apiPresent: { getRatlines: true, getCalculatingRatlineStatus: true },
    calculatingStatus: 'active',
    calculatingStatusError: null,
    limit: 1000,
    maxPages: 50,
    pages: [
      {
        items: [
          {
            primitiveId: 'ratf9ff5b1523137722e7ce30b208f745605fe8',
            net: 'LINK',
            startId: 'f9ff5b1523137722e7',
            endId: 'ce30b208f745605fe8',
            start: { x: 179.66000000000003, y: 150 },
            end: { x: 320.34, y: 150 },
            length: 140.67999999999998,
            locked: false,
          },
          {
            primitiveId: 'ratf9ff5b1523137722e8ce30b208f745605fe7',
            net: 'RETURN',
            startId: 'f9ff5b1523137722e8',
            endId: 'ce30b208f745605fe7',
            start: { x: 120.33999999999999, y: 150 },
            end: { x: 379.66, y: 150 },
            length: 259.32000000000005,
            locked: false,
          },
        ],
        hasMore: false,
        nextCursor: null,
        total: 2,
      },
    ],
    pageError: null,
    truncated: false,
  });
}

/** 真实采样：已布通工程（p34-ratline-routed）的 getRatlines({}) → items 空、total 0。 */
function routeManualRouted() {
  return {
    strategy: 'manual-assisted',
    apiPresent: { getRatlines: true, getCalculatingRatlineStatus: true },
    calculatingStatus: 'active',
    calculatingStatusError: null,
    limit: 1000,
    maxPages: 50,
    pages: [{ items: [], hasMore: false, nextCursor: null, total: 0 }],
    pageError: null,
    truncated: false,
  };
}

/**
 * boardOutline 分组的默认返回体 —— 逐字段抄自 2026-12-15 的真实只读采样
 * （lceda-pro 4.1.128.eafc08c8，系统临时目录合成工程 p37-f023-routed，500×350mil 矩形板）：
 *   findPrimitives({layers:[11]}) 摘要 type 报 "Region"，bbox 含 10mil 线宽（±5）；
 *   pcb_PrimitivePolyline.get(id).getState_Polygon().getSource() = ["R",0,350,500,350,0,0]。
 * 不许在这里编造字段。
 */
function defaultBoardOutline() {
  return envJson('FAKE_CLI_BOARD_OUTLINE', {
    layerId: 11,
    source: 'PCB_Primitive.findPrimitives + PCB_PrimitivePolyline.getState_Polygon',
    findError: null,
    primitives: [
      {
        primitiveId: '06bf6d5071462681',
        summaryType: 'Region',
        primitiveType: 'Polyline',
        layerId: 11,
        net: '',
        locked: false,
        lineWidth: 10,
        bbox: { left: -5, right: 505, top: 355, bottom: -5 },
        polygonSource: ['R', 0, 350, 500, 350, 0, 0],
      },
    ],
  });
}

/**
 * copper 分组的默认返回体 —— 焊盘几何逐字段抄自 2026-12-15 的真实只读采样
 * （lceda-pro 4.1.128.eafc08c8，系统临时目录合成工程 p38-pad-geometry：
 * R1 = 0603 SMD 两焊盘，J1 = 自定义两脚 through-hole，钻孔 ROUND 30mil）。
 * padSummaries 抄自 findPrimitives({types:['ComponentPad']})（注意类型名不是 'Pad'）。
 * 不许在这里编造字段。
 */
function defaultCopper() {
  const smd = (id, number, net, x) => ({
    id, net, layer: 1, number, x, y: 175, rotation: 0,
    pad: ['RECT', 31.8, 34, 0], hole: null,
    holeOffsetX: 0, holeOffsetY: 0, holeRotation: 0,
    metallization: true, padType: 0, specialPad: [], locked: false,
  });
  const th = (id, number, net, x) => ({
    id, net, layer: 12, number, x, y: 175, rotation: 0,
    pad: ['ELLIPSE', 60, 60], hole: ['ROUND', 30],
    holeOffsetX: 0, holeOffsetY: 0, holeRotation: 90,
    metallization: true, padType: 0, specialPad: [], locked: false,
  });
  const pads = [
    smd('7d9b2f925fd4b0d4e7', '2', 'NET_B', 179.7),
    smd('7d9b2f925fd4b0d4e8', '1', 'NET_A', 120.3),
    th('395b1cdf6640e99be1', '1', 'NET_A', 300),
    th('395b1cdf6640e99be2', '2', 'NET_B', 400),
  ];
  const padSummaries = [
    { primitiveId: '395b1cdf6640e99be1', type: 'ComponentPad', layerId: 12, net: 'NET_A', bbox: { left: 270, right: 330, top: 205, bottom: 145 }, locked: false, componentId: '395b1cdf6640e99b', designator: 'J1' },
    { primitiveId: '395b1cdf6640e99be2', type: 'ComponentPad', layerId: 12, net: 'NET_B', bbox: { left: 370, right: 430, top: 205, bottom: 145 }, locked: false, componentId: '395b1cdf6640e99b', designator: 'J1' },
    { primitiveId: '7d9b2f925fd4b0d4e7', type: 'ComponentPad', layerId: 1, net: 'NET_B', bbox: { left: 163.7845, right: 195.5355, top: 192.008, bottom: 157.99200000000002 }, locked: false, componentId: '7d9b2f925fd4b0d4', designator: 'R1' },
    { primitiveId: '7d9b2f925fd4b0d4e8', type: 'ComponentPad', layerId: 1, net: 'NET_A', bbox: { left: 104.46449999999999, right: 136.2155, top: 192.008, bottom: 157.99200000000002 }, locked: false, componentId: '7d9b2f925fd4b0d4', designator: 'R1' },
  ];
  // 器件记录：id/designator/layer/x/y/rotation 抄自 p38-pad-geometry 真机采样；
  // footprintName / footprintUuid 抄自 p38b-native-dump 真机采样（同样两只封装：
  // R1 = 系统库 R0603，J1 = 内联 TH2）。getState_Pads() 的截断短 ID 故意不放进 fixture ——
  // 归属只认 ComponentPad 摘要的 componentId。
  const components = [
    { id: '7d9b2f925fd4b0d4', designator: 'R1', layer: 1, x: 150, y: 175, rotation: 0, footprintName: 'R0603', footprintUuid: '6fc3a9e2015d7e9d' },
    { id: '395b1cdf6640e99b', designator: 'J1', layer: 1, x: 300, y: 175, rotation: 0, footprintName: 'TH2', footprintUuid: '729083bfff0d6a4c' },
  ];
  return envJson('FAKE_CLI_COPPER', {
    counts: { lines: 0, arcs: 0, vias: 0, pads: pads.length, components: components.length, pours: 0, poured: 0 },
    lines: [], arcs: [], vias: [], pads, components, pours: [], poured: [],
    padSummaries,
    padSummaryError: null,
    padSummaryTruncated: false,
    padBBoxes: [],
  });
}

/**
 * silkscreen 分组的默认返回体 —— 逐字段抄自 2026-12-16 的真实只读采样
 * （lceda-pro 4.1.128.eafc08c8，系统临时目录合成工程 p39-silkscreen：
 * R1 = 0603 贴片、J1 = 自定义两脚通孔，板框 500×350mil）。
 * 实测：位号丝印是 Attribute 图元（key='Designator'、valueVisible=true），
 * String 图元 0 条；每只器件另有 Footprint / Device 两条 valueVisible=false 的属性，
 * 其 x/y 与 bbox 全为 0（存在但不打印）。不许在这里编造字段。
 */
function defaultSilkscreen() {
  const attr = (id, key, value, valueVisible, x, y, parent, footprintValue) => ({
    kind: 'attribute',
    id,
    primitiveType: 'Attribute',
    layer: 3,
    x,
    y,
    rotation: 90,
    mirror: false,
    reverse: false,
    fontSize: 45,
    lineWidth: 6,
    alignMode: 3,
    fontFamily: 'default',
    expansion: 0,
    locked: false,
    parentPrimitiveId: parent,
    key,
    value: value,
    keyVisible: false,
    valueVisible,
    text: null,
  });
  const attributes = [
    attr('9c355d9254f3db89e15', 'Footprint', 'R0603', false, 0, 0, '9c355d9254f3db89'),
    attr('9c355d9254f3db89e16', 'Designator', 'R1', true, 150, 175, '9c355d9254f3db89'),
    attr('9c355d9254f3db89e0', 'Device', 'R0603', false, 0, 0, '9c355d9254f3db89'),
    attr('21b598866e2765228828120f144e439f', 'Footprint', 'TH2', false, 0, 0, '21b598866e276522'),
    attr('21b598866e276522082197a3c4c29f6e', 'Designator', 'J1', true, 300, 175, '21b598866e276522'),
    attr('21b598866e276522e0', 'Device', 'TH2', false, 0, 0, '21b598866e276522'),
  ];
  const sum = (primitiveId, bbox, componentId, designator) => ({
    primitiveId, type: 'Attribute', layerId: 3, net: '', bbox, locked: false, componentId, designator,
  });
  const zero = { left: 0, right: 0, top: 0, bottom: 0 };
  const summaries = [
    sum('21b598866e276522082197a3c4c29f6e', { left: 255, right: 300, top: 211.1, bottom: 175 }, '21b598866e276522', 'J1'),
    sum('21b598866e2765228828120f144e439f', zero, '21b598866e276522', 'J1'),
    sum('21b598866e276522e0', zero, '21b598866e276522', 'J1'),
    sum('9c355d9254f3db89e0', zero, '9c355d9254f3db89', 'R1'),
    sum('9c355d9254f3db89e15', zero, '9c355d9254f3db89', 'R1'),
    sum('9c355d9254f3db89e16', { left: 105, right: 150, top: 216, bottom: 175 }, '9c355d9254f3db89', 'R1'),
  ];
  return envJson('FAKE_CLI_SILKSCREEN', {
    layerIds: [3, 4],
    source: 'PCB_PrimitiveAttribute.getAll + PCB_PrimitiveString.getAll + PCB_Primitive.findPrimitives',
    attributes,
    strings: [],
    stringError: null,
    attributeError: null,
    summaries,
    summaryError: null,
    summaryTruncated: false,
    silkBBoxes: [],
  });
}

/**
 * defaultSchTexts — 逐字段抄 2026-12-16 真机只读采样（合成工程 p310-schtexts，lceda-pro 4.1.128）。
 * A4 图页 1170×825（单位 0.01inch = 10mil），5 条自由文本，其中：
 *   - MID/OVERLAP 两条 bbox 真实相交（重叠样本）
 *   - EDGE 的 bbox maxX=1294.996 > 页面 1170（裁切样本）
 *   - ROT90 rotation=90、CENTERED alignMode=5，用来证明 bbox 已含旋转与对齐
 */
function defaultSchTexts() {
  const txt = (id, content, x, y, rotation, fontSize, alignMode) => ({
    id,
    primitiveType: 'Text',
    content,
    x,
    y,
    rotation,
    fontSize,
    fontName: null,
    textColor: null,
    bold: null,
    italic: null,
    underLine: null,
    alignMode,
  });
  const texts = [
    txt('fa317fc9a0fc245a', 'P310 MID TEXT', 400, 500, 0, 20, 3),
    txt('0a70557b7d022b1a', 'P310 OVERLAP', 405, 502, 0, 20, 3),
    txt('330707b8606efbaf', 'P310 EDGE TEXT', 1150, 800, 0, 20, 3),
    txt('ba320537863507ca', 'P310 ROT90', 700, 300, 90, 20, 3),
    txt('eb350e7cf204cdf3', 'P310 CENTERED', 700, 600, 0, 20, 5),
  ];
  const bb = (id, minX, minY, maxX, maxY) => ({ id, bbox: { minX, minY, maxX, maxY }, undefinedResult: false });
  const bboxes = [
    bb('fa317fc9a0fc245a', 400, 500, 527.4689788818359, 520),
    bb('0a70557b7d022b1a', 405, 502, 533.4778594970703, 522),
    bb('330707b8606efbaf', 1150, 800, 1294.996078491211, 820),
    bb('ba320537863507ca', 680, 300, 700, 402.1957550048828),
    bb('eb350e7cf204cdf3', 628.9639739990234, 590, 771.0360260009766, 610),
  ];
  const titleBlockData = {
    Symbol: { showTitle: false, showValue: false, value: 'Drawing-Symbol_A4' },
    Size: { showTitle: null, showValue: null, value: 'A4' },
    Width: { showTitle: null, showValue: null, value: 1170 },
    Height: { showTitle: null, showValue: null, value: 825 },
    Border: { showTitle: null, showValue: null, value: '1' },
  };
  const pageInfo = {
    itemType: 'Schematic Page',
    uuid: 'd32538a3eadedf41',
    name: 'P1',
    parentSchematicUuid: 'f9f18cc34c4a8bc1',
    showTitleBlock: false,
    titleBlockData,
  };
  return envJson('FAKE_CLI_SCH_TEXTS', {
    source: 'SCH_PrimitiveText.getAll + SCH_Primitive.getPrimitivesBBox + SCH_PrimitiveComponent.getAll(componentType=sheet) + DMT_Schematic.getSchematicPageInfo/getAllSchematicPagesInfo',
    pageUuid: 'd32538a3eadedf41',
    pageName: 'P1',
    schematicUuid: 'f9f18cc34c4a8bc1',
    activated: true,
    texts,
    textError: null,
    textUndefined: false,
    bboxes,
    bboxError: null,
    sheetFrames: [{
      id: 'ba4c29f3ab175a86',
      componentType: 'sheet',
      name: '',
      symbolName: 'Drawing-Symbol_A4',
      x: 0,
      y: 0,
      otherProperty: { Size: 'A4', Width: '1170', Height: '825', Border: '1', 'Title Block Position': '3' },
      bbox: { minX: 0, minY: 0, maxX: 1170, maxY: 825 },
    }],
    sheetError: null,
    pageInfo,
    pageInfoError: null,
    pagesInfo: [pageInfo],
    pagesInfoError: null,
  });
}

/**
 * defaultMech — 逐字段抄 2026-12-16 真机只读采样（合成工程 p311-mech-probe，lceda-pro 4.1.128）。
 * 500×350mil 板框；J1 = 内联两脚通孔连接器（outline [-60,-40,160,40]，摆在 40,175，左侧出板）；
 * R1/R2 = 0603，C1 = 0603 电容；CLK 三段铜 35.34+35.34+150=220.68mil（带 T 形分支）。
 * 关键对照：R1 的**外形层 48** bbox 是 267.504..332.496（真实 0603 本体），
 * 而 **Component 摘要** bbox 是 242.469..357.531（含丝印的封装绘制并集）——两者不可混用。
 */
function defaultMech() {
  const shape = (primitiveId, componentId, designator, bbox, lineWidth, polygonSource) => ({
    primitiveId, componentId, designator, layerId: 48, bbox, lineWidth, polygonSource,
  });
  const shapes = [
    shape('657cda72eb852168e4', '657cda72eb852168', 'R2',
      { left: 397.504, right: 462.496, top: 116.74799999999999, bottom: 83.25200000000001 }, 2,
      [398.504, 84.252, 'L', 398.504, 115.748, 461.496, 115.748, 461.496, 84.252, 398.504, 84.252]),
    shape('83c9276e937a0884e4', '83c9276e937a0884', 'R1',
      { left: 267.504, right: 332.496, top: 116.74799999999999, bottom: 83.25200000000001 }, 2,
      [268.504, 84.252, 'L', 268.504, 115.748, 331.496, 115.748, 331.496, 84.252, 268.504, 84.252]),
    shape('bafe6a14386934e7e0', 'bafe6a14386934e7', 'J1',
      { left: -21, right: 201, top: 216, bottom: 134 }, 2,
      [-20, 135, 'L', -20, 215, 200, 215, 200, 135, -20, 135]),
    shape('feec18bcbff4c0f4e3', 'feec18bcbff4c0f4', 'C1',
      { left: 362.164, right: 427.156, top: 266.748, bottom: 233.25199999999998 }, 2,
      [363.164, 234.252, 'L', 363.164, 265.748, 426.156, 265.748, 426.156, 234.252, 363.164, 234.252]),
  ];
  const comp = (id, designator, x, y, footprintName, footprintUuid) => ({
    id, designator, x, y, rotation: 0, layer: 1,
    footprint: { libraryUuid: '5b46ecea6ddac3db8b9cd7465932878e5c1d171284dcc2b6b346be30736a004a', uuid: footprintUuid, name: footprintName },
  });
  const components = [
    comp('bafe6a14386934e7', 'J1', 40, 175, 'CONN2_BODY', '9e442f348a3baffc'),
    comp('83c9276e937a0884', 'R1', 300, 100, 'R0603', '6fc3a9e2015d7e9d'),
    comp('657cda72eb852168', 'R2', 430, 100, 'R0603', '6fc3a9e2015d7e9d'),
    comp('feec18bcbff4c0f4', 'C1', 394.66, 250, 'C0603', 'f11fd053052c204d'),
  ];
  const csum = (primitiveId, bbox) => ({ primitiveId, type: 'Component', layerId: 1, net: '', bbox, locked: false });
  const componentSummaries = [
    csum('657cda72eb852168', { left: 372.46899999999994, right: 487.53100000000006, top: 129.008, bottom: 70.99199999999999 }),
    csum('83c9276e937a0884', { left: 242.469, right: 357.53100000000006, top: 129.008, bottom: 70.99199999999999 }),
    csum('bafe6a14386934e7', { left: -20.999999999999996, right: 201, top: 216, bottom: 134 }),
    csum('feec18bcbff4c0f4', { left: 334.93899983599897, right: 454.38500004101354, top: 282.957, bottom: 217.046 }),
  ];
  const stackLayer = (layerId, layerName, layerType, kind, thickness, zIndex, material) => ({
    layerId, layerName, layerType, kind, material: material === undefined ? null : material,
    thickness, permittivity: 0, lossTangent: 0, isKeepIsland: true, zIndex,
  });
  return envJson('FAKE_CLI_MECH', {
    source: 'PCB_Primitive.findPrimitives(Polyline@COMPONENT_SHAPE=48) + PCB_PrimitivePolyline.get + PCB_PrimitiveComponent.getAll + PCB_Net.getNetLength + PCB_Layer.getStackup + PCB_Drc.getAllPadPairGroups',
    shapeLayerId: 48,
    shapes,
    shapeError: null,
    shapeTruncated: false,
    shapePagesRead: 1,
    shapePageLimit: 50,
    components,
    componentError: null,
    componentSummaries,
    componentSummaryError: null,
    netsRequested: ['CLK', 'GND'],
    netLengths: [
      { net: 'CLK', lengthMil: 220.68, undefinedResult: false },
      { net: 'GND', lengthMil: 800, undefinedResult: false },
    ],
    stackup: {
      layers: [
        stackLayer(3, 'Top Silkscreen Layer', 'TOP_SILK', 'other', 0, 1),
        stackLayer(1, 'Top Layer', 'TOP', 'copper', 1.379, 1000),
        stackLayer(361, 'Dielectric1', 'SUBSTRATE', 'dielectric', 59.449, 1001, 'FR4'),
        stackLayer(2, 'Bottom Layer', 'BOTTOM', 'copper', 1.3779999999999997, 9000),
        stackLayer(4, 'Bottom Silkscreen Layer', 'BOT_SILK', 'other', 0, 10002),
      ],
      totalThickness: 62.994,
      unit: 'mil',
    },
    stackupError: null,
    padPairGroups: [],
    padPairError: null,
  });
}

function defaultValue(op, code) {
  const values = envJson('FAKE_CLI_VALUES', {});
  if (Object.prototype.hasOwnProperty.call(values, op)) return values[op];
  switch (op) {
    case 'identity.snapshot': return defaultIdentity();
    case 'document.activate': return { tabId: 'tab-1', uuid: (code.match(/"uuid":"([^"]+)"/) || [])[1] || 'doc-1' };
    case 'document.saveBarrier': return { saved: true, barrier: null };
    case 'readback': {
      const groupsRaw = (code.match(/"groups":\[([^\]]*)\]/) || [])[1] || '';
      const rb = {
        groups: groupsRaw,
        schDrc: [],
        pcbDrc: { violations: [], complete: true },
        netlist: { format: 'Protel2', sch: 'SCH', pcb: 'PCB' },
        netlistDiff: [],
        copper: defaultCopper(),
      };
      if (/boardOutline/.test(groupsRaw)) rb.boardOutline = defaultBoardOutline();
      if (/silkscreen/.test(groupsRaw)) rb.silkscreen = defaultSilkscreen();
      if (/schTexts/.test(groupsRaw)) rb.schTexts = defaultSchTexts();
      if (/mech/.test(groupsRaw)) rb.mech = defaultMech();
      return rb;
    }
    case 'pcb.importChanges': return { imported: true };
    case 'layout.apply': return { imported: true };
    case 'pcb.rebuildPour': return { rebuiltCount: 1, pouredCount: 1, poured: [{ id: 'poured-1', pourPrimitiveId: 'pour-1', layer: 1, fillCount: 1 }] };
    case 'route.start': return { jobId: 'job-1' };
    case 'route.status': return envJson('FAKE_CLI_ROUTE_STATUS', { jobId: 'job-1', state: 'completed', progress: 100 });
    case 'route.log': return { logs: [], progress: 100, result: null };
    case 'route.cancel': return { canceled: true };
    case 'route.manual': return defaultRouteManual();
    case 'project.persistBarrier': return { persisted: true };
    default: return { ok: true };
  }
}

function main() {
  const args = process.argv.slice(2);
  const cmd = args.find((a) => !a.startsWith('--'));

  if (args.includes('--help')) {
    process.stdout.write(`JLCEDA Pro ${process.env.FAKE_CLI_VERSION || '4.1.128.fixture'}\nUsage: fake-cli <command>\n`);
    process.exit(0);
  }

  if (cmd === 'detect') {
    out(envJson('FAKE_CLI_DETECT', { ok: true, distribution: 'lceda-pro', edition: 'mainland', executable: process.execPath, command: 'lceda-pro', version: process.env.FAKE_CLI_VERSION || '4.1.128.fixture', buildId: 'fixture', cliCapable: true, ambiguous: false, warnings: [] }));
    process.exit(0);
  }

  if (cmd === 'doctor') { log({ cmd }); out(envJson('FAKE_CLI_DOCTOR', { ok: true, value: { connected: true, endpoint: 'fixture', bridgeVersion: process.env.FAKE_CLI_VERSION || '4.1.128.fixture', versionMatch: true }, logs: [], durationMs: 1 })); process.exit(0); }
  if (cmd === 'mode') { log({ cmd, args }); out(envJson('FAKE_CLI_MODE', { ok: true, value: { mode: 'OFFLINE' }, logs: [], durationMs: 1 })); process.exit(0); }
  if (cmd === 'session' && args.includes('list')) {
    log({ cmd: 'session list' });
    out(envJson('FAKE_CLI_SESSIONS', { ok: true, value: [{ sessionId: 'cli-1', origin: 'cli', projectPath: process.env.FAKE_CLI_PROJECT || null, title: 'fixture' }], logs: [], durationMs: 1 }));
    process.exit(0);
  }
  if (cmd === 'session' && args.includes('close')) {
    log({ cmd: 'session close', args });
    out({ ok: true, value: true, logs: [], durationMs: 1 });
    process.exit(0);
  }
  if (cmd === 'open') {
    log({ cmd: 'open', args });
    out({ ok: true, value: { sessionId: envJson('FAKE_CLI_OPEN_SESSION', 'cli-open-1') }, logs: [], durationMs: 1 });
    process.exit(0);
  }
  if (cmd === 'doc' && args.includes('api')) {
    const className = argValue(args, '--class-name');
    const missing = envList('FAKE_CLI_DOC_MISSING');
    log({ cmd: 'doc api', className });
    if (className && missing.includes(className)) {
      out({ ok: false, error: { code: 'DOC_QUERY_FAILED', message: `fixture missing ${className}` } });
      process.exit(1);
    }
    out({ ok: true, value: className ? (DOCS[className] || { title: className, methods: [], callPath: className }) : { matches: Object.keys(DOCS).map((name) => ({ name })) }, logs: [], durationMs: 1 });
    process.exit(0);
  }

  if (cmd === 'invoke') {
    const code = fs.readFileSync(0, 'utf8');
    const op = (code.match(/\/\* op:([^ ]+) \*\//) || [])[1] || 'unknown';
    log({ cmd: 'invoke', op, scriptSha256: crypto.createHash('sha256').update(code).digest('hex'), session: argValue(args, '--session') });

    if (envList('FAKE_CLI_TIMEOUT_OPS').includes(op) || envList('FAKE_CLI_TIMEOUT_OPS').includes('*')) {
      out({ ok: false, error: { code: 'REQUEST_TIMEOUT', message: 'fixture timeout', cause: { executionState: 'unknown' } } });
      process.exit(0);
    }
    if (envList('FAKE_CLI_TOP_FAIL_OPS').includes(op) || envList('FAKE_CLI_TOP_FAIL_OPS').includes('*')) {
      out({ ok: false, error: { code: 'CLI_FAILED', message: `fixture top failure for ${op}` } });
      process.exit(0);
    }
    if (envList('FAKE_CLI_BUSINESS_FAIL_OPS').includes(op) || envList('FAKE_CLI_BUSINESS_FAIL_OPS').includes('*')) {
      out({ ok: true, value: { ok: false, error: { code: 'BUSINESS_FAILED', message: `fixture business failure for ${op}` } }, logs: [], durationMs: 1 });
      process.exit(0);
    }

    applyEffects(op, code);
    out({ ok: true, value: defaultValue(op, code), logs: [], durationMs: 1 });
    process.exit(0);
  }

  out({ ok: false, error: { code: 'INVALID_ARGS', message: `fake-cli 不支持命令 ${cmd}` } });
  process.exit(1);
}

if (require.main === module) main();
module.exports = { DOCS, defaultIdentity, defaultRouteManual, routeManualRouted, defaultBoardOutline, defaultCopper, defaultSilkscreen, defaultSchTexts, defaultMech };
