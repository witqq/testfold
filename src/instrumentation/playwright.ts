import { test as base, type Page, type TestInfo } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { SourceMap } from 'node:module';
import { readFileSync, realpathSync } from 'node:fs';
import { relative, resolve, dirname } from 'node:path';
import { emit } from './events.js';

export interface CoverageOptions {
  trustedOrigins: string[];
  /** Browser URL pathname to local source map filename */
  maps: Record<string, string>;
}
export function coverageFixture(options: CoverageOptions) {
  const origins = new Set(
    options.trustedOrigins.map((o) => {
      const url = new URL(o);
      if (url.origin !== o || !['https:', 'http:'].includes(url.protocol))
        throw Error('Specify exact HTTP(S) origins');
      return o;
    }),
  );
  const fixture = async (
    { page }: { page: Page },
    use: (v: void) => Promise<void>,
    info: TestInfo,
  ) => {
    const dir = process.env.TESTFOLD_COVERAGE_DIR;
    if (!dir) return use();
    if (process.env.NODE_ENV !== 'test' || info.project.use.serviceWorkers !== 'block')
      throw Error('Set NODE_ENV=test and serviceWorkers: block');
    const id = randomUUID(),
      requests: string[] = [],
      files = new Set<string>();
    let valid = true;
    const incomplete = () => {
      valid = false;
      emit(dir, 'incomplete', id);
    };
    const context = page.context();
    context.on('page', incomplete);
    page.on('worker', incomplete);
    page.on('frameattached', incomplete);
    await context.route('**/*', async (route) => {
      const request = route.request(),
        url = new URL(request.url());
      if (!origins.has(url.origin)) return route.fallback();
      const token = randomUUID();
      requests.push(token);
      const response = await route.fetch({
        headers: { ...request.headers(), 'x-testfold-id': token },
        maxRedirects: 0,
        maxRetries: 0,
      });
      if (response.status() >= 300 && response.status() < 400) incomplete();
      await route.fulfill({ response });
    });
    await page.coverage.startJSCoverage({ resetOnNavigation: false });
    try {
      await use();
    } finally {
      try {
        const entries = await page.coverage.stopJSCoverage();
        for (const script of entries) {
          if (!script.url || !script.functions.some((fn) => fn.ranges.some((r) => r.count)))
            continue;
          const url = new URL(script.url);
          const path = options.maps[url.pathname];
          if (!origins.has(url.origin) || !path) {
            incomplete();
            continue;
          }
          if (!path.endsWith('.map') || script.source !== readFileSync(path.slice(0, -4), 'utf8')) {
            incomplete();
            continue;
          }
          const map = JSON.parse(readFileSync(path, 'utf8'));
          if (
            map.version !== 3 ||
            !map.mappings ||
            !Array.isArray(map.sourcesContent) ||
            map.sourcesContent.length !== map.sources?.length ||
            !Array.isArray(map.sources) ||
            !map.sources.length
          ) {
            incomplete();
            continue;
          }
          const parsed = new SourceMap(map);
          if (!('originalSource' in parsed.findEntry(Number.MAX_SAFE_INTEGER, 0))) {
            incomplete();
            continue;
          }
          // Include every source contributing to a loaded chunk, including inlined code.
          for (const [i, src] of map.sources.entries()) {
            const source = resolve(dirname(path), map.sourceRoot ?? '', src);
            const file = relative(process.cwd(), source).replaceAll('\\', '/');
            if (
              !file ||
              relative(realpathSync(process.cwd()), realpathSync(source)).replaceAll('\\', '/') !==
                file ||
              file.startsWith('../') ||
              readFileSync(source, 'utf8') !== map.sourcesContent[i]
            ) {
              incomplete();
              continue;
            }
            files.add(file);
          }
        }
      } catch {
        incomplete();
      }
      if (!requests.length || !files.size) incomplete();
      emit(dir, 'client', id, valid ? [...files] : [], requests);
      await info.attach('testfold-' + id, { body: '', contentType: 'text/plain' });
    }
  };
  return { testfoldCoverage: [fixture, { auto: true }] as [typeof fixture, { auto: true }] };
}
export function coverageTest(options: CoverageOptions) {
  return base.extend<{ testfoldCoverage: void }>(coverageFixture(options));
}
