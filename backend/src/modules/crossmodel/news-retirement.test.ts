/**
 * Pin test — dedicated News Service retirement (2026-12-11).
 *
 * The dedicated home-screen news curator (`news.service.ts` + `news-prefetch`
 * durable cron + Web/Mobile Daily Briefing cards) was removed so users can
 * ask Digby directly for live news updates or schedule custom recurring
 * briefings on any chat. `GET /api/crossmodel/news` remains as a zero-work
 * 200 stub (`{ success: true, data: [], retired: true }`) so older native
 * mobile builds degrade cleanly without HTTP errors or polling loops.
 */
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.resolve(__dirname, '../../../..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('news service retirement', () => {
  it('news.service.ts is deleted and worker.ts no longer registers news-prefetch', () => {
    expect(fs.existsSync(path.join(ROOT, 'backend/src/modules/crossmodel/news.service.ts'))).toBe(false);
    const workerSrc = read('backend/src/worker.ts');
    expect(workerSrc).not.toMatch(/from\s+['"]\.\/modules\/crossmodel\/news\.service['"]/);
    expect(workerSrc).not.toMatch(/id:\s*['"]news-prefetch['"]/);
    expect(workerSrc).not.toMatch(/['"]news-prefetch['"]\s*:/);
  });

  it('GET /api/crossmodel/news answers retired without importing news.service', () => {
    const ctrl = read('backend/src/modules/crossmodel/crossmodel-controller.home.ts');
    const start = ctrl.indexOf('async getNewsHeadlines');
    expect(start).toBeGreaterThan(-1);
    const slice = ctrl.slice(start, start + 450);
    expect(slice).toContain('retired: true');
    expect(slice).not.toContain('news.service');
    expect(slice).not.toContain('prefetchNewsForUser');
  });

  it('web home screen no longer renders or polls the dedicated news service', () => {
    const webPage = read('frontend/app/crossmodel/page.tsx');
    expect(webPage).not.toContain('newsApi');
    expect(webPage).not.toContain('news-polling');
    expect(webPage).not.toContain("tHome('dailyBriefing')");
  });
});
