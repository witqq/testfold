import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { relative, join } from 'node:path';
import ts from 'typescript';
import { instrument } from 'testfold/server';

// Build both variants from the same source tree. The browser maps and
// server request events determine which variants each test actually used.
const [cwd, build, fault] = process.argv.slice(2);
const path = (name) => join(cwd, name);
cpSync(path('data'), join(build, 'data'), { recursive: true });
for (const k of ['a', 'b']) {
  const file = k + '-server.ts';
  writeFileSync(join(build, k + '.mjs'), instrument(readFileSync(path(file), 'utf8'), file));
  const out = ts.transpileModule(readFileSync(path(k + '.ts'), 'utf8'), {
    fileName: k + '.ts',
    compilerOptions: {
      sourceMap: true,
      inlineSources: true,
      target: ts.ScriptTarget.ES2022,
    },
  });
  writeFileSync(join(build, k + '.js'), out.outputText);
  const map = JSON.parse(out.sourceMapText);
  map.sourceRoot = relative(build, cwd);
  if (fault !== 'map' || k !== 'a') writeFileSync(join(build, k + '.js.map'), JSON.stringify(map));
}
writeFileSync(
  join(build, 'shared.mjs'),
  instrument(readFileSync(path('shared.ts'), 'utf8'), 'shared.ts'),
);
