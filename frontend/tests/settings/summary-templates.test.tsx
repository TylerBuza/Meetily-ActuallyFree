import React from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type { TemplateDefinition } from '../../src/lib/summary-templates';
import { I18nProvider, LOCALE_STORAGE_KEY, type Locale } from '../../src/i18n';
import { installWindow } from '../i18n/window';

// Keep the real Radix root and Close button. Render the DOM-dependent portal
// and layer in place; Escape and outside presses reach the same onOpenChange.
const { Root, Close, Trigger, Title, Description } = await import('@radix-ui/react-dialog');
const wrap = ({ children }: { children: React.ReactNode }) => <>{children}</>;
mock.module('@radix-ui/react-dialog', () => ({
  Root, Close, Trigger, Title, Description, Portal: wrap, Content: 'div', Overlay: 'div',
}));
const errors: string[] = [];
mock.module('sonner', () => ({ toast: { success: () => {}, error: (message: string) => errors.push(message) } }));

const standard = { id: 'standard_meeting', name: 'Standard Meeting Notes', description: 'General' };
const daily = { id: 'daily_standup', name: 'Daily Standup', description: 'Blockers' };
const custom = new Map<string, TemplateDefinition>();
const calls: Array<[string, any]> = [];
let preferred: string;
let failing: string;
let hold: { command: string; promise: Promise<void> } | undefined;
function delayNext(command: string) {
  let release!: () => void;
  hold = { command, promise: new Promise<void>(resolve => { release = resolve; }) };
  return release;
}

mock.module('@tauri-apps/api/core', () => ({ invoke: async (command: string, args: any) => {
  calls.push([command, args]);
  const delayed = hold?.command === command ? hold.promise : undefined;
  if (delayed) hold = undefined;
  const id = args?.templateId;
  if (command === 'api_list_templates') {
    const rows = [
      ...[standard, daily].map(t => ({ ...t, isCustom: false })),
      ...Array.from(custom, ([id, { name, description }]) => ({ id, name, description, isCustom: true })),
    ].map(t => ({ ...t, isDefault: t.id === preferred }));
    await delayed;
    if (command === failing) throw new Error('Fixture failure');
    return rows;
  }
  await delayed;
  if (command === failing) throw new Error('Fixture failure');
  switch (command) {
    case 'api_get_template_details':
      return { id, definition: structuredClone(custom.get(id)) };
    case 'api_save_custom_template':
      if (custom.has(id) !== args.editing) throw new Error('Unexpected create or edit');
      custom.set(id, JSON.parse(args.templateJson));
      return id;
    case 'api_set_default_template':
      preferred = id;
      return;
    case 'api_delete_custom_template':
      if (!custom.delete(id)) throw new Error('Unknown custom template');
      if (preferred === id) preferred = standard.id;
      return;
    default:
      throw new Error(`Unexpected command: ${command}`);
  }
} }));

const { TooltipProvider } = await import('../../src/components/ui/tooltip');
const { DialogContent } = await import('../../src/components/ui/dialog');
const { Select } = await import('../../src/components/ui/select');
const { SummaryTemplateSettings, MeetingTemplateManager } = await import('../../src/components/SummaryTemplateSettings');
const { useTemplates } = await import('../../src/hooks/meeting-details/useTemplates');
let picker: ReturnType<typeof useTemplates>;
function Meeting({ id }: { id: string }) {
  picker = useTemplates(id);
  const [open, setOpen] = React.useState(true);
  return open ? <MeetingTemplateManager templates={picker} onClose={() => setOpen(false)} /> : null;
}

let view: ReactTestRenderer;
const show = (meetingId?: string) => act(async () => {
  view.update(<TooltipProvider>{meetingId ? <Meeting id={meetingId} /> : <SummaryTemplateSettings />}</TooltipProvider>);
});
const text = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(text).join('');
const buttons = (label: string) => view.root.findAllByType('button')
  .filter(n => (n.props['aria-label'] || text(n)) === label);
const click = (label: string, index = 0) => act(async () => {
  const button = buttons(label)[index];
  expect(button).toBeDefined();
  expect(button.props.disabled).toBeFalsy();
  await button.props.onClick(new Event('click'));
});
const field = (name: string) => view.root.find(n =>
  (n.type === 'input' || n.type === 'textarea') && (n.props.id ?? n.props['aria-label']) === name);
const type = (name: string, value: string) => act(() => { field(name).props.onChange({ target: { value } }); });
const alert = () => text(view.root.findByProps({ role: 'alert' }));
const markedDefault = () => view.root.findAllByType('li').filter(n => text(n).includes('Default')).map(text);
const dismissTop = () => act(() => view.root.findAllByType(Root).at(-1)!.props.onOpenChange(false));
const saves = () => calls.filter(([cmd]) => cmd === 'api_save_custom_template');
const fixture = {
  name: 'Review', description: 'Short', extra: { future: true },
  sections: [{ title: 'Risks', instruction: 'Rank them', format: 'table' as const,
    item_format: '| Risk |\n| --- |', example_item_format: 'Keep this too', extra: 3 }],
};
beforeEach(() => {
  // Radix Select and Tooltip clean up their event listeners on unmount.
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { setTimeout, clearTimeout } });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new EventTarget() });
  preferred = standard.id;
  failing = '';
  hold = undefined;
  custom.clear();
  errors.length = 0;
  calls.length = 0;
  view = create(<></>);
});
afterEach(() => {
  act(() => view.unmount());
  Reflect.deleteProperty(globalThis, 'document');
  Reflect.deleteProperty(globalThis, 'window');
});

test('Settings creates a complete template, persists the default across routes and supports built-ins', async () => {
  await show();
  expect(markedDefault()).toEqual([expect.stringContaining(standard.name)]);
  expect(buttons(`Edit ${daily.name}`)).toHaveLength(0);
  expect(buttons(`Delete ${standard.name}`)).toHaveLength(0);
  await click('New template');
  type('template-name', daily.name);
  type('template-description', 'Next steps');
  type('Section title', 'Actions');
  type('Section instruction', 'Include owners');
  act(() => view.root.findByType(Select).props.onValueChange('table'));
  type('Item format', '| Owner |\n| --- |');
  await click('Save template');
  expect(alert()).toContain('already in use');
  type('template-name', '会議');
  await click('Add section');
  await click('Save template');
  expect(alert()).toContain('every section');
  expect(custom.size).toBe(0);
  await click('Remove section', 1);
  await click('Save template');
  const [[id, definition]] = Array.from(custom);
  expect(id).toMatch(/^custom_[a-zA-Z0-9_-]+$/);
  expect(definition).toEqual({
    name: '会議', description: 'Next steps',
    sections: [{ title: 'Actions', instruction: 'Include owners', format: 'table', item_format: '| Owner |\n| --- |' }],
  });
  expect(preferred).toBe(standard.id);
  await click('Set 会議 as default');
  expect(preferred).toBe(id);
  await show('first');
  expect(picker.selectedTemplate).toBe(id);
  expect(picker.templateOverride).toBeNull();
  expect(markedDefault()).toEqual([expect.stringContaining('会議')]);
  await show();
  await click(`Set ${daily.name} as default`);
  expect(markedDefault()).toEqual([expect.stringContaining(daily.name)]);
  await show('second');
  expect(picker.selectedTemplate).toBe(daily.id);
  expect(calls.every(([command]) => command.includes('template'))).toBe(true);
});

test('renaming keeps the original file, default, section hints and unrecognized fields; delete needs confirmation', async () => {
  preferred = 'Legacy file';
  custom.set(preferred, fixture);
  await show();
  await click('Edit Review');
  expect(field('Section instruction').props.value).toBe('Rank them');
  expect(field('Item format').props.value).toBe(fixture.sections[0].item_format);
  expect(view.root.findByType(Select).props.value).toBe('table');
  type('template-name', 'Decisions');
  type('Section instruction', 'Include impact');
  await click('Save template');
  expect(custom.size).toBe(1);
  expect(custom.get('Legacy file')).toEqual({
    ...fixture, name: 'Decisions', sections: [{ ...fixture.sections[0], instruction: 'Include impact' }],
  });
  expect(markedDefault()).toEqual([expect.stringContaining('Decisions')]);
  await click('Delete Decisions');
  expect(text(view.root)).toContain('Standard Meeting Notes will become the default');
  await click('Cancel');
  expect(custom.size).toBe(1);
  await click('Delete Decisions');
  await click('Delete template');
  expect(custom.size).toBe(0);
  expect(markedDefault()).toEqual([expect.stringContaining(standard.name)]);
});

test('failed reads retry, failed saves keep the draft and failed changes leave the last default visible', async () => {
  custom.set('review', fixture);
  failing = 'api_list_templates';
  await show();
  expect(alert()).toContain('Could not load');
  failing = '';
  await click('Retry');
  failing = 'api_set_default_template';
  await click('Set Review as default');
  expect(alert()).toContain('previous setting');
  expect(markedDefault()).toEqual([expect.stringContaining(standard.name)]);
  failing = 'api_get_template_details';
  await click('Edit Review');
  expect(alert()).toContain('Could not load this template');
  expect(buttons('Save template')[0].props.disabled).toBe(true);
  failing = '';
  await click('Retry');
  type('template-description', 'Retain this draft');
  failing = 'api_save_custom_template';
  await click('Save template');
  expect(alert()).toContain('Could not save');
  expect(field('template-description').props.value).toBe('Retain this draft');
  expect(custom.get('review')).toEqual(fixture);
  failing = '';
  await click('Save template');
  expect(custom.get('review')?.description).toBe('Retain this draft');
  failing = 'api_delete_custom_template';
  await click('Delete Review');
  await click('Delete template');
  expect(alert()).toContain('Could not delete');
  expect(buttons('Edit Review')).toHaveLength(1);
});

for (const meeting of [undefined, 'meeting']) {
  const route = meeting ? 'Meeting manager' : 'Settings';

  test(`${route}: closing an unfinished template needs an explicit discard and leaves the list open`, async () => {
    await show(meeting);
    await click('New template');
    type('Section instruction', 'Keep even an incomplete section');
    await click('Save template');
    expect(alert()).toContain('Enter a template name');

    for (const close of [dismissTop, () => click('Close'), () => click('Cancel')]) {
      await close();
      expect(buttons('Discard changes')).toHaveLength(1);
      expect(buttons('Discard changes')[0].props.autoFocus).toBeFalsy();
      expect(buttons('Keep editing')).toHaveLength(1);
      await dismissTop();
      expect(buttons('Discard changes')).toHaveLength(0);
      expect(field('Section instruction').props.value).toBe('Keep even an incomplete section');
      expect(alert()).toContain('Enter a template name');
    }
    await dismissTop();
    await click('Discard changes');
    expect(buttons('Save template')).toHaveLength(0);
    expect(buttons('New template')).toHaveLength(1);
    expect(saves()).toHaveLength(0);
    await click('New template');
    expect(field('Section instruction').props.value).toBe('');
    await dismissTop();
    expect(buttons('Save template')).toHaveLength(0);
    expect(buttons('Discard changes')).toHaveLength(0);
    if (meeting) {
      await dismissTop();
      expect(buttons('New template')).toHaveLength(0);
    }
  });

  test(`${route}: pending saves block dismissal; a failed edit keeps the draft, error and retry`, async () => {
    custom.set('review', fixture);
    await show(meeting);
    await click('Edit Review');
    type('Item format', 'Revised table');
    failing = 'api_save_custom_template';
    const finish = delayNext(failing);
    await act(async () => { void buttons('Save template')[0].props.onClick(); });
    await dismissTop();
    expect(buttons('Cancel')[0].props.disabled).toBe(true);
    expect(buttons('Discard changes')).toHaveLength(0);
    await act(async () => finish());
    expect(alert()).toContain('Could not save');
    await dismissTop();
    await click('Keep editing');
    expect(alert()).toContain('Could not save');
    expect(field('Item format').props.value).toBe('Revised table');
    expect(custom.get('review')).toEqual(fixture);
    failing = '';
    await click('Save template');
    expect(saves()).toHaveLength(2);
    expect(custom.get('review')?.sections[0].item_format).toBe('Revised table');
    expect(buttons('Discard changes')).toHaveLength(0);
    expect(buttons('Save template')).toHaveLength(0);
    expect(buttons('Edit Review')).toHaveLength(1);
  });
}

test('an edit compares the complete draft to the loaded template, including reverted changes', async () => {
  custom.set('review', fixture);
  await show();
  await click('Edit Review');
  act(() => view.root.findByType(Select).props.onValueChange('list'));
  await click('Cancel');
  await click('Discard changes');
  await click('Edit Review');
  expect(view.root.findByType(Select).props.value).toBe('table');
  type('template-name', 'Changed');
  type('template-name', fixture.name);
  await click('Add section');
  await dismissTop();
  await click('Keep editing');
  await click('Remove section', 1);
  await click('Cancel');
  expect(buttons('Discard changes')).toHaveLength(0);
  expect(buttons('Save template')).toHaveLength(0);
  expect(saves()).toHaveLength(0);
  expect(custom.get('review')).toEqual(fixture);
});

test('repeated switches preserve a failed edit, keep-editing focus choice and the exact default ID', async () => {
  const browser = installWindow();
  const change = (locale: Locale) => act(() => {
    browser.values.set(LOCALE_STORAGE_KEY, locale);
    browser.notify(locale);
  });
  preferred = 'Legacy file';
  custom.set(preferred, fixture);
  await act(async () => {
    view.update(<I18nProvider><TooltipProvider><SummaryTemplateSettings /></TooltipProvider></I18nProvider>);
  });
  await click('Edit Review');
  type('template-name', '回顾');
  const instruction = '保留 You {name} $&';
  type('Section instruction', instruction);
  failing = 'api_save_custom_template';
  const release = delayNext(failing);
  await act(async () => { void buttons('Save template')[0].props.onClick(); });
  change('zh-CN');
  expect(buttons('取消')[0].props.disabled).toBe(true);
  await dismissTop();
  expect(buttons('放弃更改')).toHaveLength(0);
  await act(async () => release());
  expect(alert()).toContain('无法保存模板');
  await dismissTop();
  expect(buttons('放弃更改')[0].props.autoFocus).toBeFalsy();
  change('en');
  expect(buttons('Keep editing')).toHaveLength(1);
  expect(buttons('Discard changes')[0].props.autoFocus).toBeFalsy();
  change('zh-CN');
  await click('继续编辑');
  expect(alert()).toContain('无法保存模板');
  expect(field('部分写作说明').props.value).toBe(instruction);
  expect(field('条目格式').props.value).toBe(fixture.sections[0].item_format);
  expect(calls.map(([name]) => name)).toEqual(['api_list_templates', 'api_get_template_details', 'api_save_custom_template']);
  failing = '';
  await click('保存模板');
  expect(saves()[0]).toEqual(saves()[1]);
  expect(saves()[1][1]).toMatchObject({ templateId: 'Legacy file', editing: true });
  expect(custom.get('Legacy file')).toEqual({
    ...fixture, name: '回顾', sections: [{ ...fixture.sections[0], instruction }],
  });
  await click('删除“回顾”');
  expect(text(view.root)).toContain('“Standard Meeting Notes”将成为默认模板。现有摘要将保持不变。');
  change('en');
  expect(text(view.root)).toContain('Standard Meeting Notes will become the default.');
  await click('Cancel');
  expect(preferred).toBe('Legacy file');
  expect(custom.size).toBe(1);
});

test('an outside press after a failed create preserves focus and leaves dismissal to Radix', async () => {
  await show();
  const opener = { focus: mock(() => {}) };
  act(() => buttons('New template')[0].props.onClick({ currentTarget: opener }));
  type('template-name', 'Planning');
  type('template-description', 'Agenda');
  type('Section title', 'Risks');
  type('Section instruction', 'Include impact');
  failing = 'api_save_custom_template';
  await click('Save template');
  const editor = view.root.findByType(DialogContent);
  const control = { isConnected: true, focus: mock(() => {}) };
  editor.props.onFocusCapture({ target: control });
  const pointer = new Event('pointerdown', { cancelable: true });
  const outside = new CustomEvent('dismissableLayer.pointerDownOutside', {
    cancelable: true, detail: { originalEvent: pointer },
  });
  act(() => editor.props.onPointerDownOutside(outside));
  expect(pointer.defaultPrevented).toBe(true);
  expect(outside.defaultPrevented).toBe(false);
  expect(buttons('Discard changes')).toHaveLength(0);
  await dismissTop();
  const returnToDraft = view.root.findAllByType(DialogContent).at(-1)!.props.onCloseAutoFocus;
  await click('Keep editing');
  returnToDraft(new Event('close'));
  expect(control.focus).toHaveBeenCalledTimes(1);
  expect(opener.focus).not.toHaveBeenCalled();
  expect(field('template-name').props.value).toBe('Planning');
  expect(alert()).toContain('Could not save');
  const returnToList = editor.props.onCloseAutoFocus;
  await click('Cancel');
  await click('Discard changes');
  returnToList(new Event('close'));
  expect(opener.focus).toHaveBeenCalledTimes(1);
  expect(saves()).toHaveLength(1);
  expect(custom.size).toBe(0);
});

test('navigation during a write, late catalog reads and deletion of the meeting override preserve the correct selection', async () => {
  custom.set('review', fixture);
  await show();
  const commit = delayNext('api_set_default_template');
  await act(async () => { void buttons(`Set ${daily.name} as default`)[0].props.onClick(); });
  await show('a');
  expect(picker.templateOverride).toBeNull();
  await act(async () => commit());
  expect(picker.selectedTemplate).toBe(daily.id);
  const release = delayNext('api_list_templates');
  await act(async () => { void picker.refreshTemplates(); });
  act(() => picker.handleTemplateSelection('review', 'Review'));
  await act(async () => { await picker.refreshTemplates(); });
  expect(picker.templateOverride).toBe('review');
  await click('Delete Review');
  await click('Delete template');
  await act(async () => release());
  expect(picker.availableTemplates.some(t => t.id === 'review')).toBe(false);
  expect(picker.templateOverride).toBeNull();
  expect(picker.selectedTemplate).toBe(daily.id);
  act(() => picker.handleTemplateSelection(standard.id, standard.name));
  await show('b');
  expect(picker.selectedTemplate).toBe(daily.id);
  expect(picker.templateOverride).toBeNull();
  expect(calls.filter(([name]) => name === 'api_set_default_template')).toHaveLength(1);
});

test('a failed default change after leaving Settings reports the failure and keeps the previous default', async () => {
  await show();
  const finish = delayNext('api_set_default_template');
  failing = 'api_set_default_template';
  await act(async () => { void buttons(`Set ${daily.name} as default`)[0].props.onClick(); });
  await show('a');
  expect(picker.availableTemplates).toHaveLength(0);
  await act(async () => finish());
  expect(errors).toEqual([expect.stringContaining('previous setting')]);
  expect(preferred).toBe(standard.id);
  expect(picker.selectedTemplate).toBe(standard.id);
  expect(picker.templateOverride).toBeNull();
  expect(picker.loadError).toBe(false);
});
