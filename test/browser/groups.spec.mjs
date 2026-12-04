import { test, expect } from '@playwright/test';

const check = expect.configure({ timeout: 4_000 });
const button = (page, name) => page.getByRole('button', { name, exact: true });
const calls = page => page.evaluate(() => instances[0].calls);

async function open(page) {
  await page.goto('/test/browser/ui-harness.html');
  await page.waitForFunction(() => typeof mount === 'function');
  await page.evaluate(() => {
    const instance = mount({ buttons: { help: true } });
    instances.push(instance);
    instance.root.querySelector('canvas').tabIndex = 0;
    const bounds = { left: 100, top: 140, right: 220, bottom: 220 };
    const rows = [
      { id: 'group', label: 'Billing', kind: 'Group', parentId: 'outer', bounds },
      { id: 'outer', label: 'Checkout', kind: 'Group', parentId: null, bounds },
      { id: 'one', label: 'Rectangle 1', kind: 'Shape', parentId: 'group', bounds },
      { id: 'two', label: 'Rectangle 2', kind: 'Shape', parentId: 'group', bounds },
    ];
    instance.fitCalls = 0;
    instance.targetOutside = false;
    let selected = [];
    instance.selectFixture = (ids, kind = 'Shape') => { selected = ids; instance.select(kind, { id: ids[0] }); };
    const call = (method, ...args) => instance.calls.push({ method, args });
    Object.assign(instance.editor, {
      async fitViewport() { instance.fitCalls++; instance.targetOutside = false; },
      async getGroupContext({ includeObjects = false } = {}) {
        const { token, revision } = await instance.editor.getSelection();
        const group = selected.length === 1 && selected[0] === 'group';
        return {
          guard: { token, revision }, eligibleCount: selected.length, createError: null,
          groupId: group ? 'group' : null, parentId: group ? 'outer' : 'group',
          canMoveOut: !group && selected.length > 0, moveOutDestinationId: 'outer', connectorCount: group ? 2 : 0,
          objects: includeObjects ? rows.map(row => instance.targetOutside && row.id === 'outer'
            ? { ...row, bounds: { ...row.bounds, left: 2000, right: 2100 } } : row) : [], destinationIds: [null, 'outer'], placementBounds: selected.length ? bounds : null,
        };
      },
      async selectObjects(ids, guard) {
        call('selectObjects', ids, guard);
        instance.selectFixture(ids);
      },
      async createGroup(guard) {
        call('createGroup', guard);
        instance.selectFixture(['group'], 'Group');
        return 'group';
      },
      async ungroup(guard, detach) { call('ungroup', guard, detach); },
      async previewGroupPlacement(request) {
        call('previewGroupPlacement', request);
        if (instance.stalePlacement) throw Object.assign(new Error('The destination group was removed.'), { code: 'StaleGroupDestination' });
        const valid = request.offset.x >= 8;
        return { valid, reason: valid ? null : 'A deeper group would take the selection.', targetBounds: bounds, bounds: [bounds] };
      },
      async commitGroupPlacement(request) { call('commitGroupPlacement', request); },
    });
  });
}

test('keyboard object discovery applies selected rows, then groups the resulting selection', async ({ page }) => {
  await open(page);
  test.setTimeout(15_000);
  const select = button(page, 'Select objects…');
  await check(select).toBeVisible();
  await select.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Select objects' });
  await dialog.getByRole('checkbox', { name: /Rectangle 1/ }).press('Space');
  await dialog.getByRole('checkbox', { name: /Rectangle 2/ }).press('Space');
  await check(dialog.getByText('2 selected')).toBeVisible();
  await button(page, 'Apply').press('Enter');
  await check(dialog).toHaveCount(0);
  await check(select).toBeFocused();
  expect((await calls(page)).find(call => call.method === 'selectObjects').args).toMatchObject([['one', 'two'], { revision: 'r0' }]);
  await check(button(page, 'Group')).toBeVisible();
  await page.locator('canvas').press('Control+g');
  await check(page.getByRole('status')).toContainText('Group created with 2 objects');
  const rename = button(page, 'Rename group');
  await check(rename).toHaveAttribute('data-testid', 'context-toolbar-edit-text');
  await rename.click();
  await check.poll(async () => (await calls(page)).find(call => call.method === 'beginTextEditing')?.args).toEqual(['group']);
  await button(page, 'Help').click();
  await check(page.getByRole('dialog', { name: 'Help' })).toContainText('Ctrl/⌘ Shift G');
});

test('Delete and Ungroup shortcut share confirmation with an affected connector count', async ({ page }) => {
  await open(page);
  test.setTimeout(15_000);
  await page.evaluate(() => instances[0].selectFixture(['group'], 'Group'));
  const canvas = page.locator('canvas');
  await canvas.press('Delete');
  const dialog = page.getByRole('dialog', { name: 'Ungroup' });
  await check(dialog).toContainText('2 connectors');
  await check(dialog).toContainText('clears their waypoints');
  await button(page, 'Cancel').click();
  await check(canvas).toBeFocused();
  expect((await calls(page)).filter(call => call.method === 'ungroup' || call.method === 'deleteSelection')).toHaveLength(0);
  await canvas.press('Meta+Shift+g');
  await button(page, 'Ungroup and detach').click();
  await check(dialog).toHaveCount(0);
  expect((await calls(page)).find(call => call.method === 'ungroup').args).toMatchObject([{ revision: 'r0' }, true]);
});

test('group contents lists direct children with a parent path', async ({ page }) => {
  await open(page);
  test.setTimeout(15_000);
  await page.evaluate(() => instances[0].selectFixture(['group'], 'Group'));
  await button(page, 'More options').click();
  await button(page, 'Group contents').click();
  const dialog = page.getByRole('dialog', { name: 'Group contents' });
  await check(dialog.getByText('Drawing / Checkout / Billing')).toBeVisible();
  await check(dialog.getByRole('checkbox')).toHaveCount(2);
  await dialog.getByRole('checkbox', { name: /Rectangle 2/ }).check();
  await button(page, 'Apply').click();
  expect((await calls(page)).find(call => call.method === 'selectObjects').args[0]).toEqual(['two']);
});

test('keyboard placement rejects an invalid offset, then commits the valid candidate', async ({ page }) => {
  await open(page);
  test.setTimeout(15_000);
  await page.evaluate(() => instances[0].selectFixture(['one']));
  await button(page, 'More options').click();
  await button(page, 'Move out of group').click();
  const dialog = page.getByRole('dialog', { name: 'Move to group' });
  await check(dialog.getByText('A deeper group would take the selection.')).toBeVisible();
  await button(page, 'Choose location').click();
  const placement = page.getByRole('region', { name: 'Place selection' });
  await check(placement).toBeFocused();
  await page.keyboard.press('Enter');
  expect((await calls(page)).filter(call => call.method === 'commitGroupPlacement')).toHaveLength(0);
  await page.keyboard.press('ArrowRight');
  await check(placement.getByText(/Click, tap, or press Enter to place/)).toBeVisible();
  await page.keyboard.press('Enter');
  await check(placement).toHaveCount(0);
  expect((await calls(page)).find(call => call.method === 'commitGroupPlacement').args[0]).toMatchObject({ destinationId: 'outer', offset: { x: 8, y: 0 } });
});

test('select and placement controls are reachable by touch', async ({ browser, baseURL }) => {
  const page = await browser.newPage({ hasTouch: true, baseURL });
  test.setTimeout(15_000);
  try {
    await open(page);
    await button(page, 'Select objects…').tap();
    const dialog = page.getByRole('dialog', { name: 'Select objects' });
    await dialog.getByText('Rectangle 1').tap();
    await button(page, 'Apply').tap();
    await button(page, 'More options').tap();
    await button(page, 'Move out of group').tap();
    await button(page, 'Choose location').tap();
    const placement = page.getByRole('region', { name: 'Place selection' });
    const rect = await placement.boundingBox();
    await page.touchscreen.tap(rect.x + 185, rect.y + 180);
    await check(placement).toHaveCount(0);
    expect((await calls(page)).find(call => call.method === 'commitGroupPlacement').args[0].destinationId).toBe('outer');
  } finally { await page.context().close(); }
});

test('a removed destination clears the placement and reports what changed', async ({ page }) => {
  await open(page);
  test.setTimeout(15_000);
  await page.evaluate(() => instances[0].selectFixture(['one']));
  await button(page, 'More options').click();
  await button(page, 'Move out of group').click();
  await button(page, 'Choose location').click();
  const placement = page.getByRole('region', { name: 'Place selection' });
  await check(placement).toBeFocused();
  await page.evaluate(() => { instances[0].stalePlacement = true; });
  await page.keyboard.press('ArrowRight');
  await check(placement).toHaveCount(0);
  await check(page.getByRole('status')).toContainText('The destination group was removed.');
  await check(button(page, 'More options')).toBeFocused();
});

test('the shared editor hides group editing controls when read-only', async ({ page }) => {
  await open(page);
  test.setTimeout(15_000);
  await page.evaluate(() => { instances[0].selectFixture(['group'], 'Group'); instances[0].setState({ editingEnabled: false }); });
  await check(button(page, 'Select objects…')).toHaveCount(0);
  await page.locator('canvas').press('Control+Shift+g');
  await check(page.getByRole('dialog', { name: 'Ungroup' })).toHaveCount(0);
});

test('choosing an offscreen destination reveals it before previewing placement', async ({ page }) => {
  await open(page);
  test.setTimeout(15_000);
  await page.evaluate(() => { instances[0].selectFixture(['one']); instances[0].targetOutside = true; });
  await button(page, 'More options').click();
  await button(page, 'Move to group…').click();
  const dialog = page.getByRole('dialog', { name: 'Move to group' });
  await check(button(dialog, 'Drawing / Checkout')).toBeVisible();
  await button(dialog, 'Drawing / Checkout').click();
  await check(button(page, 'Choose location')).toBeEnabled();
  expect(await page.evaluate(() => instances[0].fitCalls)).toBe(1);
  expect((await calls(page)).filter(call => call.method === 'previewGroupPlacement').at(-1).args[0].destinationId).toBe('outer');
});

test('placement Escape restores the initiating menu without committing or clearing the selection', async ({ page }) => {
  await open(page);
  test.setTimeout(15_000);
  await page.evaluate(() => instances[0].selectFixture(['one']));
  await button(page, 'More options').click();
  await button(page, 'Move out of group').click();
  await button(page, 'Choose location').click();
  const placement = page.getByRole('region', { name: 'Place selection' });
  await check(placement).toBeFocused();
  await page.keyboard.press('Escape');
  await check(placement).toHaveCount(0);
  await check(button(page, 'More options')).toBeFocused();
  expect((await calls(page)).filter(call => ['commitGroupPlacement', 'cancelInteraction'].includes(call.method))).toHaveLength(0);
});
