// 只在独立演示库使用合成技师，临时创建的保健部负责人和技师在结束时停用。
import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import type { TechnicianAdmin } from '../src/shared/technicians';
import { shiftDate } from '../src/shared/labels';

test('技师离职、原档案调岗复职，保健部负责人按日期查询并跨搜索结果勾选导出', async ({ page, request, viewport }) => {
  test.skip((viewport?.width ?? 0) < 1280, '只在门店电脑写入合成资料');
  test.setTimeout(120_000);
  const info = await (await request.get('/api/public/info')).json();
  expect(info).toMatchObject({ env: 'development', demoHint: true });
  const owner = { username: 'linlan', password: 'yuzu2026' };
  expect((await request.post('/api/auth/login', { data: owner })).ok()).toBe(true);
  const admin = '/api/admin/technicians';
  const initial: TechnicianAdmin = await (await request.get(admin)).json();
  const stamp = Date.now().toString(36).slice(-5).toUpperCase();
  const code = `P${stamp}`;
  const otherCode = `Q${stamp}`;
  const username = `perf${stamp.toLowerCase()}`;
  const displayName = `测试保健部${stamp}`;
  const made = await request.post('/api/staff', { data: { username, displayName, position: 'wellness.lead' } });
  expect(made.status()).toBe(201);
  const { id, temporaryPassword } = await made.json();
  const created: number[] = [];
  const profile = { name: `测试技师${stamp}`, nickname: '小新', gender: 'female', grade: 'standard', kind: 'SPA' };
  try {
    expect((await request.put(`${admin}/rules`, { data: { enabled: true } })).ok()).toBe(true);
    for (const techNo of [code, otherCode]) {
      const saved = await request.post(admin, { data: { ...profile, techNo } });
      expect(saved.ok(), await saved.text()).toBe(true);
      const roster: TechnicianAdmin = await saved.json();
      created.push(roster.technicians.find((t) => t.techNo === techNo)!.id);
    }
    expect((await page.request.post('/api/auth/login', { data: owner })).ok()).toBe(true);
    await page.goto('/crm/technicians');
    await expect(page.getByTestId(`tech-roster-${code}`)).toBeVisible();
    await expect(page.getByTestId('tech-tab-performance')).toHaveCount(0);
    await page.getByTestId(`tech-roster-edit-${code}`).click();
    await page.getByRole('radio', { name: /离职/ }).click();
    await page.getByTestId('technician-save').click();
    await expect(page.getByTestId(`tech-roster-${code}`)).toHaveCount(0);
    await page.getByTestId('tech-tab-departed').click();
    await page.getByTestId('tech-departed-search').fill(code);
    await expect(page.getByTestId(`tech-departed-${code}`)).toContainText('小新');
    await page.getByTestId(`tech-departed-edit-${code}`).click();
    await expect(page.getByTestId('technician-kind')).toHaveValue('SPA');
    await page.getByTestId('technician-kind').selectOption('按摩');
    await page.getByRole('button', { name: '确认复职' }).click();
    await expect(page.getByTestId(`tech-departed-${code}`)).toHaveCount(0);
    await page.getByTestId('tech-tab-roster').click();
    await expect(page.getByTestId(`tech-roster-${code}`)).toContainText('按摩');
    await page.getByTestId('tech-tab-shifts').click();
    const shiftRule = page.getByTestId('tech-shift-end-rule');
    await expect(shiftRule).toHaveCount(0);

    // 两个会话分开，request 一直是店主，只负责准备和收尾。
    await page.request.post('/api/auth/logout');
    const signedIn = await page.request.post('/api/auth/login', { data: { username, password: temporaryPassword } });
    expect(signedIn.ok()).toBe(true);
    const { today } = await signedIn.json();
    expect((await page.request.post('/api/auth/change-password', { data: { currentPassword: temporaryPassword, newPassword: `Test-${stamp}-2026` } })).ok()).toBe(true);
    await page.goto('/crm/technicians/performance');
    await expect(page.getByTestId('tech-tab-performance')).toBeVisible();
    await page.getByTestId('tech-tab-shifts').click();
    await expect(shiftRule).toContainText('班次结束自动下牌');
    await expect(shiftRule).toContainText('需手动下牌');
    await page.getByTestId('tech-tab-performance').click();
    await page.getByTestId('period-picker').getByRole('radio', { name: '自定义' }).click();
    const from = shiftDate(today, -2);
    await page.getByLabel('开始日期', { exact: true }).fill(from);
    const search = page.getByTestId('performance-search');
    const button = page.getByTestId('performance-export');
    await expect(button).toBeDisabled();
    for (const [index, no] of [code, otherCode].entries()) {
      await search.fill(no);
      await expect(page.getByTestId(`performance-row-${no}`)).toContainText('小新');
      await page.getByTestId(`performance-select-${no}`).check();
      await expect(button).toContainText(`导出已选 ${index + 1} 人`);
    }
    const [file] = await Promise.all([page.waitForEvent('download'), button.click()]);
    const csv = await readFile(await file.path(), 'utf8');
    expect(csv.trim().split(/\r?\n/)).toHaveLength(3);
    expect(csv).toContain(`${from},${today},${code},${profile.name},小新,按摩`);
    expect(csv).toContain(`${from},${today},${otherCode},${profile.name},小新,SPA`);

    // 另一个终端改名册，绩效页在 20 秒轮询之前收到通知，更新搜索结果并保留跨组勾选。
    expect((await request.put(`${admin}/${created[1]}`, { data: { ...profile, nickname: '小星' } })).ok()).toBe(true);
    await expect(page.getByTestId(`performance-row-${otherCode}`)).toContainText('小星');
    await expect(button).toContainText('导出已选 2 人');

    for (const [width, height] of [
      [1920, 1080],
      [1280, 720],
      [1355, 903],
      [360, 800],
    ] as const) {
      await page.setViewportSize({ width, height });
      await expect(button).toBeVisible();
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    }
  } finally {
    await request.put(`/api/staff/${id}`, { data: { displayName, active: false } });
    for (const techId of created) await request.put(`${admin}/${techId}`, { data: { ...profile, active: false } });
    await request.put(`${admin}/rules`, { data: { enabled: initial.rules.enabled } });
  }
});
