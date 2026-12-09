import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// docs/openapi.yaml 和代码别漂移：生产链路路由都要有文档，抛出的错误码都要在 ErrorCode 里。
// 纯文本检查（仓库没有 YAML 依赖）；结构校验用 `npx @redocly/cli lint docs/openapi.yaml`。
const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');
const spec = read('../docs/openapi.yaml');
const documentedPaths = new Set([...spec.matchAll(/^ {2}(\/api\S*):$/gm)].map((match) => match[1]));
const toOpenApi = (route) => route.replace(/:(\w+)/g, '{$1}');

test('生产链路路由都写进了 openapi.yaml', () => {
  const breeze = read('./breeze-routes.js');
  const roleBase = breeze.match(/const ROLE_BASE = '([^']+)'/)[1];
  const routes = [
    ...[...breeze.matchAll(/app\.(get|post|put|delete)\(`\$\{ROLE_BASE\}([^`]*)`/g)].map((match) => [match[1], roleBase + match[2]]),
    ...[...`${breeze}\n${read('./production-routes.js')}\n${read('./publish-routes.js')}`.matchAll(/app\.(get|post|put|delete)\('([^']+)'/g)].map((match) => [match[1], match[2]]),
  ];
  assert.ok(routes.length >= 12, `应找到生产链路路由，实际 ${routes.length}`);
  for (const [method, route] of routes) {
    const documented = toOpenApi(route);
    assert.ok(documentedPaths.has(documented), `${method.toUpperCase()} ${route} 不在 openapi.yaml`);
    const block = spec.slice(spec.indexOf(`  ${documented}:\n`)).split(/\n {2}\/api/)[0];
    assert.match(block, new RegExp(`^ {4}${method}:$`, 'm'), `${method.toUpperCase()} ${route} 缺少该方法`);
  }
});

test('服务端抛出的错误码都在 ErrorCode 枚举里', () => {
  const enumStart = spec.indexOf('    ErrorCode:');
  const enumBlock = spec.slice(enumStart, spec.indexOf('    WarningCode:', enumStart));
  assert.ok(enumBlock.length > 100, '找不到 ErrorCode 枚举');
  const warningStart = spec.indexOf('    WarningCode:');
  const warningBlock = spec.slice(warningStart, spec.indexOf('    Error:\n', warningStart));
  assert.ok(warningStart > 0 && warningBlock.includes('REFERENCE_SHORT'), '找不到 WarningCode 枚举');
  // 警告码（warnings[].code）和错误码一样要有文档，记在 WarningCode 里。
  const documented = new Set([...`${enumBlock}\n${warningBlock}`.matchAll(/^ {8}- ([A-Z_]+)/gm)].map((match) => match[1]));
  const sources = ['asr-client.js', 'breeze.js', 'breeze-routes.js', 'production-routes.js', 'publish-routes.js', 'line-takes.js', 'voice-references.js', 'voice-design.js', 'one-click.js'].map((file) => read(`./${file}`)).join('\n');
  const thrown = new Set([...sources.matchAll(/code(?:: |\s*=\s*)'([A-Z][A-Z_]{3,})'/g), ...sources.matchAll(/httpError\(\d{3}, '([A-Z_]+)'/g)].map((match) => match[1]));
  thrown.delete('TASK_CANCELLED'); // 内部控制流，不会出现在 HTTP 响应里
  for (const code of thrown) assert.ok(documented.has(code), `${code} 不在 openapi.yaml 的 ErrorCode 里`);
});

test('openapi.yaml 没有会让 YAML 解析失败的未加引号的 ": "', () => {
  // 仓库里没有 YAML 解析器；这条挡住最常见的坏法：description/summary 的纯文本值里又出现 "key: value"。
  // 有冒号的文本请用单引号包起来。
  const bad = spec.split('\n')
    .map((line, index) => ({ line, number: index + 1 }))
    .filter(({ line }) => /^\s*(?:- )?(?:description|summary): (?!['"|>{[])/.test(line) && /: /.test(line.replace(/^\s*(?:- )?(?:description|summary): /, '')));
  assert.deepEqual(bad.map(({ number, line }) => `${number}: ${line.trim()}`), []);
});
