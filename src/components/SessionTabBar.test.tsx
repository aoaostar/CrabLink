import { fireEvent, render, screen } from '@testing-library/react';
import { useRef, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import SessionTabBar from './SessionTabBar';
import type { PointerTabItem } from '../tabDrag';
import { useTabPointerDrag } from '../tabDrag';

function Harness({ onDrop = vi.fn() }: { onDrop?: (outcome: unknown) => Promise<void> }) {
  const [activeKey, setActiveKey] = useState('tab-1');
  const stripRef = useRef<HTMLDivElement>(null);
  const tabs = [
    { key: 'tab-1', connectionId: 'c1', label: '第一台' },
    { key: 'tab-2', connectionId: 'c2', label: '第二台' },
  ];
  const { draggingKey, onTabPointerDown } = useTabPointerDrag({
    stripRef,
    moveWindowOnDrag: false,
    createTearOffWindow: () => Promise.resolve('rdp-preview'),
    onReorder: () => undefined,
    onDrop: (outcome) => onDrop(outcome),
  });
  return (
    <SessionTabBar
      variant="main"
      tabs={tabs}
      activeKey={activeKey}
      stripRef={stripRef}
      draggingKey={draggingKey}
      onTabPointerDown={(event, item: PointerTabItem) => onTabPointerDown(event, item)}
      onSelect={setActiveKey}
      onClose={() => undefined}
      onOpenConnection={() => undefined}
    />
  );
}

describe('SessionTabBar click vs drag pointer behavior', () => {
  it('switches tabs on click without capturing pointer, and captures only once dragged past threshold', () => {
    const captureSpy = vi.spyOn(Element.prototype, 'setPointerCapture');
    render(<Harness />);

    const secondLabel = screen.getByRole('button', { name: '第二台' });
    fireEvent.pointerDown(secondLabel, { button: 0, pointerId: 1, clientX: 120, clientY: 16 });
    fireEvent.pointerUp(secondLabel, { button: 0, pointerId: 1, clientX: 120, clientY: 16 });
    fireEvent.click(secondLabel, { detail: 1 });
    expect(captureSpy).not.toHaveBeenCalled();

    // Simulate React state update from real click handler.
    fireEvent.click(secondLabel, { detail: 1 });
    expect(screen.getByRole('button', { name: '第二台' }).closest('.bg-background')).not.toBeNull();

    // Drag past threshold on first tab captures pointer for cross-window tracking.
    const firstLabel = screen.getByRole('button', { name: '第一台' });
    fireEvent.pointerDown(firstLabel, { button: 0, pointerId: 2, clientX: 40, clientY: 16 });
    expect(captureSpy).not.toHaveBeenCalled();
    fireEvent.pointerMove(window, { pointerId: 2, clientX: 46, clientY: 120 });
    expect(captureSpy).toHaveBeenCalledWith(2);
  });

  it('opens a context menu on right-clicking a tab with reconnect, edit, merge, close and close-others actions', async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    const onReconnect = vi.fn();
    const onEditConnection = vi.fn();
    const onMergeTab = vi.fn();
    render(
      <SessionTabBar
        variant="detached"
        tabs={[
          { key: 'tab-1', connectionId: 'c1', label: '第一台' },
          { key: 'tab-2', connectionId: 'c2', label: '第二台' },
        ]}
        activeKey="tab-1"
        stripRef={{ current: null }}
        onTabPointerDown={() => undefined}
        onSelect={onSelect}
        onClose={onClose}
        onOpenConnection={() => undefined}
        onReconnect={onReconnect}
        onEditConnection={onEditConnection}
        onMergeTab={onMergeTab}
      />,
    );

    // Right-click second tab -> context menu appears, second tab becomes selected.
    fireEvent.contextMenu(screen.getByRole('button', { name: '第二台' }));
    expect(await screen.findByRole('menuitem', { name: '重新连接 第二台' })).toBeInTheDocument();
    expect(onSelect).toHaveBeenCalledWith('tab-2');

    fireEvent.click(screen.getByRole('menuitem', { name: '编辑连接 第二台' }));
    expect(onEditConnection).toHaveBeenCalledWith('c2');

    fireEvent.contextMenu(screen.getByRole('button', { name: '第二台' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '重新连接 第二台' }));
    expect(onReconnect).toHaveBeenCalledWith('tab-2');

    fireEvent.contextMenu(screen.getByRole('button', { name: '第二台' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '合并回主窗口 第二台' }));
    expect(onMergeTab).toHaveBeenCalledWith('tab-2');

    fireEvent.contextMenu(screen.getByRole('button', { name: '第二台' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '关闭其他标签 第二台' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith('tab-1');

    fireEvent.contextMenu(screen.getByRole('button', { name: '第一台' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '关闭标签 第一台' }));
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(onClose).toHaveBeenLastCalledWith('tab-1');
  });
});
