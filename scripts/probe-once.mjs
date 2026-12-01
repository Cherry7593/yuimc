import { runOnce } from '../src/lib/poller.ts';
import { isDemoDatabase } from '../src/lib/db.ts';
const arg = process.argv[2];
if (process.argv.length > 3 || (arg !== undefined && (!/^[1-9]\d*$/.test(arg) || !Number.isSafeInteger(Number(arg))))) throw Error('用法：node scripts/probe-once.mjs [服务器数字 ID]');
if (isDemoDatabase()) throw Error('本地演示库禁止混入真实探测');
console.log(`本轮写入 ${await runOnce(arg === undefined ? undefined : Number(arg))} 条真实采样。`);
