'use strict';
/**
 * 五个领域 pcb-* skill + pcb-flow 的统一回归入口。
 *
 *   node all.js            跑全部
 *   node all.js flow       只跑 pcb-flow
 *   node all.js mech req   跑多个
 *
 * 放在 pcb-flow 下是因为它本来就是跨 skill 的编排层；每个 skill 仍保留
 * 自己的 tests/run.js，可以单独跑（不依赖本文件）。
 *
 * 失败必须非零退出 —— 否则"顺手跑一下"会养成忽略红字的习惯。
 */
const path = require('path');
const H = require('./lib/harness');

const SUITES = {
  req: { name: 'pcb-requirements', file: '../../pcb-requirements/tests/run.js' },
  exec: { name: 'pcb-exec', file: '../../pcb-exec/tests/run.js' },
  mech: { name: 'pcb-layout-rules', file: '../../pcb-layout-rules/tests/run.js' },
  review: { name: 'pcb-design-review', file: '../../pcb-design-review/tests/run.js' },
  placement: { name: 'pcb-placement', file: '../../pcb-placement/tests/run.js' },
  flow: { name: 'pcb-flow', file: './run.js' },
};

const want = process.argv.slice(2);
const keys = want.length ? want.filter((k) => SUITES[k]) : Object.keys(SUITES);
const unknown = want.filter((k) => !SUITES[k]);
if (unknown.length) {
  console.error(`未知套件：${unknown.join(', ')}。可用：${Object.keys(SUITES).join(' ')}`);
  process.exit(2);
}

const started = Date.now();
let failedSuites = 0;
let totalPass = 0;
let totalFail = 0;

for (const k of keys) {
  const def = SUITES[k];
  let suite;
  try {
    suite = require(path.resolve(__dirname, def.file));
  } catch (e) {
    console.log(`\n━━ ${def.name} ━━`);
    console.log(`  ✗ 套件加载失败：${e.message}`);
    failedSuites += 1;
    totalFail += 1;
    continue;
  }
  const failed = suite.runAll();
  totalPass += suite.passed;
  totalFail += suite.failed.length;
  if (failed) failedSuites += 1;
}

const secs = ((Date.now() - started) / 1000).toFixed(1);
console.log('');
console.log('═'.repeat(60));
console.log(`合计：${totalPass} 通过 / ${totalFail} 失败（${keys.length} 个套件，${secs}s）`);
if (totalFail) {
  console.log('有失败项。改脚本前先跑这个，别让红字攒着。');
  process.exit(1);
}
console.log('全部通过。');
