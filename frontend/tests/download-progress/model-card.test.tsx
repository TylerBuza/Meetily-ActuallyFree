import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, expect, mock, test } from 'bun:test';
import { TranscriptionModelCard } from '@/components/shared/ModelCard';
import type { ModelStatus } from '@/lib/whisper';

let view: ReactTestRenderer;

function card(status: ModelStatus) {
  const actions = {
    onSelect: mock(() => {}),
    onDownload: mock(() => {}),
    onDelete: mock(() => {}),
    onCancel: mock(() => {}),
  };
  const render = (status: ModelStatus, selected = false, saving = false) => (
    <TranscriptionModelCard
      displayName="Test model"
      model={{ status, size_mb: 500 }}
      selected={selected}
      saving={saving}
      {...actions}
    />
  );
  act(() => { view = create(render(status)); });
  const buttons = () => view.root.findAllByType('button');
  return {
    ...actions,
    labels: () => buttons().map(button => button.props['aria-label']),
    button: (label: string) => buttons().find(button => button.props['aria-label'] === label)!,
    update(next: ModelStatus, selected = false, saving = false) {
      act(() => view.update(render(next, selected, saving)));
    },
  };
}

afterEach(() => { act(() => view.unmount()); });

test('installed models have separate, keyboard-reachable select and delete controls through a save', () => {
  const subject = card('Available');
  expect(subject.labels()).toEqual(['Select Test model', 'Delete Test model']);
  const select = subject.button('Select Test model');
  const remove = subject.button('Delete Test model');
  expect(select.props['aria-pressed']).toBe(false);
  remove.props.onClick();
  expect(subject.onDelete).toHaveBeenCalledTimes(1);
  expect(subject.onSelect).not.toHaveBeenCalled();
  select.props.onClick();
  subject.update('Available', false, true);
  expect(subject.button('Select Test model')).toBe(select);
  expect(select.props.disabled).toBeFalsy();
  expect(select.props['aria-disabled']).toBe(true);
  expect(select.props.onClick).toBeUndefined();
  expect(remove.props.disabled).toBe(true);
  subject.update('Available', true);
  expect(select.props['aria-pressed']).toBe(true);
  expect(subject.onSelect).toHaveBeenCalledTimes(1);
});

test('the same target starts, reports, and cancels a transfer, including at zero percent', () => {
  const subject = card('Missing');
  expect(subject.labels()).toEqual(['Download Test model']);
  const action = subject.button('Download Test model');
  action.props.onClick();
  expect(subject.onDownload).toHaveBeenCalledTimes(1);
  for (const progress of [0, 32.5, 100]) {
    subject.update({ Downloading: progress });
    const bar = view.root.find(node => node.type === 'div' && node.props.role === 'progressbar');
    expect(bar.props['aria-label']).toBe('Downloading Test model');
    expect(bar.props['aria-valuenow']).toBe(progress);
    expect(subject.labels()).toEqual(['Cancel Test model download']);
    expect(subject.button('Cancel Test model download')).toBe(action);
  }
  action.props.onClick();
  expect(subject.onCancel).toHaveBeenCalledTimes(1);
  expect(subject.onSelect).not.toHaveBeenCalled();
  subject.update('Available');
  expect(subject.button('Delete Test model')).not.toBe(action);
  expect(subject.onDelete).not.toHaveBeenCalled();
});

test('failed and incomplete models can be recovered without selecting them', () => {
  const subject = card({ Error: 'offline' });
  expect(subject.labels()).toEqual(['Retry Test model']);
  subject.button('Retry Test model').props.onClick();
  subject.update({ Corrupted: { file_size: 1, expected_min_size: 20 } });
  expect(subject.labels()).toEqual(['Delete Test model', 'Re-download Test model']);
  subject.button('Delete Test model').props.onClick();
  subject.button('Re-download Test model').props.onClick();
  expect(subject.onDownload).toHaveBeenCalledTimes(2);
  expect(subject.onDelete).toHaveBeenCalledTimes(1);
  expect(subject.onSelect).not.toHaveBeenCalled();
});

test('reopened native transfers keep their nested progress until the next event', () => {
  const subject = card({ Downloading: { progress: 49 } });
  const progress = () => view.root.find(node => node.type === 'div' && node.props.role === 'progressbar');
  expect(progress().props['aria-valuenow']).toBe(49);
  expect(JSON.stringify(view.toJSON())).not.toContain('NaN');
  subject.update({ Downloading: 53 });
  expect(progress().props['aria-valuenow']).toBe(53);
  subject.update({ Downloading: 102 });
  expect(progress().props['aria-valuenow']).toBe(100);
});
