// Renders the built-in asset library from manifest.json. Every clip is
// synthesized in-repo (ffmpeg expression sources), so the library ships with a
// clean license and zero external dependencies. Replace a file + manifest
// entry to swap in curated CC0 material later; re-run with --force to
// re-render everything.
//
// Usage: node scripts/build-builtin-assets.mjs [--force]
import { spawn } from 'node:child_process';
import { mkdir, stat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ASSET_DIR = path.join(ROOT, 'server', 'builtin-assets');
const manifest = JSON.parse(await readFile(path.join(ASSET_DIR, 'manifest.json'), 'utf8'));
const force = process.argv.includes('--force');

const run = (args) => new Promise((resolve, reject) => {
  const child = spawn('ffmpeg', ['-y', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  child.on('error', reject);
  child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(stderr.slice(-600)))));
});

const OUTPUT = ['-ar', '48000', '-ac', '2', '-codec:a', 'libmp3lame', '-b:a', '128k'];
const OUTPUT_96 = ['-ar', '48000', '-ac', '2', '-codec:a', 'libmp3lame', '-b:a', '96k'];
const fade = (seconds, fadeIn = 1.5, fadeOut = 2) =>
  `afade=t=in:st=0:d=${Math.min(fadeIn, seconds * 0.35).toFixed(2)},afade=t=out:st=${Math.max(0, seconds - Math.min(fadeOut, seconds * 0.35)).toFixed(2)}:d=${Math.min(fadeOut, seconds * 0.35).toFixed(2)}`;
const stereo = 'aformat=sample_fmts=fltp:channel_layouts=stereo';

// One filtered lavfi input → mp3.
const single = (input, filters, seconds, { bitrate = OUTPUT, fadeIn = 1.5, fadeOut = 2 } = {}) => [
  ...input, '-t', String(seconds), '-filter_complex',
  `${filters},${fade(seconds, fadeIn, fadeOut)},${stereo}[a]`, '-map', '[a]', ...bitrate,
];
// Two filtered inputs mixed → mp3.
const dual = (inputA, filtersA, inputB, filtersB, seconds, weightB = 1, { bitrate = OUTPUT, fadeIn = 1.5, fadeOut = 2 } = {}) => [
  ...inputA, '-t', String(seconds), ...inputB, '-t', String(seconds), '-filter_complex',
  `[0:a]${filtersA},${stereo}[a];[1:a]${filtersB},volume=${weightB},${stereo}[b];[a][b]amix=inputs=2:duration=first:normalize=0,${fade(seconds, fadeIn, fadeOut)}[out]`,
  '-map', '[out]', ...bitrate,
];
const sfxSingle = (input, filters, seconds, { fadeIn = 0.01, fadeOut = 0.25 } = {}) =>
  single(input, filters, seconds, { bitrate: OUTPUT_96, fadeIn, fadeOut });
const sfxDual = (inputA, filtersA, inputB, filtersB, seconds, weightB = 1, { fadeIn = 0.01, fadeOut = 0.25 } = {}) =>
  dual(inputA, filtersA, inputB, filtersB, seconds, weightB, { bitrate: OUTPUT_96, fadeIn, fadeOut });

const noise = (color, amplitude, seed) => ['-f', 'lavfi', '-i', `anoisesrc=color=${color}:amplitude=${amplitude}:seed=${seed}:sample_rate=48000`];
// Single quotes protect the commas inside the expression from the
// filtergraph parser (spawn passes args verbatim, so shell-style quoting is
// ffmpeg's own arg-level quoting here).
const expr = (expression) => ['-f', 'lavfi', '-i', `aevalsrc='(${expression})':s=48000`];

// Gated decaying tone: burst every `period` seconds.
const burst = (period, gate, decay, tone) => `if(between(mod(t,${period}),0,${gate}),exp(-${decay}*mod(t,${period}))*(${tone}),0)`;

// Pentatonic / harmonic arpeggio helper for musical loops (pure expression).
const pluckNote = (period, offset, freq, decay = 4.2, amp = 0.22) =>
  `if(between(mod(t+${period - offset},${period}),0,${Math.min(period, 2.2)}),exp(-${decay}*mod(t+${period - offset},${period}))*${amp}*(sin(2*PI*${freq}*t)+0.42*sin(2*PI*${(freq * 2).toFixed(2)}*t)+0.16*sin(2*PI*${(freq * 3).toFixed(2)}*t)),0)`;

const RECIPES = {
  // --- 原有 20 条（保持兼容） ---
  'ambient-rain-light': () => single(noise('white', 0.3, 11), 'highpass=f=400,lowpass=f=2400,tremolo=f=0.3:d=0.15', 24),
  'ambient-rain-heavy': () => single(noise('white', 0.5, 23), 'highpass=f=200,lowpass=f=3200,tremolo=f=0.8:d=0.3', 24),
  'ambient-sea-waves': () => single(noise('pink', 0.6, 31), 'lowpass=f=900,tremolo=f=0.11:d=0.65', 28),
  'ambient-city-night': () => dual(
    noise('brown', 0.4, 7), 'lowpass=f=400',
    ['-f', 'lavfi', '-i', 'sine=frequency=55:sample_rate=48000'], 'volume=0.10', 24, 0.5,
  ),
  'ambient-forest': () => dual(
    noise('pink', 0.22, 41), 'lowpass=f=1200',
    expr(burst(3.7, 0.06, 40, '0.9*sin(2*PI*(2600+400*sin(2*PI*22*mod(t,3.7)))*t)')), 'highpass=f=1500', 28, 0.5,
  ),
  'ambient-fire': () => dual(
    noise('brown', 0.18, 53), 'lowpass=f=500',
    expr('if(lt(random(0),0.006),(random(1)*2-1),0)'), 'highpass=f=2000', 24, 0.9,
  ),
  'ambient-wind': () => single(noise('pink', 0.4, 67), 'highpass=f=80,lowpass=f=500,tremolo=f=0.1:d=0.55', 24),
  'ambient-room': () => dual(
    noise('brown', 0.14, 79), 'lowpass=f=260',
    ['-f', 'lavfi', '-i', 'sine=frequency=50:sample_rate=48000'], 'volume=0.06', 24, 0.5,
  ),
  'sfx-door-knock': () => single(expr(burst(1.1, 0.09, 26, 'sin(2*PI*90*t)+0.4*sin(2*PI*181*t)')), 'lowpass=f=900', 4),
  'sfx-door-creak': () => single(expr('0.22*sin(2*PI*(240+320*t)*t)*(0.6+0.4*sin(2*PI*7*t))'), 'highpass=f=150', 2.8),
  'sfx-footsteps': () => single(expr(burst(0.62, 0.16, 20, '2*(random(0)-0.5)*3')), 'highpass=f=400,lowpass=f=4000', 6),
  'sfx-whoosh': () => single(noise('white', 0.5, 97), 'highpass=f=400,lowpass=f=2400,tremolo=f=2:d=0.6', 2.6),
  'sfx-thunder': () => single(noise('brown', 0.9, 83), 'lowpass=f=260', 3),
  'sfx-glass-clink': () => single(expr(burst(0.55, 0.18, 32, '0.4*(sin(2*PI*2093*t)+sin(2*PI*2637*t))')), 'highpass=f=1200', 1.2),
  'sfx-crowd': () => single(noise('pink', 0.4, 59), 'lowpass=f=1200,tremolo=f=2.6:d=0.35,tremolo=f=0.9:d=0.4', 12),
  'sfx-heartbeat': () => single(expr(`if(between(mod(t,1),0,0.10),exp(-28*mod(t,1))*sin(2*PI*52*t),if(between(mod(t,1),0.22,0.30),0.7*exp(-30*mod(t,1))*sin(2*PI*48*t),0))`), 'lowpass=f=200', 10),
  'music-pad-suspense': () => single(expr('(0.55+0.45*sin(2*PI*0.06*t))*0.11*(sin(2*PI*110*t)+sin(2*PI*130.81*t)+sin(2*PI*164.81*t))'), 'lowpass=f=900', 28),
  'music-pad-warm': () => single(expr('(0.6+0.4*sin(2*PI*0.15*t))*0.10*(sin(2*PI*220*t)+sin(2*PI*277.18*t)+sin(2*PI*329.63*t))'), 'lowpass=f=1400', 28),
  'music-pad-sad': () => single(expr('(0.55+0.45*sin(2*PI*0.08*t))*0.10*(sin(2*PI*196*t)+sin(2*PI*233.08*t)+sin(2*PI*293.66*t))'), 'lowpass=f=1200', 28),
  'music-pulse-tension': () => single(expr(burst(0.5, 0.22, 9, '(0.8+0.2*sin(2*PI*4*t))*sin(2*PI*55*t)*1.6')), 'lowpass=f=400', 24),

  // --- 新增 12 条环境声（中国小说高频场景） ---
  'ambient-bamboo-wind': () => dual(
    noise('pink', 0.28, 101), 'highpass=f=600,lowpass=f=3600,tremolo=f=0.22:d=0.45',
    expr(burst(4.3, 0.08, 35, '0.45*sin(2*PI*420*t)+0.25*sin(2*PI*890*t)')), 'aecho=0.8:0.7:45|91:0.3|0.18', 16, 0.35, { bitrate: OUTPUT_96 },
  ),
  'ambient-stream': () => dual(
    noise('white', 0.24, 107), 'bandpass=f=1100:width_type=h:w=900,tremolo=f=1.7:d=0.25',
    noise('pink', 0.32, 109), 'lowpass=f=650,tremolo=f=0.45:d=0.3', 16, 0.85, { bitrate: OUTPUT_96 },
  ),
  'ambient-cave-drip': () => dual(
    noise('brown', 0.16, 113), 'lowpass=f=220',
    expr(burst(2.9, 0.07, 42, '0.7*sin(2*PI*(1180+650*mod(t,2.9))*t)')), 'aecho=0.8:0.88:73|151|241:0.42|0.30|0.18', 16, 0.75, { bitrate: OUTPUT_96 },
  ),
  'ambient-desert-wind': () => dual(
    noise('pink', 0.45, 127), 'bandpass=f=340:width_type=h:w=280,tremolo=f=0.14:d=0.65',
    noise('white', 0.16, 131), 'highpass=f=2600,lowpass=f=6500,tremolo=f=0.33:d=0.5', 16, 0.55, { bitrate: OUTPUT_96 },
  ),
  'ambient-snow-storm': () => dual(
    noise('pink', 0.52, 137), 'bandpass=f=480:width_type=h:w=420,tremolo=f=0.28:d=0.6',
    expr('0.08*(0.5+0.5*sin(2*PI*0.18*t))*sin(2*PI*(520+110*sin(2*PI*0.12*t))*t)'), 'bandpass=f=560:width_type=h:w=240', 16, 0.45, { bitrate: OUTPUT_96 },
  ),
  'ambient-tavern': () => dual(
    noise('pink', 0.36, 139), 'bandpass=f=620:width_type=h:w=700,tremolo=f=3.1:d=0.35,tremolo=f=0.7:d=0.3',
    expr(burst(3.4, 0.14, 30, '0.28*(sin(2*PI*1960*t)+sin(2*PI*2490*t))')), 'highpass=f=1200', 16, 0.35, { bitrate: OUTPUT_96 },
  ),
  'ambient-temple': () => dual(
    noise('brown', 0.15, 149), 'lowpass=f=280',
    expr('(0.55+0.45*sin(2*PI*0.09*t))*0.09*(sin(2*PI*136.1*t)+0.5*sin(2*PI*272.2*t)+0.25*sin(2*PI*408.3*t))'), 'lowpass=f=700,aecho=0.8:0.88:90|180:0.4|0.2', 16, 0.7, { bitrate: OUTPUT_96 },
  ),
  'ambient-night-insects': () => dual(
    noise('pink', 0.12, 151), 'lowpass=f=500',
    expr('0.12*sin(2*PI*4350*t)*(0.5+0.5*sin(2*PI*28*t))*if(between(mod(t,1.8),0,0.65),1,0)+0.09*sin(2*PI*3820*t)*(0.5+0.5*sin(2*PI*19*t))*if(between(mod(t+0.8,2.3),0,0.5),1,0)'),
    'highpass=f=2600,aecho=0.8:0.7:35:0.2', 16, 0.75, { bitrate: OUTPUT_96 },
  ),
  'ambient-cafe': () => dual(
    noise('pink', 0.25, 157), 'bandpass=f=520:width_type=h:w=550,tremolo=f=2.1:d=0.22',
    expr(burst(4.6, 0.12, 34, '0.24*(sin(2*PI*2350*t)+0.7*sin(2*PI*3120*t))')), 'highpass=f=1400', 16, 0.3, { bitrate: OUTPUT_96 },
  ),
  'ambient-office': () => dual(
    noise('brown', 0.16, 163), 'lowpass=f=320',
    expr('if(lt(random(0),0.014)*if(between(mod(t,2.4),0,1.5),1,0),(random(1)*2-1)*0.45,0)'), 'bandpass=f=2200:width_type=h:w=1800', 16, 0.45, { bitrate: OUTPUT_96 },
  ),
  'ambient-train-cabin': () => dual(
    noise('brown', 0.42, 167), 'lowpass=f=320',
    expr('if(between(mod(t,1.25),0,0.06),exp(-38*mod(t,1.25))*sin(2*PI*72*t),if(between(mod(t,1.25),0.14,0.20),0.75*exp(-38*mod(t-0.14,1.25))*sin(2*PI*66*t),0))'),
    'lowpass=f=260', 16, 0.9, { bitrate: OUTPUT_96 },
  ),
  'ambient-spaceship-hum': () => dual(
    noise('brown', 0.22, 173), 'lowpass=f=240',
    expr('(0.65+0.35*sin(2*PI*0.17*t))*0.13*(sin(2*PI*64*t)+0.6*sin(2*PI*128.4*t)+0.25*sin(2*PI*192.9*t))'), 'lowpass=f=450', 16, 0.8, { bitrate: OUTPUT_96 },
  ),

  // --- 新增 18 条动作拟音（仙侠/武侠/古风/悬疑/都市） ---
  'sfx-door-slam': () => sfxDual(
    expr('exp(-14*t)*(0.85*sin(2*PI*(95-35*min(t,0.3))*t)+0.4*sin(2*PI*180*t))'), 'lowpass=f=500,aecho=0.8:0.75:27|61:0.35|0.18',
    noise('brown', 0.7, 179), 'lowpass=f=700,afade=t=out:st=0.04:d=0.35', 1.6, 0.65,
  ),
  'sfx-sword-draw': () => sfxDual(
    expr('exp(-2.8*t)*(0.32*sin(2*PI*(1850+920*t)*t)+0.22*sin(2*PI*(3140+1250*t)*t)+0.12*sin(2*PI*(4920+900*t)*t))'), 'highpass=f=1400,aecho=0.8:0.8:23|53:0.32|0.18',
    noise('white', 0.35, 181), 'bandpass=f=3600:width_type=h:w=1800,afade=t=in:st=0:d=0.12,afade=t=out:st=0.35:d=0.9', 1.8, 0.5,
  ),
  'sfx-sword-clash': () => sfxDual(
    expr('exp(-4.2*t)*(0.45*sin(2*PI*2420*t)+0.38*sin(2*PI*3670*t)+0.3*sin(2*PI*5110*t)+0.22*sin(2*PI*6430*t))'), 'highpass=f=1200,aecho=0.85:0.85:19|47|89:0.4|0.26|0.14',
    noise('white', 0.65, 191), 'highpass=f=1800,afade=t=out:st=0.02:d=0.18', 2.0, 0.55,
  ),
  'sfx-arrow-fly': () => sfxDual(
    noise('white', 0.55, 193), 'bandpass=f=2200:width_type=h:w=1400,afade=t=in:st=0:d=0.18,afade=t=out:st=0.32:d=0.55',
    expr('if(between(t,0.05,0.65),exp(-5*(t-0.05))*0.35*sin(2*PI*(1600-950*(t-0.05))*t),if(between(t,0.72,0.95),exp(-26*(t-0.72))*0.7*sin(2*PI*140*t),0))'), 'highpass=f=90', 1.5, 0.85,
  ),
  'sfx-qi-burst': () => sfxDual(
    expr('exp(-1.9*t)*(0.55*sin(2*PI*(110-48*min(t,0.8))*t)+0.3*sin(2*PI*(220+180*t)*t)*(0.6+0.4*sin(2*PI*18*t)))'), 'lowpass=f=1600,aecho=0.85:0.88:37|83|149:0.45|0.3|0.18',
    noise('pink', 0.6, 197), 'bandpass=f=680:width_type=h:w=700,afade=t=in:st=0:d=0.06,afade=t=out:st=0.25:d=1.6', 2.4, 0.65,
  ),
  'sfx-horse-gallop': () => sfxSingle(
    expr('if(between(mod(t,0.48),0,0.05),exp(-48*mod(t,0.48))*0.7*(random(0)*2-1),if(between(mod(t,0.48),0.09,0.14),exp(-48*mod(t-0.09,0.48))*0.65*(random(1)*2-1),if(between(mod(t,0.48),0.19,0.24),exp(-48*mod(t-0.19,0.48))*0.8*(random(2)*2-1),0)))'),
    'bandpass=f=620:width_type=h:w=850,aecho=0.8:0.7:29:0.2', 5.0, { fadeIn: 0.25, fadeOut: 0.6 },
  ),
  'sfx-table-slam': () => sfxDual(
    expr('exp(-18*t)*(0.9*sin(2*PI*115*t)+0.55*sin(2*PI*240*t))'), 'lowpass=f=600,aecho=0.8:0.75:21|47:0.3|0.15',
    noise('pink', 0.65, 199), 'bandpass=f=900:width_type=h:w=900,afade=t=out:st=0.02:d=0.16', 1.4, 0.55,
  ),
  'sfx-punch-impact': () => sfxDual(
    expr('exp(-22*t)*(0.95*sin(2*PI*(88-35*min(t,0.15))*t)+0.35*sin(2*PI*150*t))'), 'lowpass=f=360',
    noise('brown', 0.75, 211), 'lowpass=f=950,afade=t=out:st=0.02:d=0.14', 1.2, 0.55,
  ),
  'sfx-go-stone': () => sfxSingle(
    expr('exp(-52*t)*(0.65*sin(2*PI*1820*t)+0.5*sin(2*PI*3410*t)+0.35*sin(2*PI*5280*t))+exp(-28*t)*0.3*sin(2*PI*420*t)'),
    'highpass=f=220,aecho=0.8:0.7:17|37:0.22|0.10', 1.2, { fadeIn: 0.002, fadeOut: 0.2 },
  ),
  'sfx-temple-bell': () => sfxSingle(
    expr('exp(-0.85*t)*(0.45*sin(2*PI*146.8*t)+0.35*sin(2*PI*293.7*t)+0.24*sin(2*PI*442.1*t)+0.16*sin(2*PI*622.5*t)+0.10*sin(2*PI*879.2*t))'),
    'lowpass=f=2200,aecho=0.85:0.90:67|143|233:0.42|0.30|0.18', 5.5, { fadeIn: 0.005, fadeOut: 1.0 },
  ),
  'sfx-wind-chime': () => sfxSingle(
    expr(`${pluckNote(2.8, 0.0, 2093, 2.6, 0.24)}+${pluckNote(2.8, 0.22, 2637, 2.6, 0.22)}+${pluckNote(2.8, 0.48, 3136, 2.8, 0.20)}+${pluckNote(2.8, 0.82, 3520, 2.8, 0.18)}`),
    'highpass=f=1200,aecho=0.8:0.82:31|71:0.32|0.16', 2.8, { fadeIn: 0.01, fadeOut: 0.5 },
  ),
  'sfx-water-splash': () => sfxDual(
    noise('white', 0.65, 223), 'bandpass=f=1600:width_type=h:w=1800,afade=t=in:st=0:d=0.04,afade=t=out:st=0.2:d=1.4',
    expr('exp(-7*t)*0.55*sin(2*PI*(180+140*exp(-12*t))*t)'), 'lowpass=f=500', 2.2, 0.75,
  ),
  'sfx-fire-ignite': () => sfxDual(
    noise('brown', 0.85, 227), 'lowpass=f=480,afade=t=in:st=0:d=0.08,afade=t=out:st=0.35:d=1.6',
    noise('white', 0.42, 229), 'bandpass=f=1800:width_type=h:w=1400,tremolo=f=11:d=0.4,afade=t=in:st=0:d=0.05,afade=t=out:st=0.25:d=1.4', 2.4, 0.6,
  ),
  'sfx-chains': () => sfxSingle(
    expr(burst(0.36, 0.16, 18, '(0.35*sin(2*PI*2180*t)+0.30*sin(2*PI*3470*t)+0.25*sin(2*PI*4890*t))*(0.5+0.5*random(0))')),
    'highpass=f=1200,aecho=0.8:0.8:31|67:0.35|0.18', 3.0, { fadeIn: 0.05, fadeOut: 0.45 },
  ),
  'sfx-phone-ring': () => sfxSingle(
    expr('if(between(mod(t,1.6),0,0.72),0.26*(sin(2*PI*880*t)+0.7*sin(2*PI*1318.5*t))*(0.55+0.45*sin(2*PI*16*t)),0)'),
    'bandpass=f=1200:width_type=h:w=1400', 3.5, { fadeIn: 0.02, fadeOut: 0.2 },
  ),
  'sfx-typing': () => sfxSingle(
    expr('if(lt(random(0),0.025)*if(between(mod(t,0.14),0,0.03),1,0),(random(1)*2-1)*0.75,0)'),
    'bandpass=f=2600:width_type=h:w=2200', 4.0, { fadeIn: 0.05, fadeOut: 0.3 },
  ),
  'sfx-car-brake': () => sfxDual(
    expr('if(between(t,0,1.6),exp(-1.1*t)*0.28*(sin(2*PI*(2450-420*t)*t)+0.5*sin(2*PI*(3120-520*t)*t)),0)'), 'bandpass=f=2200:width_type=h:w=1400',
    expr('if(between(t,1.1,2.2),0.24*(sin(2*PI*415*t)+sin(2*PI*523.25*t)),0)'), 'lowpass=f=1800', 2.6, 0.9,
  ),
  'sfx-siren-far': () => sfxSingle(
    expr('0.18*(0.5+0.5*sin(2*PI*0.18*t))*sin(2*PI*(720+210*sin(2*PI*0.75*t))*t)'),
    'bandpass=f=900:width_type=h:w=700,aecho=0.8:0.85:53|113:0.35|0.2', 6.0, { fadeIn: 0.8, fadeOut: 1.2 },
  ),

  // --- 新增 10 条配乐（古风/武侠/权谋/都市/史诗/推理/科幻） ---
  'music-guzheng-serene': () => single(
    expr(`${pluckNote(6, 0.0, 293.66, 2.2, 0.22)}+${pluckNote(6, 0.75, 329.63, 2.4, 0.20)}+${pluckNote(6, 1.5, 440.0, 2.2, 0.22)}+${pluckNote(6, 2.25, 523.25, 2.4, 0.18)}+${pluckNote(6, 3.0, 587.33, 2.0, 0.22)}+${pluckNote(6, 3.75, 440.0, 2.3, 0.19)}+${pluckNote(6, 4.5, 392.0, 2.2, 0.20)}+${pluckNote(6, 5.25, 329.63, 2.4, 0.18)}`),
    'lowpass=f=3200,aecho=0.85:0.88:59|127:0.35|0.18', 18, { bitrate: OUTPUT_96 },
  ),
  'music-xiao-lonely': () => dual(
    expr('(0.55+0.45*sin(2*PI*0.11*t))*0.16*sin(2*PI*(if(lt(mod(t,9),3),440,if(lt(mod(t,9),6),392,329.63))+3.5*sin(2*PI*5.2*t))*t)'),
    'lowpass=f=1800,aecho=0.85:0.90:71|157:0.4|0.22',
    noise('pink', 0.05, 233), 'bandpass=f=1600:width_type=h:w=900', 18, 0.5, { bitrate: OUTPUT_96 },
  ),
  'music-pipa-ambush': () => single(
    expr(`${pluckNote(1.6, 0.0, 293.66, 9, 0.26)}+${pluckNote(1.6, 0.2, 329.63, 9, 0.22)}+${pluckNote(1.6, 0.4, 440.0, 9, 0.26)}+${pluckNote(1.6, 0.6, 466.16, 9, 0.24)}+${pluckNote(1.6, 0.8, 440.0, 9, 0.26)}+${pluckNote(1.6, 1.0, 329.63, 9, 0.22)}+${pluckNote(1.6, 1.2, 293.66, 9, 0.26)}+${pluckNote(1.6, 1.4, 220.0, 8, 0.24)}`),
    'highpass=f=180,lowpass=f=3600,aecho=0.82:0.8:37|79:0.28|0.14', 16, { bitrate: OUTPUT_96 },
  ),
  'music-war-drums': () => dual(
    expr('if(between(mod(t,1.0),0,0.22),exp(-10*mod(t,1.0))*0.75*sin(2*PI*(62-14*mod(t,1.0))*t),if(between(mod(t,1.0),0.5,0.68),exp(-12*mod(t-0.5,1.0))*0.62*sin(2*PI*58*t),if(between(mod(t,1.0),0.75,0.9),exp(-14*mod(t-0.75,1.0))*0.52*sin(2*PI*66*t),0)))'),
    'lowpass=f=280,aecho=0.85:0.85:43|97:0.35|0.2',
    noise('brown', 0.25, 239), 'bandpass=f=180:width_type=h:w=160,tremolo=f=2:d=0.6', 16, 0.4, { bitrate: OUTPUT_96 },
  ),
  'music-cello-dark': () => single(
    expr('(0.6+0.4*sin(2*PI*0.08*t))*0.13*(sin(2*PI*73.42*t)+0.65*sin(2*PI*146.83*t)+0.4*sin(2*PI*220.0*t)+0.25*sin(2*PI*87.31*t))'),
    'lowpass=f=820,aecho=0.85:0.88:61|131:0.35|0.2', 18, { bitrate: OUTPUT_96 },
  ),
  'music-piano-memory': () => single(
    expr(`${pluckNote(6, 0.0, 261.63, 1.8, 0.22)}+${pluckNote(6, 1.0, 329.63, 1.8, 0.20)}+${pluckNote(6, 2.0, 392.0, 1.8, 0.21)}+${pluckNote(6, 3.0, 493.88, 1.8, 0.19)}+${pluckNote(6, 4.0, 440.0, 1.8, 0.20)}+${pluckNote(6, 5.0, 329.63, 1.8, 0.18)}`),
    'lowpass=f=2400,aecho=0.85:0.88:53|113:0.32|0.16', 18, { bitrate: OUTPUT_96 },
  ),
  'music-piano-sorrow': () => single(
    expr(`${pluckNote(6, 0.0, 220.0, 1.6, 0.22)}+${pluckNote(6, 1.2, 261.63, 1.6, 0.20)}+${pluckNote(6, 2.4, 329.63, 1.6, 0.19)}+${pluckNote(6, 3.6, 293.66, 1.6, 0.20)}+${pluckNote(6, 4.8, 196.0, 1.6, 0.21)}`),
    'lowpass=f=2000,aecho=0.85:0.90:67|139:0.38|0.20', 18, { bitrate: OUTPUT_96 },
  ),
  'music-epic-brass': () => dual(
    expr('(0.6+0.4*sin(2*PI*0.12*t))*0.14*(sin(2*PI*98*t)+0.7*sin(2*PI*146.83*t)+0.55*sin(2*PI*196*t)+0.4*sin(2*PI*293.66*t)+0.25*sin(2*PI*392*t))'),
    'lowpass=f=1400,aecho=0.85:0.88:59|127:0.38|0.22',
    expr(burst(1.0, 0.2, 9, '0.45*sin(2*PI*55*t)')), 'lowpass=f=220', 16, 0.6, { bitrate: OUTPUT_96 },
  ),
  'music-mystery-clock': () => dual(
    expr('if(between(mod(t,1.0),0,0.03),exp(-75*mod(t,1.0))*0.42*sin(2*PI*1760*t),if(between(mod(t,1.0),0.5,0.53),exp(-75*mod(t-0.5,1.0))*0.32*sin(2*PI*1396*t),0))'),
    'highpass=f=600,aecho=0.8:0.75:41|89:0.25|0.12',
    expr('(0.5+0.5*sin(2*PI*0.09*t))*0.10*(sin(2*PI*110*t)+0.7*sin(2*PI*130.81*t)+0.5*sin(2*PI*155.56*t))'), 'lowpass=f=700', 16, 0.85, { bitrate: OUTPUT_96 },
  ),
  'music-scifi-synth': () => single(
    expr('(0.55+0.45*sin(2*PI*0.14*t))*0.12*(sin(2*PI*130.81*t)+sin(2*PI*196.0*t)+0.7*sin(2*PI*(261.63+1.8*sin(2*PI*0.3*t))*t)+0.4*sin(2*PI*392.0*t))'),
    'lowpass=f=1800,aecho=0.85:0.90:83|173:0.42|0.24', 18, { bitrate: OUTPUT_96 },
  ),
};

let rendered = 0;
let skipped = 0;
for (const asset of manifest.assets) {
  const target = path.join(ASSET_DIR, asset.file);
  await mkdir(path.dirname(target), { recursive: true });
  if (!force) {
    try { await stat(target); skipped += 1; continue; } catch { /* render */ }
  }
  const recipe = RECIPES[asset.id];
  if (!recipe) throw new Error(`manifest 资产 ${asset.id} 没有对应的合成配方`);
  await run(['-y', ...recipe(), target]);
  rendered += 1;
  console.log(`✓ ${asset.id} → ${path.relative(ROOT, target)}`);
}
console.log(`内置素材库：${rendered} 条渲染，${skipped} 条已存在跳过（--force 重渲染）`);
