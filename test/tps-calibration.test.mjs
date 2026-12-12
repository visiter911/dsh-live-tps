// 按模型校准系数的纯逻辑测试（不依赖宿主，node 直接跑）：
//   node test/tps-calibration.test.mjs
//
// 覆盖：
// 1. 键、observed、坏样本、钳位边界；
// 2. token 加权累计：累计 Σactual/Σraw = 2.0 的序列收敛到 2.0±0.02；
// 3. 回归：raw 极小、单步 observed 会撞 4 的样本不得显著抬高系数（仍 ≈2.0±0.05）；
// 4. 模型未知时系数恒为 1，(unknown) 行不被流式路径取用；
// 5. 同一模型跨会话立刻继承（按模型而不是按会话的关键断言）；
// 6. LiveTps 真实流式路径：样本按系数放大、步末校正到 exact；
// 7. 上报上限已抬到 1500：超限窗口正好削到 1500，1499.x 不被削。

import { LiveTps, TpsCalibration } from '../index.js';

let checks = 0;
let failures = 0;

function check(name, condition, detail) {
	checks += 1;
	if (!condition) {
		failures += 1;
		console.log('FAIL', name, detail === undefined ? '' : detail);
	}
}

function close(name, actual, expected, tolerance = 1e-9) {
	check(name, Math.abs(actual - expected) <= tolerance, `actual=${actual} expected=${expected}`);
}

// ---- 1. 表键、observed 与钳位 -------------------------------------------------

check('表键用 provider|model', TpsCalibration.key('llm-router', 'deepseek-v4.1-flash-eco') === 'llm-router|deepseek-v4.1-flash-eco');
check('模型缺失时键补 (unknown)', TpsCalibration.key('llm-router', null) === 'llm-router|(unknown)');
check('两段都缺失', TpsCalibration.key(null, '') === '(unknown)|(unknown)');

const cal = new TpsCalibration();
check('没有样本的模型系数为 1', cal.factor('llm-router', 'm') === 1);
close('首个样本即可用', cal.observe(100, 300, 'llm-router', 'm'), 3);
check('表里存的是衰减累计量', cal.rows.get('llm-router|m').sumRaw === 100 && cal.rows.get('llm-router|m').sumActual === 300);
check('raw=0 不更新', cal.observe(0, 200, 'llm-router', 'x') === null);
check('actual=0 不更新', cal.observe(100, 0, 'llm-router', 'x') === null);
check('非数字不更新', cal.observe('100', 200, 'llm-router', 'x') === null);
check('坏样本没写表', cal.factor('llm-router', 'x') === 1 && !cal.rows.has('llm-router|x'));
close('observed=0.1 钳到下界 0.25', cal.observe(100, 10, 'llm-router', 'low'), 0.25);
close('observed=90 钳到上界 4', cal.observe(10, 900, 'llm-router', 'high'), 4);
check('越界观测不会留在表里', cal.rows.get('llm-router|low').sumActual === 25 && cal.rows.get('llm-router|high').sumActual === 40);

// decay 参数：非法值回落到默认 0.9，1.0 = 纯累计
check('decay=0 回落到默认', new TpsCalibration(0).decay === 0.9);
check('decay=2 回落到默认', new TpsCalibration(2).decay === 0.9);
check('decay=1 保留纯累计', new TpsCalibration(1).decay === 1);

// ---- 2. token 加权累计收敛 -----------------------------------------------------
// 交替两步：raw=1/actual=3（单步比率 3.0）与 raw=99/actual=197（单步比率 1.99）。
// 两步合计 Σactual/Σraw 恒为 2.0，逐比率均值却是 2.495——新实现必须收敛到 2.0。
const weighted = new TpsCalibration();
for (let i = 0; i < 10; i += 1) {
	weighted.observe(1, 3, 'p', 'm');
	weighted.observe(99, 197, 'p', 'm');
}
const weightedFactor = weighted.factor('p', 'm');
check('token 加权收敛到 2.0±0.02', Math.abs(weightedFactor - 2) <= 0.02, `factor=${weightedFactor}`);
check('不会被小 raw 步主导（逐比率均值是 2.495）', weightedFactor < 2.1, `factor=${weightedFactor}`);

const pure = new TpsCalibration(1);
pure.observe(1, 3, 'p', 'm');
pure.observe(99, 197, 'p', 'm');
close('纯累计（decay=1）恰为 Σactual/Σraw', pure.factor('p', 'm'), 200 / 100);

// ---- 3. 回归：raw 极小的单步不得显著抬高系数 --------------------------------

const reg = new TpsCalibration();
for (let i = 0; i < 20; i += 1) reg.observe(100, 200, 'p', 'm'); // 稳态 2.0
close('稳态系数 2.0', reg.factor('p', 'm'), 2);
const regBefore = reg.factor('p', 'm');
// 一步 raw=1、actual=1000：单步 observed=1000 会撞上界 4，加权后只贡献 4*token
reg.observe(1, 1000, 'p', 'm');
const regAfter = reg.factor('p', 'm');
check('一步坏样本不显著抬高系数（≈2.0±0.05）', Math.abs(regAfter - 2) <= 0.05, `before=${regBefore} after=${regAfter}`);
check('坏样本后仍在钳位区间内', regAfter >= 0.25 && regAfter <= 4, `after=${regAfter}`);

const firstExtreme = new TpsCalibration();
close('首个样本极值也只取 4', firstExtreme.observe(1, 1000, 'p', 'm'), 4);

// ---- 4. 模型未知：系数 1，原有估算不变 -----------------------------------------

const unknown = new TpsCalibration();
unknown.observe(100, 500, 'z', 'known'); // 该模型 learned 4.0
check('已学到的系数不串到未知模型', unknown.factor('z', null) === 1);
check('空模型名同样取 1', unknown.factor('z', '') === 1);
unknown.observe(100, 300, 'z', null); // 表里记一行 (unknown)，但流式路径不取用
check('(unknown) 行只用于观察', unknown.rows.has('z|(unknown)') && unknown.factor('z', null) === 1);

const probe = new LiveTps({ logger: { warn() {}, info() {} } });
const rawText = 'x'.repeat(40); // 40 个 ASCII 字符 -> 10 tok
const raw = probe.estimate(rawText);
close('estimate 仍是 4 字符/tok', raw, 10);
close('未知模型写入的 token = 原始估算', raw * unknown.factor('z', null), raw);

// ---- 5. 跨会话共享：A 学会后，B 的 chunk 立刻按系数放大 -----------------------

const MODEL = 'deepseek-v4.1-flash-eco';
const PROVIDER = 'llm-router';
const ctx = { logger: { warn() {}, info() {} } };
const live = new LiveTps(ctx);
const now = Date.now();

function header(id) {
	live.accept({ id }, { type: 'request/header', time: now, data: { header: { config: { model: MODEL, provider: PROVIDER } } } });
}
function chunk(id, text, at) {
	live.acceptFrame({ session: { id } }, { type: 'chunk', time: at, chunk: { type: 'text-delta', text } });
}
function message(id, outputTokens, at) {
	live.accept({ id }, {
		type: 'assistant/message',
		time: at,
		data: { message: { source: { model: MODEL, provider: PROVIDER } }, usage: { outputTokens } },
	});
}
function lastSample(id) {
	return live.sessions.get(id).samples.at(-1);
}

// 会话 A：两个 chunk，共 20 raw；usage 报 40 -> observed 2.0
header('a');
chunk('a', rawText, now + 10);
chunk('a', rawText, now + 20);
const sessionA = live.sessions.get('a');
close('A 步内原始估算累计', sessionA.stepEstimate, 20);
close('A 未学系数前等效 token = 原始估算', sessionA.stepEffective, 20);
message('a', 40, now + 30);
close('A 学到系数 2.0', live.calibration.factor(PROVIDER, MODEL), 2);
close('A 步末样本总和被校正到 exact', sessionA.samples.reduce((sum, sample) => sum + sample.tokens, 0), 40);
close('A 会话总输出 = exact', sessionA.sessionOutput, 40);
close('A 模型聚合也校正到 exact', live.models.get(MODEL).outputTokens, 40);

// 会话 B：同一个模型的全新会话，一次 usage 都没报过，第一个 chunk 就该是 2 倍
header('b');
chunk('b', rawText, now + 40);
const sessionB = live.sessions.get('b');
close('B 立刻继承 A 学到的系数', live.calibration.factor(PROVIDER, MODEL), 2);
close('B 首个 chunk 写入 2 × raw', lastSample('b').tokens, 20);
close('B 步内原始估算仍是 raw', sessionB.stepEstimate, 10);
check('B 没有借用 A 的样本', sessionB.samples.length === 1 && sessionB.samples[0].tokens === 20);
// B 补齐同样 4 个 chunk（raw 40、等效 80），usage 报 80 -> observed 2，系数保持 2
chunk('b', rawText, now + 50);
chunk('b', rawText, now + 60);
chunk('b', rawText, now + 70);
message('b', 80, now + 80);
close('B 的 observed 也是 2.0，系数不漂移', live.calibration.factor(PROVIDER, MODEL), 2);
close('B 会话总输出 = exact', sessionB.sessionOutput, 80);

// 会话 C：同 provider、不同模型 -> 独立一行，系数 1
const OTHER = 'deepseek-v4.1-flash';
live.accept({ id: 'c' }, { type: 'request/header', time: now, data: { header: { config: { model: OTHER, provider: PROVIDER } } } });
chunk('c', rawText, now + 90);
close('不同模型各自一张表', live.calibration.factor(PROVIDER, OTHER), 1);
close('不同模型不放大', lastSample('c').tokens, 10);

// 会话 D：同模型、不同 provider -> 也是独立一行
live.accept({ id: 'd' }, { type: 'request/header', time: now, data: { header: { config: { model: MODEL, provider: 'other-provider' } } } });
chunk('d', rawText, now + 100);
close('provider 不同的同名模型不共享', live.calibration.factor('other-provider', MODEL), 1);
close('provider 不同的同名模型不放大', lastSample('d').tokens, 10);

// 会话 E：模型还没确定（没有 request/header）-> 系数 1，即使表里该模型已是 2.0
chunk('e', rawText, now + 110);
const sessionE = live.sessions.get('e');
check('未知模型的会话 model 仍为 null', sessionE.model === null);
close('模型未知时不放大', lastSample('e').tokens, 10);
close('未知模型时 stepEffective 仍是 raw', sessionE.stepEffective, 10);

// 诊断快照：键是 provider|model，系数就是学到的值
const entries = live.calibration.entries();
check('诊断快照按键给出系数', entries.some((row) => row.key === `${PROVIDER}|${MODEL}` && row.factor === 2), JSON.stringify(entries));

// ---- 6. 上报上限：1500 ---------------------------------------------------------

const capLive = new LiveTps({ logger: { warn() {}, info() {} } });
capLive.accept({ id: 'cap' }, { type: 'step/start', time: now });
const capSession = capLive.sessions.get('cap');

/** 直接构造一段窗口样本，按 computeRate 的公式算出速度（不经过 Date.now）。 */
function rateWith(tokens, spanMs) {
	capSession.samples = [{ t: now - spanMs, tokens }];
	return capLive.computeRate(capSession, now);
}

// 5 秒 20000 估算 token = 4000 tok/s，必须正好被削到 1500
check('远超上限的窗口正好削到 1500', rateWith(20000, 5000) === 1500);
check('分母取下限 2s 时同样削到 1500', rateWith(4000, 2000) === 1500); // 2000 tok/s
close('1499 不被削', rateWith(7495, 5000), 1499, 1e-9);
close('1499.9 不被削', rateWith(7499.5, 5000), 1499.9, 1e-9);
check('正好 1500 不被削', rateWith(7500, 5000) === 1500);
check('1500.5 被削到 1500', rateWith(7502.5, 5000) === 1500);

// ---- 汇总 ----------------------------------------------------------------------

console.log(JSON.stringify({ checks, failures }));
process.exit(failures === 0 ? 0 : 1);
