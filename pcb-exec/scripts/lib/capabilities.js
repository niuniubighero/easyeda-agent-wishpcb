'use strict';
/**
 * capabilities.js — 运行时能力协商。
 *
 * 客户端 API 会随版本变化，安装版的 `doc api` 是唯一权威。本模块只把能力清单
 * 固定成“缺了就失败”，不把某个版本号当永久契约。
 */
const REQUIRED = {
  identity: [
    ['DMT_Project', 'getCurrentProjectInfo'],
    ['DMT_Pcb', 'getAllPcbsInfo'],
    ['DMT_Schematic', 'getAllSchematicsInfo'],
  ],
  editor: [
    ['DMT_EditorControl', 'openDocument'],
    ['DMT_EditorControl', 'waitForDocumentReady'],
    ['DMT_EditorControl', 'activateDocument'],
  ],
  save: [
    ['SCH_Document', 'save'],
    ['PCB_Document', 'save'],
  ],
  barriers: [
    ['SCH_SourceDocument', 'waitForPersistReady'],
    ['SCH_Document', 'waitForAllDocsConsistent'],
  ],
  drc: [
    ['SCH_Drc', 'check'],
    ['PCB_Drc', 'checkDetailed'],
  ],
  designRules: [
    ['PCB_Drc', 'getCurrentRuleConfigurationName'],
    ['PCB_Drc', 'getCurrentRuleConfiguration'],
    ['PCB_Drc', 'getNetRules'],
  ],
  // 板框几何（2026-12-15 实测：findPrimitives 按 layers:[11] 过滤，
  // 几何要用 Polyline 的 getState_Polygon；Region 的 get/getAll 取不到板框）
  boardOutline: [
    ['PCB_Primitive', 'findPrimitives'],
    ['PCB_PrimitivePolyline', 'get'],
  ],
  // 丝印文本：位号丝印实测是 Attribute 图元（不是 String），两个 getAll 都要；
  // bbox/归属摘要走 findPrimitives（可选增强，缺了写 null + getError，不阻断导出）
  silkscreen: [
    ['PCB_PrimitiveAttribute', 'getAll'],
    ['PCB_PrimitiveString', 'getAll'],
  ],
  // 原理图自由文本（2026-12-16 实测）：文本图元自己没有任何尺寸 getter，逐条 bbox 只能靠
  // SCH_Primitive.getPrimitivesBBox（且必须一次传一个 id，多 id 是并集）；页面边界靠
  // componentType='sheet' 的图框图元。DMT_Schematic 的两个 pageInfo 接口是可选增强
  //（页面数量 + 标题栏宽高交叉校验），缺了写 null，不阻断导出。
  schTexts: [
    ['SCH_PrimitiveText', 'getAll'],
    ['SCH_Primitive', 'getPrimitivesBBox'],
    ['SCH_PrimitiveComponent', 'getAll'],
  ],
  // 机械实测（2026-12-16 实测）：器件本体轮廓的权威来源是**元件外形层 COMPONENT_SHAPE=48**，
  // 不是 Component 摘要 bbox（后者是含丝印的封装绘制并集）。归属只认摘要的 componentId。
  // getNetLength / getStackup / getAllPadPairGroups 是可选增强（上界长度、叠层、焊盘对组），
  // 缺了写 null，不阻断本体包络导出。
  mech: [
    ['PCB_Primitive', 'findPrimitives'],
    ['PCB_PrimitivePolyline', 'get'],
    ['PCB_PrimitiveComponent', 'getAll'],
  ],
  netlist: [
    ['SCH_Netlist', 'getNetlist'],
    ['PCB_Net', 'getNetlist'],
    ['SYS_Tool', 'netlistComparison'],
  ],
  copper: [
    ['PCB_PrimitiveLine', 'getAll'],
    ['PCB_PrimitiveVia', 'getAll'],
    ['PCB_PrimitivePad', 'getAll'],
    ['PCB_PrimitiveComponent', 'getAll'],
    ['PCB_PrimitivePour', 'getAll'],
    ['PCB_PrimitivePoured', 'getAll'],
  ],
  layout: [
    ['PCB_Document', 'importChanges'],
    ['PCB_Document', 'importAutoLayoutJsonFile'],
  ],
  pour: [
    ['PCB_PrimitivePour', 'rebuildAllCopperRegions'],
  ],
  route: [
    ['PCB_Document', 'startAutoRouting'],
    ['PCB_Document', 'getAutoJobStatus'],
    ['PCB_Document', 'getAutoJobLog'],
    ['PCB_Document', 'cancelAutoJob'],
    // manual-assisted 的终态只能由真实飞线证据推出（2026-12-15 实测：
    // getRatlines 分页返回 {items,hasMore,nextCursor?,total?}，getCalculatingRatlineStatus 返回 active|inactive）
    ['PCB_Document', 'getRatlines'],
    ['PCB_Document', 'getCalculatingRatlineStatus'],
  ],
};

const OPTIONAL = [
  ['DMT_SelectControl', 'getCurrentDocumentInfo'],
  ['PCB_PrimitiveArc', 'getAll'],
  // schTexts 的可选增强：页面数量（覆盖完整性）与标题栏宽高（与图框 bbox 交叉校验）
  ['DMT_Schematic', 'getAllSchematicPagesInfo'],
  ['DMT_Schematic', 'getSchematicPageInfo'],
  // mech 的可选增强：net 铜段总长（上界）、权威叠层、焊盘对组（为空则读不到源→汇最短长度）
  ['PCB_Net', 'getNetLength'],
  ['PCB_Layer', 'getStackup'],
  ['PCB_Drc', 'getAllPadPairGroups'],
];

function classesToQuery() {
  const set = new Set();
  for (const list of Object.values(REQUIRED)) for (const [cls] of list) set.add(cls);
  for (const [cls] of OPTIONAL) set.add(cls);
  return [...set].sort();
}

function collect(bridge) {
  const classes = {};
  const missing = [];
  const optionalMissing = [];

  for (const className of classesToQuery()) {
    let value = null;
    let error = null;
    try {
      value = bridge.docApi({ className });
    } catch (e) {
      error = { code: e.code || 'X001', message: e.message };
    }
    const methods = new Set(((value && Array.isArray(value.methods) ? value.methods : [])).map((m) => m && m.name));
    classes[className] = {
      callPath: value && value.callPath ? value.callPath : null,
      methods: [...methods].sort(),
      raw: value || null,
      error,
    };
  }

  const has = (cls, method) => classes[cls] && classes[cls].methods.includes(method);

  for (const [group, list] of Object.entries(REQUIRED)) {
    for (const [cls, method] of list) {
      if (!has(cls, method)) missing.push({ group, class: cls, method });
    }
  }
  for (const [cls, method] of OPTIONAL) {
    if (!has(cls, method)) optionalMissing.push({ class: cls, method });
  }

  return {
    schema: 'pcb-exec/capabilities/1',
    clientVersion: bridge.installation && bridge.installation.version,
    collectedAt: new Date().toISOString(),
    classes,
    required: REQUIRED,
    optionalMissing,
    missing,
    ok: missing.length === 0,
  };
}

function findingsFrom(caps) {
  if (!caps) return [{ code: 'X001', level: 'error', msg: '能力清单缺失', fix: '重新运行 pcb-exec detect/run' }];
  return caps.missing.map((m) => ({
    code: 'X001',
    level: 'error',
    msg: `当前客户端缺少必需 API：${m.class}.${m.method}（${m.group}）`,
    fix: '升级客户端，或改用不依赖该 API 的 legacy 流程；不得把缺失能力当通过',
    evidence: [`exec/capabilities.json#missing.${m.class}.${m.method}`],
  }));
}

module.exports = { REQUIRED, OPTIONAL, collect, findingsFrom, classesToQuery };
