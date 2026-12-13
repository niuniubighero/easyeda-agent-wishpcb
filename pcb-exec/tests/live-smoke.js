'use strict';
/**
 * live-smoke.js — 真实客户端冒烟入口。
 *
 * 默认只打印步骤，不启动客户端。真实只读冒烟需要 --allow-real-client；
 * 真实写入冒烟还需要 --allow-write，并且 --project 必须位于系统临时目录。
 */
const path = require('path');
const cp = require('child_process');

const EXEC = path.join(__dirname, '..', 'scripts', 'exec.js');
const args = process.argv.slice(2);
const r = cp.spawnSync(process.execPath, [EXEC, 'smoke', ...args], { stdio: 'inherit', encoding: 'utf8' });
process.exit(r.status === null ? 1 : r.status);
