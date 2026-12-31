import { CircleAlertIcon } from 'lucide-react';
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';

export default class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('CrabLink desktop UI boundary caught an error', error.message, info.componentStack);
  }

  render() {
    if (this.state.failed) {
      return (
        <main className="grid min-h-screen place-items-center bg-background p-6">
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon"><CircleAlertIcon /></EmptyMedia>
              <EmptyTitle>桌面界面遇到未预期的问题</EmptyTitle>
              <EmptyDescription>本地数据库和远程主机不会受此界面错误影响。</EmptyDescription>
            </EmptyHeader>
            <EmptyContent><Button onClick={() => location.reload()}>重新加载</Button></EmptyContent>
          </Empty>
        </main>
      );
    }
    return this.props.children;
  }
}
